// Organization node framework: journal, organization passport, indexer schemas, registration. spec: 02, 03, 09
import { TaxBack } from './tax.ts';
import { Claims } from './claims.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { keepTrying, refusedByIndexer, rotateParticipantKeys,
  requestMeeting, answerMeeting as answerMeetingCore, type MeetingRequest, type MeetingDeal, type MeetingToken, type ProximityLink, askMirror, keepMirror, mirrorsOf, RT_STORAGE, type StorageReceipt, mirrorClosedRecords, sendSealedCopies, type Requester,
  Log, FileLogStorage, createKeyFile, loadKeyFile, handleLogGet, HttpChannel, request, createEnvelope, verifyReceipt,
  validateBySchema, selectDisclosures, fetchIndexerSchemas, MT_LOG_GET, MT_INDEXER_REGISTER, MT_INDEXER_WATCH, subscribeStream, applyForCredential, learnKeys, awaitCredential as awaitVerifierDecision, type Envelope, rolesOf, type ArbiterUrl,
  writeReview, sendReview, type Closure,
  type HashId, type StreamSubscription, MT_INDEXER_RECEIPT, recordId,
  type KeyPair, type MessageHandler, type Did, type RecordId, type Json, type SchemaBody, type SignedRecord, type Receipt,
  type Credential, type Disclosure, type Channel, type Visibility, type UnsignedDocument, holdingTag,
  MT_PRESENT, MT_PRESENT_REQUEST, MT_SCHEMAS_GET, MT_SCHEMAS, replyTo, AccordError,
  MT_STAFF_WATCH, MT_STAFF_ASSIGN, MT_STAFF_RELEASE, staffAssignment, type StreamHandler,
  DealClient, HttpChannel as HttpChannelX, type PowerCheck, type PowerScope, type HeldDocument, issuePower, type TrustView,
  atTime, parseTime, writeJson, readJson, type Offer, type Agreement, offerId, CONCLUDE_GRACE_MS,
  drawnQuote, type ArbiterCandidate, type ArbiterCase, dealRoles,
} from 'accord-core';

import { Whereabouts, Party, seatOf, drawnArbiter, appealRuling, disputeWithDrawn, showArbiter, type ArbiterSeat, documentUseState, documentUseBody, documentHolding, documentRevocation, documentRevokeBody, type DealEvent, type TxResult, type LineTo, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Deals, type DealBehavior } from './deals.ts';

export interface NodeConfig {
  public_url: string | null; name?: string;
  /** Accord network: the network node and the network name. */ chain?: { url: string; chain: string };
  /** Which passport claims the node shows to anyone who asks (to an agent without an indexer). By default — organization, legal_name. */
  present_claims?: string[];
  /** Staff: their devices get the role keys of assigned deals (spec 01 §Organization staff, ADR 0063). */
  staff?: StaffMember[];
}

/** An organization's staff member — the did of their device; the name is for the organization itself and does not go outside. */
export interface StaffMember { did: Did; name?: string }
/** Who the deal is assigned to: staff member, role, when, what to do (the task is for the staff member's device). */
export interface StaffDuty { staff: Did; role: string; at: string; task?: Json }

export const DEFAULT_PRESENT_CLAIMS = ['organization', 'legal_name'];

export interface CredentialState {
  verifier: Did; verifier_url: string; application_id: string; status: string;
  credential: Credential | null; disclosures: Disclosure[] | null;
}

export interface IndexerState {
  did: Did; url: string;
  schemas: { id: RecordId; name: string; version: string; body: SchemaBody }[];
  registered_at: string | null;
  last_receipt: Receipt | null;
  /** Which passport claims are disclosed to this indexer. */
  disclose?: string[];
}

export type ChannelFactory = (url: string) => Channel;
/** pay_by for a quote that reserves something: until when the payment must be in the network (by default half an hour). */
export const payBy = (ms = 30 * 60_000): string => new Date(Date.now() + ms).toISOString();
/** Until when an accepted offer may still be concluded: a reserve made at acceptance holds till then (afterwards the conclusion is refused). */
export const acceptedUntil = (o: Offer): number => Date.parse(o.expires_at) + CONCLUDE_GRACE_MS;
/** The network's block may carry a payment made just before the deadline. */
const PAY_GRACE_MS = 10_000;
const fileOf = (did: Did) => did.slice(did.lastIndexOf(':') + 1);

export class Node {
  private escrowListeners = new Map<(e: DealEvent) => void, { replay: boolean }>();
  /** A party in the Accord network: wallet, deal keys, own escrow lines. null — the node is not connected to the network. */
  party: Party | null = null;
  /** Tax withheld from purchases whose money we have returned: comes back from the treasury by itself (ADR 0136). */
  readonly taxBack: TaxBack;
  /** Claims against us after closed deals (ADR 0138). */
  readonly claims: Claims;
  /** Our address, for the arbiters of our deals (ADR 0142). */
  readonly whereabouts: Whereabouts;
  /** Where an arbiter is now: the service sets it from its trust view (`d => feed.view.arbiterUrl(d)`). Without it — the address in the deal (ADR 0146). */
  arbiterUrl: ArbiterUrl = () => null;
  private constructor(readonly dir: string, readonly keys: KeyPair, readonly log: Log, private readonly channel: ChannelFactory) {
    this.taxBack = new TaxBack(dir, channel, () => this.payTo());
    this.claims = new Claims(this, channel);
    this.whereabouts = new Whereabouts({ dir, keys, agreements: () => [...this.deals().deals(), ...this.client().agreements()].map(d => d.agreement), arbiterUrl: d => this.arbiterUrl(d), indexers: () => this.indexers() }, channel);
  }

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), log: join(dir, 'log.jsonl'), config: join(dir, 'config.json'),
      credential: join(dir, 'credential.json'), indexers: join(dir, 'indexers'), duties: join(dir, 'staff-duties.json') };
  }

  static async init(dir: string, config: Partial<NodeConfig> = {}): Promise<Node> {
    const p = Node.paths(dir);
    createKeyFile(p.keys);
    writeJson(p.config, { public_url: null, ...config });
    return Node.open(dir);
  }

  static async open(dir: string, channel: ChannelFactory = url => new HttpChannel(url)): Promise<Node> {
    const p = Node.paths(dir);
    const keys = loadKeyFile(p.keys);
    mkdirSync(p.indexers, { recursive: true });
    return new Node(dir, keys, await Log.open(keys, new FileLogStorage(p.log)), channel);
  }

  get did(): Did { return this.keys.did; }

  config(): NodeConfig {
    const p = Node.paths(this.dir).config;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as NodeConfig : { public_url: null };
  }
  setConfig(c: Partial<NodeConfig>) { writeJson(Node.paths(this.dir).config, { ...this.config(), ...c }); }

  // ---------- organization passport ----------

  credentialState(): CredentialState | null {
    const p = Node.paths(this.dir).credential;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as CredentialState : null;
  }
  private saveCredential(s: CredentialState) { writeJson(Node.paths(this.dir).credential, s); }

  /** Apply to a verifier for an organization (or car — the taxi sphere) passport. claims — what the participant states about itself. */
  async applyCredential(verifier: Did, verifierUrl: string, claims: Record<string, Json>, kind: 'organization' | 'vehicle' | 'person' = 'organization'): Promise<CredentialState> {
    await learnKeys(verifier, verifierUrl);
    const b = await applyForCredential(this.channel(verifierUrl), this.keys, verifier, { kind, claims });
    const s: CredentialState = { verifier, verifier_url: verifierUrl, application_id: b.id, status: b.status, credential: null, disclosures: null };
    this.saveCredential(s);
    return s;
  }

  /** Wait for the verifier's decision: the passport arrives by subscription at the moment of approval. */
  async awaitCredential(): Promise<CredentialState> {
    const cur = this.credentialState();
    if (!cur) throw new Error('no passport application was submitted');
    const b = await awaitVerifierDecision(cur.verifier_url, this.keys, cur.verifier, cur.application_id);
    const s: CredentialState = { ...cur, status: b.status, credential: b.credential ?? null, disclosures: b.disclosures ?? null };
    this.saveCredential(s);
    return s;
  }

  // ---------- indexers ----------

  private iPath(did: Did) { return join(Node.paths(this.dir).indexers, `${fileOf(did)}.json`); }
  indexer(did: Did): IndexerState {
    if (!existsSync(this.iPath(did))) throw new Error(`indexer ${did} is unknown — get its schemas first`);
    return JSON.parse(readFileSync(this.iPath(did), 'utf8')) as IndexerState;
  }
  indexers(): IndexerState[] {
    const d = Node.paths(this.dir).indexers;
    return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')) as IndexerState);
  }
  private saveIndexer(s: IndexerState) { writeJson(this.iPath(s.did), s); }

  /** Get the indexer's schemas and remember them. */
  async fetchSchemas(indexer: Did, url: string): Promise<IndexerState> {
    const schemas = await fetchIndexerSchemas(this.channel(url), this.keys, indexer);
    let prev: IndexerState | null = null;
    try { prev = this.indexer(indexer); } catch { /* new */ }
    const s: IndexerState = { did: indexer, url, schemas, registered_at: prev?.registered_at ?? null, last_receipt: prev?.last_receipt ?? null };
    this.saveIndexer(s);
    return s;
  }

  /** Find an indexer's schema: by id or by name (the latest version with this name). */
  schema(indexer: Did, ref: string): IndexerState['schemas'][number] {
    const list = this.indexer(indexer).schemas;
    const s = list.find(x => x.id === ref) ?? list.filter(x => x.name === ref).at(-1);
    if (!s) throw new Error(`the indexer has no schema ${ref}`);
    return s;
  }

  /** Publish a record by the indexer's schema. The record is checked before signing. */
  async publish(indexer: Did, schemaRef: string, type: string, body: Json, visibility: Visibility = 'public'): Promise<SignedRecord> {
    const s = this.schema(indexer, schemaRef);
    const errors = validateBySchema(s.body, type, body);
    if (errors.length) throw new Error(`the record does not fit schema ${s.name}: ${errors.join('; ')}`);
    return this.log.append({ type, schema: s.id, body, visibility });
  }

  /** A record without a schema (a service one, not for indexers). */
  note(type: string, body: Json, visibility: Visibility = 'public'): Promise<SignedRecord> {
    return this.log.append({ type, body, visibility });
  }

  /** Register with an indexer: the node's address and the passport with disclosed claims. */
  async register(indexer: Did, disclose: string[]): Promise<Receipt> {
    const ix = this.indexer(indexer);
    const url = this.config().public_url;
    if (!url) throw new Error('public_url is not set — the address where the indexer fetches the journal');
    const cred = this.credentialState();
    const body: Record<string, Json> = { url };
    if (cred?.credential && cred.disclosures) {
      body.credential = cred.credential as unknown as Json;
      body.disclosures = selectDisclosures(cred.disclosures, disclose) as unknown as Json;
    }
    const r = await this.receive(ix, await request(this.channel(ix.url), this.keys, createEnvelope(this.keys, { to: indexer, type: MT_INDEXER_REGISTER, body, ttlMs: 60_000 }), MT_INDEXER_RECEIPT));
    this.saveIndexer({ ...this.indexer(indexer), registered_at: new Date().toISOString(), last_receipt: r, disclose });
    await this.watchIndexer(indexer);
    return r;
  }

  private indexerSubs = new Map<Did, StreamSubscription>();
  private receiptListeners = new Set<(r: Receipt) => void>();

  /** Indexer receipts at the moment of issue: the indexer fetches the node's new records itself by subscription. */
  onReceipt(fn: (r: Receipt) => void): () => void { this.receiptListeners.add(fn); return () => this.receiptListeners.delete(fn); }

  /**
   * Set up a mirror of the node's journal in a storage (spec 13): the storage subscribes to the node's journal and serves it for
   * the node — when the node is offline or has too many readers. The list of mirrors is a public record accord.storage.
   */
  async useStorage(storage: Did, url: string): Promise<StorageReceipt> {
    const pub = this.config().public_url;
    if (!pub) throw new Error('public_url is not set — the address where the storage fetches the journal');
    const r = await askMirror(this.channel(url), this.keys, storage, pub);
    // renew before the deadline while the node is running (a one-shot trigger, not polling; the timer does not keep the process alive)
    this.mirrorKeepers.get(storage)?.stop();
    this.mirrorKeepers.set(storage, keepMirror(this.channel(url), this.keys, storage, pub, r));
    const known = mirrorsOf(await this.log.list());
    if (!known.some(m => m.did === storage && m.url === url)) await this.log.append({ type: RT_STORAGE, body: { mirrors: [...known.filter(m => m.did !== storage), { did: storage, url }] } as unknown as Json });
    await this.syncClosed(storage, this.channel(url));
    return r;
  }

  private mirrorKeepers = new Map<Did, { stop(): void }>();
  /** Mirrors that receive sealed copies of private records (the addressees read them while the node is offline). spec 13 */
  private storageMirrors: { did: Did; channel: Requester }[] = [];
  private closedSync: { stop(): void } | null = null;
  private async syncClosed(storage: Did, channel: Requester) {
    this.storageMirrors = [...this.storageMirrors.filter(m => m.did !== storage), { did: storage, channel }];
    if (!this.closedSync) { const s = mirrorClosedRecords(this.log, this.keys, () => this.storageMirrors); this.closedSync = s; await s.ready; }
    else await sendSealedCopies(channel, this.keys, storage, await this.log.list());
  }

  /** Whether we are currently subscribed to this indexer's receipts. */
  watching(indexer: Did): boolean { return this.indexerSubs.has(indexer); }
  /** Wait for an indexer receipt covering the record: on the receipt event, without polling. Needs a subscription (watchIndexer). */
  indexedBy(indexer: Did, record: SignedRecord): Promise<Receipt> {
    const last = this.indexer(indexer).last_receipt;
    if (last && last.seq >= record.seq) return Promise.resolve(last);
    return new Promise(res => { const off = this.onReceipt(r => { if (r.indexer === indexer && r.seq >= record.seq) { off(); res(r); } }); });
  }

  /** Get indexer receipts at once (WebSocket). */
  async watchIndexer(indexer: Did): Promise<void> {
    if (this.indexerSubs.has(indexer)) return;
    const ix = this.indexer(indexer);
    const sub = subscribeStream(ix.url, this.keys, indexer, MT_INDEXER_WATCH, null, {
      keep: true,
      onEvent: async (env: Envelope) => {
        if (env.type !== MT_INDEXER_RECEIPT || env.body === null) return;
        try {
          const r = await this.receive(this.indexer(indexer), env);
          this.saveIndexer({ ...this.indexer(indexer), last_receipt: r });
          for (const fn of this.receiptListeners) { try { fn(r); } catch { /* */ } }
        } catch (e) { console.error(`indexer receipt not accepted: ${(e as Error).message}`); }
      },
      onClose: () => this.indexerSubs.delete(indexer),
      onError: () => this.indexerSubs.delete(indexer),
    });
    this.indexerSubs.set(indexer, sub);
    await sub.ready.catch(() => {});
  }

  /**
   * At node start: introduce ourselves again to the indexers where the node is registered — they resubscribe to the journal and learn our address, if it
   * is new. One out of reach is told when it is back (ADR 0143). Resolves after the first attempts.
   */
  async reconnectIndexers(disclose: string[] = ['organization']): Promise<void> {
    for (const i of this.introductions.splice(0)) i.stop();
    this.introductions = this.indexers().filter(ix => ix.registered_at).map(ix => keepTrying(() => this.register(ix.did, ix.disclose ?? disclose),
      { hopeless: refusedByIndexer, onError: e => console.error(`indexer ${ix.did}: ${e.message}`) }));
    await Promise.all(this.introductions.map(i => i.first));
  }
  private introductions: { first: Promise<void>; stop(): void }[] = [];

  stopIndexers(): void { for (const i of this.introductions.splice(0)) i.stop(); for (const s of this.indexerSubs.values()) s.close(); this.indexerSubs.clear(); }

  private async receive(ix: IndexerState, env: { body: Json }): Promise<Receipt> {
    const v = verifyReceipt(env.body);
    if (!v.ok) throw new Error(`the receipt failed verification: ${v.errors.join('; ')}`);
    const r = v.receipt;
    const head = await this.log.head();
    if (r.indexer !== ix.did || r.author !== this.did) throw new Error('the receipt is not about us or not from this indexer');
    if (!head || r.seq > head.seq) throw new Error('the receipt covers records we do not have');
    const mine = await this.log.get(r.seq);
    if (!mine || recordId(mine) !== r.head) throw new Error('the indexer sees a different journal history');
    return r;
  }

  // ---------- messages ----------

  saveClosure(c: Closure) { mkdirSync(join(this.dir, 'closures'), { recursive: true }); writeJson(join(this.dir, 'closures', `${c.agreement.replace(':', '-')}.json`), c); }
  closure(agreement: string): Closure | null {
    const p = join(this.dir, 'closures', `${agreement.replace(':', '-')}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Closure : null;
  }

  /**
   * A review of a party of a closed deal (for example, the arbiter or the buyer): the network's certificate, the link of the party
   * to its role key and our signature with our role key; a record in the journal and a copy to the indexers.
   */
  async review(input: { agreement: string; role: string; rating: number; text: string }) {
    const d = this.deals().deal(input.agreement as HashId);
    if (!d) throw new Error('no such deal');
    const offer = d.agreement.offer;
    const cert = await this.chain().closureCert(input.agreement);
    // the arbiter is known from the lot: the closure names its key
    const lot = offer.roles[input.role] ? null : drawnQuote(offer, cert.closure.keys[input.role]);
    const subject = offer.roles[input.role] ?? lot?.issuer;
    if (!subject) throw new Error(`the deal has no role ${input.role}`);
    const link = lot ?? offer.quotes.find(q => q.issuer === subject && (q.terms as { deal_key?: unknown } | null)?.deal_key) ?? (offer.author === subject ? offer : null);
    if (!link) throw new Error('nothing links the party to its role key');
    const mine = dealRoles(d, this.did).filter(r => r !== input.role);
    if (!mine.length) throw new Error('we are not a party to this deal');
    const record = await writeReview(this.log, { cert, role: input.role, subject, rating: input.rating, text: input.text, link, author: { role: mine[0]!, key: this.chain().keyFor(input.agreement) } });
    for (const ix of this.indexers()) { try { await sendReview(this.channel(ix.url), this.keys, ix.did, record); } catch { /* */ } }
    return record;
  }

  /** Connect to the Accord network: wallet, deal keys, events of own deals — by subscription. */
  async connectChain(o: { url: string; chain: string }): Promise<Party> {
    if (this.party) return this.party;
    // deals accepted while disconnected from the network — the keys of our roles and their terms: before the snapshot, so that a foreign plan does not pass
    const p = await Party.open({ dir: join(this.dir, 'chain'), keys: this.keys, url: o.url, chain: o.chain, prepare: x => this.deals().bindAll(x) });
    this.party = p;
    p.on(e => {
      if (e.kind === 'closed' && e.change.closure) this.saveClosure(e.change.closure as unknown as Closure);
      if (e.kind === 'closed') void this.release(e.escrow);
      for (const fn of this.escrowListeners.keys()) this.deliver(fn, e);
    });
    for (const d of this.deals().deals()) {
      // the outcome of a deal that closed while the node was offline
      const c = p.missedClosure(d.id);
      if (c) this.saveClosure(c as unknown as Closure);
      // the agreement was reported to the network but not to us, or the payment deadline passed without us
      if (d.status === 'accepted') { if (p.deal(d.id)) this.concludeOpened(d.id); } else this.awaitPayment(d.id, d.agreement.offer);
    }
    // what was missed while the node was offline — to those who tolerate repeats
    for (const [fn, o] of this.escrowListeners) if (o.replay) this.replayTo(fn);
    this.taxBack.start(p);
    return p;
  }
  private replayTo(fn: (e: DealEvent) => void) {
    this.party?.replay(e => this.deliver(fn, e));
    for (const id of Object.keys(this.unpaid())) fn({ escrow: id, kind: 'unpaid', change: {} });
  }

  // ---------- conclusion and payment as the network shows them ----------

  private served: Deals | null = null;
  /** Deals whose events wait until the conclusion is handled: deal → the tail of its queue. */
  private readonly waiting = new Map<string, Promise<void>>();
  /** A deal opened in the network on the terms we accepted is concluded, even if its author never told us so (spec 04 §Message exchange). */
  private concludeOpened(id: string) {
    const served = this.served;
    if (!served || this.waiting.has(id) || served.deal(id as HashId)?.status !== 'accepted') return;
    this.enqueue(id, async () => { await served.concludeByNetwork(id as HashId, this.party?.deal(id)?.funded_at ?? 0); });
  }
  private enqueue(id: string, fn: () => void | Promise<void>) {
    const tail = (this.waiting.get(id) ?? Promise.resolve()).then(fn).catch(err => console.error(`deal ${id}: ${(err as Error).message}`))
      .then(() => { if (this.waiting.get(id) === tail) this.waiting.delete(id); });
    this.waiting.set(id, tail);
  }
  private deliver(fn: (e: DealEvent) => void, e: DealEvent) {
    if (this.unpaid()[e.escrow]) return;                               // paid after the deadline: the goods are already given up, the money returns by the plan
    if (e.kind === 'opened') { this.paymentTimers.get(e.escrow)?.(); this.paymentTimers.delete(e.escrow); this.concludeOpened(e.escrow); }
    if (this.waiting.has(e.escrow)) this.enqueue(e.escrow, () => fn(e));
    else { try { fn(e); } catch { /* */ } }
  }

  private readonly paymentTimers = new Map<string, () => void>();
  private unpaidFile() { return join(this.dir, 'unpaid-deals.json'); }
  /** Concluded deals that were not paid by pay_by: deal → when we gave up on it. */
  private unpaid(): Record<string, string> { return this.unpaidDeals ??= readJson(this.unpaidFile(), {}); }
  private unpaidDeals: Record<string, string> | null = null;
  /**
   * Our quote may say pay_by — until when the payment must be locked. A concluded deal that is not in the network by then gives the
   * event 'unpaid' once (release what is reserved), and a later opening is not handled. A one-shot trigger; without a connection it is decided on connecting.
   */
  private awaitPayment(id: string, offer: Offer) {
    const by = offer.quotes.filter(q => q.issuer === this.did).map(q => parseTime((q.terms as { pay_by?: unknown } | null)?.pay_by)).find(t => t !== null);
    if (by === undefined || by === null || this.unpaid()[id] || this.paymentTimers.has(id) || this.closure(id) || this.party?.deal(id)) return;
    this.paymentTimers.set(id, atTime(by + PAY_GRACE_MS, () => {
      this.paymentTimers.delete(id);
      if (!this.party || this.party.deal(id) || this.closure(id)) return;
      this.unpaidDeals = { ...this.unpaid(), [id]: new Date().toISOString() };
      writeJson(this.unpaidFile(), this.unpaidDeals);
      for (const fn of this.escrowListeners.keys()) { try { fn({ escrow: id, kind: 'unpaid', change: {} }); } catch { /* */ } }
    }, { unref: true }));
  }
  private chain(): Party { if (!this.party) throw new Error('the node is not connected to the Accord network'); return this.party; }

  /** Change keys (spec 01 §Key rotation): same did; the rotation record goes to the journal, and when connected to the network — an announcement to the network. */
  rotateKeys(o: { nextPath?: string; afterPath?: string; leaked?: boolean } = {}) {
    const party = this.party;
    return rotateParticipantKeys(Node.paths(this.dir).keys, this.keys, this.log, { ...o, ...(party ? { announce: async () => {
      await party.client.must('keys.rotate', {});
      // the former secret opens the former wallet too
      if (o.leaked) await party.moveWallet().catch(e => console.error(`the wallet has not been moved to the new keys: ${(e as Error).message}`));
    } } : {}) });
  }
  /** The node's shielded payout address (stated in quotes). */
  payTo(): ShieldedAddress { return this.chain().address; }
  /** Whether a line's recipient is us: our payout address, or the former one of a deal opened before the wallet moved. */
  paysUs(owner: string | undefined): boolean { return this.chain().owns(owner); }

  /** Bind the node's passport to the account in the network: operations count towards the passport's limit (an organization's is larger). */
  async bindPassport(): Promise<TxResult> {
    const c = this.credentialState();
    if (!c?.credential) throw new Error('the node has no passport');
    return this.chain().client.send('passport.bind', { credential: c.credential, disclosures: [] } as unknown as Json);
  }

  /** Register an issued transferable document in the network (ADR 0016): the holder is a one-time key, a limit on transfers. */
  registerDocument(doc: UnsignedDocument): Promise<TxResult> {
    return this.chain().client.send('document.register', { tag: holdingTag(doc), holder: doc.holder, transfers: doc.transfers });
  }
  /** Who holds a transferable document now. */
  documentHolding(doc: UnsignedDocument) { const c = this.chain().client; return documentHolding(c, doc, c.keys.did); }

  /** How many times a holder document has been used in the network and when the next use is possible (ADR 0014). */
  documentUseState(doc: UnsignedDocument) { return documentUseState(this.chain().client, doc); }

  /** Use the document once more: the next free number; the network refuses a repeat and a use before the interval. */
  async useDocument(doc: UnsignedDocument): Promise<TxResult & { n: number | null }> {
    const st = await this.documentUseState(doc);
    if (st.next === null) return { id: '' as HashId, ok: false, error: 'the document is already fully used', height: 0, n: null };
    const r = await this.chain().client.send('document.use', documentUseBody(doc, st.next));
    return { ...r, n: st.next };
  }
  /** One-time deal key by reference (for example, a quote request id). */
  dealKey(ref: string): Did { return this.chain().dealKey(ref).did; }

  /**
   * Meeting proof over the near channel (ADR 0026): a challenge to the other party's device (with), its token answers our challenge and
   * works only for our role key. It goes into a fact as cosign.
   */
  async meet(agreementId: HashId, link: ProximityLink, opts: { with: string; role?: string; about?: string }): Promise<MeetingToken> {
    const d = this.deals().deal(agreementId), offer = d ? (d.status === 'concluded' ? d.agreement.offer : null) : this.client().agreement(agreementId)?.offer;
    if (!offer) throw new Error('no concluded agreement with this id');
    const my = rolesOf(offer, this.did);
    const role = opts.role ?? (my.length === 1 ? my[0]! : undefined);
    if (!role || !my.includes(role)) throw new Error(`specify the role: ${my.join(', ')}`);
    const keys = ((offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys) ?? {};
    const peerKey = keys[opts.with];
    if (!peerKey) throw new Error(`the deal has no key for role ${opts.with}`);
    const { token } = await requestMeeting(link, { key: this.chain().keyFor(agreementId), role, with: opts.with, escrow: agreementId, peerKey, ...(opts.about !== undefined ? { about: opts.about } : {}) });
    return token;
  }

  /**
   * Answer a meeting challenge over the near channel (ADR 0026): the node's terminal confirms that the deal party is nearby —
   * for example, the buyer brought goods for a return. confirm — the node's decision (goods inspected). null — refusal.
   */
  answerMeeting(link: ProximityLink, confirm: (r: MeetingRequest) => boolean | Promise<boolean>): Promise<MeetingToken | null> {
    const p = this.party;
    const deals: MeetingDeal[] = !p ? [] : [...this.deals().deals().filter(d => d.status === 'concluded'), ...this.client().agreements()].flatMap(d => {
      const s = p.deal(d.id), role = rolesOf(d.agreement.offer, this.did)[0];
      const peers = ((d.agreement.offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys) ?? {};
      return s && !s.closed && role ? [{ escrow: d.id, role, key: p.keyFor(d.id), peers }] : [];
    });
    return answerMeetingCore(link, { deals, confirm });
  }

  /** The present address of somebody we have a deal with; url — the one we know: after a deal is made it may be old (ADR 0153). */
  at(side: Did, url: string, deal?: HashId): Promise<string> { return this.whereabouts.of(side, url, deal); }
  /** The same as a channel: the known address is tried first, a new one is looked for only if it fails. */
  reach(side: Did, url: string, deal?: HashId): Channel { return this.whereabouts.to(side, url, deal); }

  // ---------- dispute (spec 06 §Dispute, ADR 0122) ----------
  private agreementOf(id: string): Agreement {
    const a = this.deals().deal(id as HashId)?.agreement ?? this.client().agreement(id as HashId);
    if (!a) throw new Error('no such deal');
    return a;
  }
  /** The arbiter's seat in our deal: the fee for a deposit and where to; null — the deal has no arbiter. */
  arbiterSeat(id: string): ArbiterSeat | null { return seatOf(this.agreementOf(id).offer); }
  /** The arbiter the network has drawn (waits for the lot after the dispute). */
  drawnArbiter(id: string): Promise<ArbiterCandidate> { return drawnArbiter(this.chain(), this.agreementOf(id).offer, d => this.arbiterUrl(d)); }
  /** Hand our dispute to the drawn arbiter; the fact of the dispute is already on the network. */
  /** Appeal the ruling in our deal while it waits (spec 06 §Appeal, ADR 0164): another arbiter, at our expense. */
  appeal(id: string, reason: string, data: Json = null): Promise<ArbiterCase> { return appealRuling(this.chain(), this.keys, this.agreementOf(id), reason, data, this.channel, d => this.arbiterUrl(d)); }
  openDispute(id: string, reason: string, data: Json = null): Promise<ArbiterCase> { return disputeWithDrawn(this.chain(), this.keys, this.agreementOf(id), reason, data, this.channel, d => this.arbiterUrl(d)); }
  /** Show the arbiter sealed parts of our deal: by their names in the terms or in the quotes. Nobody else sees them. */
  showArbiter(id: string, parts: string[], text: string): Promise<ArbiterCase> { return showArbiter(this.chain(), this.keys, this.agreementOf(id), { parts, text }, this.channel, d => this.arbiterUrl(d)); }

  /** Make a role's deposit: lines for the payouts it secures (arbiter's fee, premium, cover). */
  async deposit(agreementId: HashId, role: string, currency: string, lines: (LineTo & { payout: number })[], cond?: { min: number; salt: string }): Promise<TxResult> {
    return this.chain().deposit(agreementId, role, currency, lines, cond);
  }

  /**
   * Changes in our deals in the network — at the moment they happen. replay — right away and on each connection to the network
   * get a snapshot of open deals (what happened while the node was offline); the handler must tolerate repeats. Besides the network's
   * events there is 'unpaid': the payment did not come by pay_by of our quote.
   */
  onEscrow(fn: (e: DealEvent) => void, o: { replay?: boolean } = {}): () => void {
    this.escrowListeners.set(fn, { replay: !!o.replay });
    if (o.replay && this.party) this.replayTo(fn);
    return () => this.escrowListeners.delete(fn);
  }

  stopWatching(): void { this.taxBack.stop(); this.party?.close(); this.party = null; for (const off of this.paymentTimers.values()) off(); this.paymentTimers.clear(); }
  /** Whether the deal has a line of payout deposited by the role (for repeated events: do not deposit twice). */
  hasLine(escrow: string, payout: number, role: string): boolean { return (this.party?.deal(escrow)?.lines ?? []).some(l => l?.payout === payout && l.funder === role); }
  /** Whether the deal has the role's fact event (for repeated events: do not submit twice). */
  hasFact(escrow: string, event: string, role: string): boolean { return (this.party?.deal(escrow)?.facts ?? []).some(f => f.event === event && f.role === role); }

  /** Fulfillment fact for a concluded agreement; amounts — hidden amounts (openings go to the given parties). */
  async fact(agreementId: HashId, event: string, data: Record<string, Json> = {}, role?: string, amounts: Record<string, { value: number; to: Did[]; commit?: { cm: string; value: number; blind: string } }> = {}): Promise<TxResult> {
    const d = this.deals().deal(agreementId);
    if (!d || d.status !== 'concluded') throw new Error('no concluded agreement with this id');
    const my = dealRoles(d, this.did);
    const r = role ?? (my.length === 1 ? my[0]! : undefined);
    if (!r || !my.includes(r)) throw new Error(`specify the role: ${my.join(', ')}`);
    return this.chain().fact(agreementId, r, event, data, amounts);
  }

  // ---------- staff (spec 01 §Organization staff, ADR 0063) ----------

  staff(): StaffMember[] { return this.config().staff ?? []; }
  addStaff(did: Did, name?: string): void {
    if (this.staff().some(s => s.did === did)) return;
    this.setConfig({ staff: [...this.staff(), { did, ...(name ? { name } : {}) }] });
  }
  /**
   * Remove a staff member: all their assignments are withdrawn, the stream is closed, the keys of their open deals are replaced. Resolves when
   * the network has confirmed that: from then on their device signs nothing. leaked — the device was stolen.
   */
  async removeStaff(did: Did, o: { leaked?: boolean } = {}): Promise<void> {
    const rolled = Object.entries(this.duties()).filter(([, d]) => d.staff === did).map(([escrow]) => this.release(escrow, o));
    this.setConfig({ staff: this.staff().filter(s => s.did !== did) });
    for (const s of this.staffSinks.get(did) ?? []) s('accord.error', { code: 'forbidden', message: 'the staff member was removed' });
    this.staffSinks.delete(did);
    await Promise.all(rolled);
  }
  /** Assignments: deal id → to whom. */
  duties(): Record<string, StaffDuty> { const f = Node.paths(this.dir).duties; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }
  private saveDuties(d: Record<string, StaffDuty>) { writeJson(Node.paths(this.dir).duties, d); }
  private staffSinks = new Map<Did, Set<(type: string, body: Json) => void>>();

  private async assignmentOf(escrow: string, d: StaffDuty) {
    const deal = this.deals().deal(escrow as HashId)!;
    const peers = ((deal.agreement.offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys) ?? {};
    return staffAssignment(d.staff, { escrow, role: d.role, secret: this.chain().dealSecret(escrow), peers, ...(d.task !== undefined ? { task: d.task } : {}) });
  }

  /**
   * Assign a deal to a staff member: their device gets the key of our role in this deal at once (sealed for it) and
   * signs the meeting and facts with it. The staff member does not have the organization's key; the deal key works only for this deal and
   * is withdrawn when it closes. Reassigning replaces the key: the previous staff member's device can sign no more.
   */
  async assign(agreementId: HashId, staff: Did, o: { role?: string; task?: Json } = {}): Promise<void> {
    if (!this.staff().some(s => s.did === staff)) throw new Error('this is not our staff member');
    const d = this.deals().deal(agreementId);
    if (!d || d.status !== 'concluded') throw new Error('no concluded agreement with this id');
    if (this.chain().deal(agreementId)?.closed) throw new Error('the deal is closed');
    const my = rolesOf(d.agreement.offer, this.did);
    const role = o.role ?? (my.length === 1 ? my[0]! : undefined);
    if (!role || !my.includes(role)) throw new Error(`specify the role: ${my.join(', ')}`);
    const all = this.duties(), prev = all[agreementId];
    if (prev && prev.staff !== staff) void this.release(agreementId);
    const duty: StaffDuty = { staff, role, at: new Date().toISOString(), ...(o.task !== undefined ? { task: o.task } : {}) };
    this.saveDuties({ ...this.duties(), [agreementId]: duty });
    const a = await this.assignmentOf(agreementId, duty);
    for (const s of this.staffSinks.get(staff) ?? []) s(MT_STAFF_ASSIGN, { tasks: [a] } as unknown as Json);
  }

  /**
   * Withdraw an assignment: the staff member's device erases the key. If the deal is still open, the key is also replaced, so nothing depends on
   * whether the device obeyed. Resolves when the network has confirmed.
   */
  async release(escrow: string, o: { leaked?: boolean } = {}): Promise<void> {
    const all = this.duties(), d = all[escrow];
    if (!d) return;
    const open = this.party?.deal(escrow), rolled = open && !open.closed ? this.party!.rollKey(escrow, o) : null;
    delete all[escrow];
    this.saveDuties(all);
    for (const s of this.staffSinks.get(d.staff) ?? []) s(MT_STAFF_RELEASE, { escrow });
    await rolled;
  }

  /** Node streams: a staff member's device gets assignments at the moment they are made. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_STAFF_WATCH]: (env, send) => {
        if (!this.staff().some(s => s.did === env.from)) { send('accord.error', { code: 'forbidden', message: 'this is not our staff member' }); return; }
        let set = this.staffSinks.get(env.from); if (!set) this.staffSinks.set(env.from, set = new Set());
        set.add(send);
        void (async () => {
          const tasks = [];
          for (const [escrow, d] of Object.entries(this.duties())) if (d.staff === env.from) { try { tasks.push(await this.assignmentOf(escrow, d)); } catch { /* */ } }
          send(MT_STAFF_ASSIGN, { tasks } as unknown as Json);
        })();
        return () => { set!.delete(send); };
      },
    };
  }

  /** Node deals: quotes and agreements with the behavior of a specific node. */
  /** Deal client (core): the node itself offers an agreement and pays — for example, a bid in an auction (ADR 0084). */
  client(): DealClient<Party> { return new DealClient(join(this.dir, 'client'), this.keys, url => new HttpChannelX(url), this.party); }

  /** A power of attorney from the organization to a person who buys or sells in its name (spec 04 §Deal by power of attorney), signed with its passport. */
  grantPower(representative: Did, scope: PowerScope, o: { ttlMs: number; disclose?: string[] }): HeldDocument {
    const c = this.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('a power of attorney is signed with a passport: there is no passport');
    const h = issuePower(this.keys, { representative, scope, ttlMs: o.ttlMs, signer: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, o.disclose ?? ['organization', 'legal_name']) } });
    writeJson(join(this.dir, 'powers-granted.json'), [...this.powersGranted(), h]);
    return h;
  }
  powersGranted(): HeldDocument[] { return readJson<HeldDocument[]>(join(this.dir, 'powers-granted.json'), []); }
  /** From this block on nobody accepts it; concluded deals stand. */
  revokePower(id: string): Promise<TxResult> {
    const h = this.powersGranted().find(x => x.document.id === id);
    if (!h) throw new Error('we did not issue such a power of attorney');
    return this.chain().client.send('document.revoke', documentRevokeBody(h.document));
  }

  /**
   * How the node checks powers of attorney in deals (spec 04 §Deal by power of attorney): signers' passports — by the node's
   * trust view, revocation — by a single request to the network at the moment of the offer. authority — whom the node trusts to appoint
   * representatives by law. Pass it to behavior.powers.
   */
  powerCheck(view: () => TrustView, authority?: PowerCheck['authority']): PowerCheck {
    return { view, ...(authority ? { authority } : {}), revoked: async doc => {
      if (!this.party) throw new Error('the node is not connected to the network: cannot check revocation of the power of attorney');
      return !!(await documentRevocation(this.party.client, doc));
    } };
  }

  deals(behavior: DealBehavior = {}): Deals {
    return new Deals(this.dir, this.keys, behavior, () => this.party);
  }

  handlers(behavior?: DealBehavior): Record<string, MessageHandler> {
    if (behavior) {
      this.served = this.deals(Object.create(behavior, { concluded: { value: async (a: Agreement) => { await behavior.concluded?.(a); this.awaitPayment(offerId(a.offer), a.offer); } } }) as DealBehavior);
      for (const d of this.party ? this.served.deals() : []) if (d.status === 'accepted' && this.party!.deal(d.id)) this.concludeOpened(d.id);
    }
    // In v0 the node serves the whole journal; private deal data is kept not in the journal but in data/agreements (spec 02, 04).
    return {
      ...this.claims.handlers(),
      [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env),
      // the passport goes to anyone who asks, but only what the node agrees to show is disclosed (spec 09 §Presentation)
      [MT_PRESENT_REQUEST]: async env => {
        const c = this.credentialState();
        if (!c?.credential || !c.disclosures) throw new AccordError('not_found', 'the node has no passport');
        const want = ((env.body as { claims?: unknown } | null)?.claims ?? []) as unknown[];
        const allowed = this.config().present_claims ?? DEFAULT_PRESENT_CLAIMS;
        const names = want.filter((n): n is string => typeof n === 'string' && allowed.includes(n));
        return replyTo(this.keys, env, { type: MT_PRESENT, body: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, names) } as unknown as Json, ttlMs: 60_000 });
      },
      // schemas the node writes its records by: an agent without an indexer checks the catalog by them itself
      [MT_SCHEMAS_GET]: async env => {
        const bodies = new Map<string, SchemaBody>();
        for (const ix of this.indexers()) for (const s of ix.schemas) bodies.set(s.id, s.body);
        return replyTo(this.keys, env, { type: MT_SCHEMAS, body: { schemas: [...bodies.values()] } as unknown as Json });
      },
      ...(this.served && behavior ? this.served.handlers() : {}),
    };
  }
}
