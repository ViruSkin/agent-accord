// Indexer framework: schemas, participant registration, passport checks, copies of public records. spec: 03
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  mirrorsOf, subscribeMirroredLog, type StorageRef,
  Log, FileLogStorage, createKeyFile, loadKeyFile, handleLogGet, replyTo, AccordError, HttpChannel, fetchLog, TrustView,
  verifyCredentialBundle, schemaErrors, schemaId, validateBySchema, recordKey, signReceipt, recordId, isDid, RT, RT_SCHEMA, MT_LOG_GET,
  MT_INDEXER_SCHEMAS, MT_INDEXER_SCHEMA_LIST, MT_INDEXER_REGISTER, MT_INDEXER_WATCH, MT_INDEXER_RECEIPT, type StreamHandler,
  type KeyPair, type Envelope, type MessageHandler, type Did, type RecordId, type Json, type SchemaBody, type SignedRecord,
  type LogHead, type Receipt, type CredentialKind, type Channel,
  queryErrors, matchRecord, authorDistance, hitDistance, inZone, hitSortKey, compareHits, queryHash as qHash, MT_INDEXER_QUERY_WATCH, MT_INDEXER_QUERY_MATCH, MT_INDEXER_QUERY_WATCHING, signSearchResponse, queryHash, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS, SEARCH_LIMIT_DEFAULT,
  type SearchQuery, type SearchItem, type SearchResultsBody, subscribeLog, type LogSubscription,
  verifyReview, type TrustedChain, MT_INDEXER_REVIEW, MT_INDEXER_REVIEWS, MT_INDEXER_REVIEWS_WATCH, MT_INDEXER_REVIEWS_PUSH, MT_INDEXER_REVIEW_LIST,
  asForkProof, findFork, MT_INDEXER_FORK, MT_INDEXER_FORK_ACCEPTED, type ForkProof,
  verifyWarrant, MT_INDEXER_REMOVE, MT_INDEXER_REMOVED, RT_INDEXER_REMOVED, RT_REVIEW_HIDDEN, reconnectPause,
} from 'accord-core';
import { verifyHiddenReview } from '../../accord-chain/src/review-hidden.ts';

/** The query subscription stream was closed by the indexer: the last event of the stream (spec 03 §Query subscription). */
export const MT_INDEXER_QUERY_CLOSED = 'indexer.query.closed';
/**
 * Decision on access to search (spec 03 §Search subscription): a string is a refusal with a reason; null — allowed with no time limit;
 * { until } — allowed, and a query subscription lives until until (ms), then it is closed.
 */
export type SearchGrant = string | null | { until: number };

export interface IndexerConfig {
  /** Trusted accreditors and their addresses. */
  accreditors: Record<Did, string>;
  /** Which passport to require at registration; null — require none. */
  /** Which passport a participant needs: one kind or any from a list (for example, a rental owner is an organization or a private person). */
  require_credential: CredentialKind | CredentialKind[] | null;
  /** Claims that a participant must disclose at registration. */
  required_claims: string[];
  /** Ledgers whose closure certificates the indexer trusts when accepting reviews. */
  /** Accord networks whose closure certificates we trust (for reviews): the network's did and its validators. */
  chains?: TrustedChain[];
  /** Courts whose removal warrants the indexer executes (spec 03 §Removal by court decision, ADR 0062). */
  courts?: Did[];
}

export const DEFAULT_CONFIG: IndexerConfig = { accreditors: {}, require_credential: 'organization', required_claims: ['organization'] };

export interface Participant {
  did: Did;
  url: string;
  claims: Record<string, Json>;
  credential: { id: string; issuer: Did; kind: CredentialKind; issued_at: string; expires_at: string; revoked?: boolean } | null;
  head: LogHead | null;
  registered_at: string;
  synced_at: string | null;
  /** The last receipt issued. */
  last_receipt?: Receipt | null;
  /** Mirrors of the participant's journal from their accord.storage record (spec 13). */
  mirrors?: StorageRef[];
  /** The participant's history diverged from the one the indexer knows — they are excluded until it is resolved. */
  diverged?: string;
  /** The participant's last complete signed record — so that there is something to compare with on divergence (fork). */
  last_record?: SignedRecord;
}

export interface StoredCopy { record: SignedRecord; id: RecordId; schema: RecordId; key: string | null }

/**
 * Rules of a particular indexer on top of the schemas (for example, a classifieds board): what to accept and what to show.
 * The framework knows nothing about spheres — the rules are set by the example.
 */
export interface IndexerPolicy {
  /** Whether to accept a record that has already passed the schema: reasons for refusal (empty — accept). A refusal goes into the receipt. */
  admit?(p: Participant, r: SignedRecord, ix: Indexer): string[] | Promise<string[]>;
  /** Whether to show an accepted record in search right now (for example, while the bond is in place). */
  visible?(p: Participant, c: StoredCopy): boolean;
  /**
   * How the admission of a record let through by admit ended: the copy was written (true) or rejected later (false).
   * Needed by rules that reserve a place under a limit at the moment of the check (spec 03 §Admission rules).
   */
  settle?(r: SignedRecord, accepted: boolean): void;
}

/** How the indexer accesses the network: HTTP by default; can be replaced in tests. */
export type ChannelFactory = (url: string) => Channel;

const fileOf = (did: Did) => did.slice(did.lastIndexOf(':') + 1);

export class Indexer {
  private constructor(readonly dir: string, readonly keys: KeyPair, readonly log: Log, readonly config: IndexerConfig, private readonly channel: ChannelFactory) {}

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), log: join(dir, 'log.jsonl'), config: join(dir, 'config.json'),
      participants: join(dir, 'participants'), copies: join(dir, 'copies'), reviews: join(dir, 'reviews'), forks: join(dir, 'forks'),
      removed: join(dir, 'removed.json') };
  }

  /** Create an indexer and publish its schemas. */
  static async init(dir: string, schemas: SchemaBody[], config: Partial<IndexerConfig> = {}): Promise<Indexer> {
    for (const s of schemas) { const e = schemaErrors(s); if (e.length) throw new Error(`schema ${(s as SchemaBody).name}: ${e.join('; ')}`); }
    const p = Indexer.paths(dir);
    createKeyFile(p.keys);
    writeFileSync(p.config, JSON.stringify({ ...DEFAULT_CONFIG, ...config }, null, 2) + '\n');
    const ix = await Indexer.open(dir);
    for (const s of schemas) await ix.publishSchema(s);
    return ix;
  }

  static async open(dir: string, channel: ChannelFactory = url => new HttpChannel(url)): Promise<Indexer> {
    const p = Indexer.paths(dir);
    const keys = loadKeyFile(p.keys);
    const config = existsSync(p.config) ? { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(p.config, 'utf8')) } : DEFAULT_CONFIG;
    for (const d of [p.participants, p.copies, p.reviews, p.forks]) mkdirSync(d, { recursive: true });
    return new Indexer(dir, keys, await Log.open(keys, new FileLogStorage(p.log)), config, channel);
  }

  get did(): Did { return this.keys.did; }

  private policy: IndexerPolicy = {};
  private searchGate?: (from: Did) => SearchGrant;
  /**
   * Who may search (search subscription, spec 03): null or { until } — allowed, a string — a refusal with a reason.
   * The same pass and usage apply to a single search (each page) and to opening a query subscription.
   */
  useSearchGate(fn: (from: Did) => SearchGrant) { this.searchGate = fn; }
  /** Admit to search or refuse with payment_required; usage is counted inside fn, in one synchronous step with the check. */
  private gate(from: Did): { until: number } | null {
    const g = this.searchGate?.(from) ?? null;
    if (typeof g === 'string') throw new AccordError('payment_required', g);
    return g;
  }
  /** Set the indexer's rules on top of the schemas. */
  usePolicy(p: IndexerPolicy): void { this.policy = p; }

  /** Publish one more schema (a new version). */
  async publishSchema(s: SchemaBody): Promise<RecordId> {
    const e = schemaErrors(s);
    if (e.length) throw new Error(e.join('; '));
    const id = schemaId(s);
    if ((await this.schemas()).some(x => x.id === id)) return id;
    await this.log.append({ type: RT_SCHEMA, body: s as unknown as Json });
    return id;
  }

  async schemas(): Promise<{ id: RecordId; record: SignedRecord; body: SchemaBody }[]> {
    const out: { id: RecordId; record: SignedRecord; body: SchemaBody }[] = [];
    for (const r of (await this.log.list()).filter(r => r.type === RT_SCHEMA)) {
      const body = r.body as unknown as SchemaBody;
      const id = schemaId(body);
      if (!out.some(s => s.id === id)) out.push({ id, record: r, body });
    }
    return out;
  }

  // ---------- participants ----------

  private pPath(did: Did) { return join(Indexer.paths(this.dir).participants, `${fileOf(did)}.json`); }
  private cPath(did: Did) { return join(Indexer.paths(this.dir).copies, `${fileOf(did)}.jsonl`); }

  participant(did: Did): Participant | null {
    return existsSync(this.pPath(did)) ? JSON.parse(readFileSync(this.pPath(did), 'utf8')) as Participant : null;
  }
  participants(): Participant[] {
    const d = Indexer.paths(this.dir).participants;
    return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')) as Participant);
  }
  private saveParticipant(p: Participant) { writeFileSync(this.pPath(p.did), JSON.stringify(p, null, 2) + '\n'); }

  /** All accepted copies of a participant's records. */
  copies(did: Did): StoredCopy[] {
    if (!existsSync(this.cPath(did))) return [];
    return readFileSync(this.cPath(did), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as StoredCopy);
  }

  /** Active objects: for types with a key — the latest record by key. */
  current(did: Did): StoredCopy[] {
    const byKey = new Map<string, StoredCopy>();
    const out: StoredCopy[] = [];
    for (const c of this.copies(did)) {
      if (c.key === null) { out.push(c); continue; }
      byKey.set(`${c.record.type} ${c.key}`, c);
    }
    return [...out, ...byKey.values()].sort((a, b) => a.record.seq - b.record.seq);
  }

  /** Trust view: the journals of accreditors and of the verifiers they accredited. */
  async trustView(): Promise<TrustView> {
    if (!this.live || this.connecting) { try { await this.connectTrust(); } catch { /* unavailable — we will check on request below */ } }
    if (this.live) return this.live.view;
    const view = new TrustView(Object.keys(this.config.accreditors) as Did[]);
    const verifierUrls = new Map<Did, string>();
    for (const [did, url] of Object.entries(this.config.accreditors) as [Did, string][]) {
      const { records } = await fetchLog(this.channel(url), this.keys, did);
      view.ingest(records);
      for (const r of records) {
        const b = r.body as { verifier?: Did; url?: string };
        if (r.type === RT.accreditation && b.verifier && typeof b.url === 'string') verifierUrls.set(b.verifier, b.url);
      }
    }
    for (const [did, url] of verifierUrls) {
      try { view.ingest((await fetchLog(this.channel(url), this.keys, did)).records); }
      catch { /* the verifier is unavailable — its revocations are unknown; passports will be checked against what we have */ }
    }
    return view;
  }

  // ---------- live trust: subscription to the journals of accreditors and verifiers ----------

  private live: { view: TrustView; subs: Map<Did, LogSubscription>; heads: Map<Did, LogHead>; urls: Map<Did, string>; established: boolean } | null = null;
  /**
   * The connection to the trust journals was lost: the trust view is stale from the moment at. Until the connection is restored,
   * the indexer serves no search and opens no query subscriptions — a passport revocation may have arrived during the gap.
   * The subscription resumes from the known journal heads: the continuation is checked by record numbers (seq).
   */
  private trustGap: { view: TrustView; heads: Map<Did, LogHead>; urls: Map<Did, string>; reason: string; at: string } | null = null;
  private revokedListeners = new Set<(did: Did, reason: string) => void>();
  private trustLostListeners = new Set<(reason: string) => void>();
  private trustRestoredListeners = new Set<() => void>();

  /** Learn when a participant has lost their passport (revocation of the passport or of the verifier's accreditation). */
  onRevoked(fn: (did: Did, reason: string) => void): () => void { this.revokedListeners.add(fn); return () => this.revokedListeners.delete(fn); }
  /** Explicit event: the subscription to the trust journals was lost (not silently). */
  onTrustLost(fn: (reason: string) => void): () => void { this.trustLostListeners.add(fn); return () => this.trustLostListeners.delete(fn); }
  /** The subscription to the trust journals was restored without gaps (from the known heads). */
  onTrustRestored(fn: () => void): () => void { this.trustRestoredListeners.add(fn); return () => this.trustRestoredListeners.delete(fn); }
  /** Why the trust view is not live now (null — it is live or was never connected). */
  trustBroken(): string | null { return this.trustGap?.reason ?? null; }

  /**
   * Connect over WebSocket to the journals of trusted accreditors and, through accreditation
   * records, to the journals of verifiers. Revocations arrive at once, and a participant
   * with a revoked passport disappears from search at that very moment. No periodic checks.
   * After a loss of connection it continues from the known heads: the subscription checks that new records follow them directly.
   */
  async connectTrust(): Promise<void> {
    // already connecting — wait for the same connection: otherwise a parallel call would get a trust view that is still empty
    if (this.connecting) return this.connecting;
    if (this.live) return;
    const c = this.connecting = this.openTrust().finally(() => { if (this.connecting === c) this.connecting = null; });
    return c;
  }
  private connecting: Promise<void> | null = null;

  private async openTrust(): Promise<void> {
    const gap = this.trustGap;
    const view = gap?.view ?? new TrustView(Object.keys(this.config.accreditors) as Did[]);
    const heads = new Map(gap?.heads ?? []), urls = new Map(gap?.urls ?? []);
    const live = { view, subs: new Map<Did, LogSubscription>(), heads, urls, established: false };
    this.live = live;
    const lost = (reason: string) => {
      if (this.live !== live) return;
      this.live = null;
      for (const [d, s] of live.subs) { const h = s.head(); if (h) heads.set(d, h); s.close(); }
      // the first connection failed — this is not a gap: there was no live view yet (behaves as without a subscription)
      if (!live.established && !this.trustGap) return;
      // a gap is an explicit event: both for our own listeners and for query subscribers (their data is no longer backed by trust checks)
      if (this.trustGap) return;                                     // the gap has already been announced, a retry failed
      this.trustGap = { view, heads, urls, reason, at: new Date().toISOString() };
      for (const fn of this.trustLostListeners) { try { fn(reason); } catch { /* */ } }
      for (const close of [...this.queryWatchClosers]) close(`the indexer's trust view was interrupted: ${reason}`);
      this.retryTrust();
    };
    const follow = async (did: Did, url: string): Promise<void> => {
      if (live.subs.has(did)) return;
      urls.set(did, url);
      const pending: Promise<void>[] = [];
      const anchor = heads.get(did);
      const sub = subscribeLog(url, this.keys, did, {
        ...(anchor ? { anchor } : {}),
        onRecords: records => {
          const h = sub.head(); if (h) heads.set(did, h);
          view.ingest(records);
          for (const r of records) {
            const b = r.body as { verifier?: Did; url?: string };
            if (r.type === RT.accreditation && b.verifier && typeof b.url === 'string' && view.isTrustRoot(r.author)) pending.push(follow(b.verifier, b.url).catch(() => {}));
          }
          this.revalidate();
        },
        onClose: () => lost(`connection to the journal of ${did} was lost`),
        onError: e => lost(`journal ${did}: ${e.message}`),
      });
      live.subs.set(did, sub);
      await sub.ready;
      await Promise.all(pending);
    };
    try {
      // accreditors from the settings and the already known verifiers (their accreditations will not arrive again after a loss of connection)
      const all = new Map<Did, string>([...urls, ...(Object.entries(this.config.accreditors) as [Did, string][])]);
      await Promise.all([...all].map(([d, u]) => follow(d, u)));
    } catch (e) { lost((e as Error).message); throw e; }
    if (this.live !== live) throw new AccordError('unavailable', `trust journals: ${this.trustGap?.reason ?? 'the connection was lost'}`);
    live.established = true;
    if (gap) { this.trustGap = null; this.revalidate(); for (const fn of this.trustRestoredListeners) { try { fn(); } catch { /* */ } } }
  }

  /** Disconnect from the trust journals (by our own choice: this is not a gap). */
  /** After a loss of connection — at once and then with a growing pause, until the trust view is live again. */
  private trustRetry: ReturnType<typeof setTimeout> | null = null;
  private retryTrust(attempt = 0): void {
    if (this.trustRetry) return;
    this.trustRetry = setTimeout(() => {
      this.trustRetry = null;
      if (this.trustGap) void this.connectTrust().catch(() => this.retryTrust(attempt + 1));
    }, reconnectPause(attempt));
  }
  disconnectTrust(): void { if (this.trustRetry) { clearTimeout(this.trustRetry); this.trustRetry = null; } const l = this.live; if (l) { this.live = null; for (const s of l.subs.values()) s.close(); } }

  /** The trust view is interrupted — first try to restore it (on request, not on a timer); if that fails, refuse. */
  private async requireTrust(): Promise<void> {
    if (!this.trustGap || !this.config.require_credential) return;
    try { await this.connectTrust(); }
    catch { throw new AccordError('unavailable', `the trust view has been interrupted since ${this.trustGap?.at}: ${this.trustGap?.reason}; results may be out of date`); }
  }

  /** Check the participants' passports against the current trust view. Called on every new trust event. */
  private revalidate(): void {
    const view = this.live?.view;
    if (!view || !this.config.require_credential) return;
    for (const p of this.participants()) {
      const c = p.credential;
      if (!c || c.revoked) continue;
      const reason = view.isCredentialRevoked(c.issuer, c.id) ? 'passport revoked'
        : !view.accreditationFor(c.issuer, c.kind, new Date(c.issued_at)) ? 'verifier accreditation revoked' : null;
      if (!reason) continue;
      this.saveParticipant({ ...p, credential: { ...c, revoked: true } });
      this.unfollow(p.did);
      for (const fn of this.revokedListeners) fn(p.did, reason);
    }
  }

  /** Registration: check the passport, remember the participant, fetch their journal. */
  async register(from: Did, body: unknown): Promise<Receipt> {
    const b = (body ?? {}) as { url?: unknown; credential?: unknown; disclosures?: unknown };
    let url: string;
    try { url = new URL(String(b.url)).toString(); } catch { throw new AccordError('bad_request', 'url: node address'); }
    let claims: Record<string, Json> = {};
    let credential: Participant['credential'] = null;
    if (this.config.require_credential) {
      const r = verifyCredentialBundle({ credential: b.credential, disclosures: b.disclosures }, from, await this.trustView(), { audience: this.did });
      if (!r.ok) throw new AccordError('forbidden', `passport not accepted: ${r.errors.join('; ')}`);
      const kinds = Array.isArray(this.config.require_credential) ? this.config.require_credential : [this.config.require_credential];
      if (!kinds.includes(r.credential.kind)) throw new AccordError('forbidden', `a passport of kind ${kinds.join(' or ')}`);
      const missing = this.config.required_claims.filter(c => !(c in r.claims));
      if (missing.length) throw new AccordError('forbidden', `must be disclosed: ${missing.join(', ')}`);
      claims = r.claims;
      credential = { id: r.credential.id, issuer: r.credential.issuer, kind: r.credential.kind, issued_at: r.credential.issued_at, expires_at: r.credential.expires_at };
    }
    const prev = this.participant(from);
    if (this.fork(from)) throw new AccordError('chain_mismatch', 'a fork of the participant\'s journal is proven (02 §Fork)');
    if (prev?.diverged) throw new AccordError('chain_mismatch', `the participant's journal history diverged: ${prev.diverged}`);
    this.saveParticipant({ did: from, url, claims, credential, head: prev?.head ?? null, registered_at: prev?.registered_at ?? new Date().toISOString(), synced_at: prev?.synced_at ?? null, last_receipt: prev?.last_receipt ?? null });
    return this.catchUp(from);
  }

  // ---------- admission of participants' records ----------

  private follows = new Map<Did, LogSubscription>();
  private ingestQueue = new Map<Did, Promise<unknown>>();
  private receiptListeners = new Set<(r: Receipt) => void>();
  private copyListeners = new Set<(p: Participant, copies: StoredCopy[]) => void>();
  /** A participant's newly accepted records — at the moment of admission (for query subscriptions and the indexer's rules). */
  onCopies(fn: (p: Participant, copies: StoredCopy[]) => void): () => void { this.copyListeners.add(fn); return () => this.copyListeners.delete(fn); }

  /**
   * Query subscription: check the query and send every new record matching it — right after admission, subject to the
   * visibility rules (visible) and the author's passport. No polling and no 'what is new since last time'.
   */
  async watchQuery(q: SearchQuery, send: (body: Json) => void): Promise<() => void> {
    await this.requireTrust();
    const schema = (await this.schemas()).find(s => s.id === q.schema)?.body;
    if (!schema) throw new AccordError('not_found', 'this indexer has no such schema');
    const errs = queryErrors(schema, q);
    if (q.after !== undefined) errs.push('after: only for search — a subscription starts from new records');
    if (errs.length) throw new AccordError('bad_request', errs.join('; '));
    const hash = qHash(q);
    return this.onCopies((p, copies) => {
      if (p.diverged || (p.credential && (p.credential.revoked || Date.parse(p.credential.expires_at) <= Date.now()))) return;
      const cur = this.current(p.did).filter(c => c.schema === q.schema && (!this.policy.visible || this.policy.visible(p, c)));
      const all = cur.map(c => c.record);
      const context = all.filter(r => r.type !== q.type);
      for (const c of copies) {
        if (!cur.some(x => x.id === c.id) || !matchRecord(schema, q, c.record)) continue;
        if (!inZone(q, hitDistance(schema, q, c.record, all))) continue;
        send({ query_hash: hash, record: c.record, context, author: { claims: p.claims, url: p.url, ...(p.mirrors?.length ? { mirrors: p.mirrors } : {}) } } as unknown as Json);
      }
    });
  }

  /** Receipts at the moment of issue (after registration and after every new batch of the participant's records). */
  onReceipt(fn: (r: Receipt) => void): () => void { this.receiptListeners.add(fn); return () => this.receiptListeners.delete(fn); }

  /** Check records against the schemas, store the accepted ones, issue a receipt. The records are already verified as a chain. */
  private async ingest(did: Did, records: SignedRecord[], head: LogHead): Promise<Receipt> {
    const p = this.participant(did)!;
    const schemas = new Map((await this.schemas()).map(s => [s.id, s.body]));
    const accepted: RecordId[] = [];
    const rejected: { id: RecordId; errors: string[] }[] = [];
    const fresh: StoredCopy[] = [];
    const removed = this.removed();
    for (const r of records) {
      if (r.visibility !== 'public' || r.schema === null) continue;   // not for the indexer
      const id = recordId(r);
      if (removed[id]) { rejected.push({ id, errors: [`removed by court decision: warrant ${removed[id]}`] }); continue; }
      const schema = schemas.get(r.schema as RecordId);
      if (!schema) { rejected.push({ id, errors: ['the schema does not belong to this indexer'] }); continue; }
      const errors = validateBySchema(schema, r.type, r.body);
      if (errors.length) { rejected.push({ id, errors }); continue; }
      const refused = this.policy.admit ? await this.policy.admit(p, r, this) : [];
      if (refused.length) { rejected.push({ id, errors: refused }); continue; }
      // while the check was running (await), the record may have been removed by a warrant: the check and the write of the copy are one synchronous step,
      // with no await between them, otherwise a removed record would return to the results (spec 03 §Removal by court decision)
      const gone = this.removed()[id];
      if (gone) { this.policy.settle?.(r, false); rejected.push({ id, errors: [`removed by court decision: warrant ${gone}`] }); continue; }
      const copy: StoredCopy = { record: r, id, schema: r.schema as RecordId, key: recordKey(schema, r.type, r.body) };
      try { appendFileSync(this.cPath(did), JSON.stringify(copy) + '\n'); }
      catch (e) { this.policy.settle?.(r, false); throw e; }
      this.policy.settle?.(r, true);
      accepted.push(id);
      fresh.push(copy);
    }
    const receipt = signReceipt(this.keys, { author: did, seq: head.seq, head: head.id, accepted, rejected, accepted_at: new Date().toISOString() });
    const m = mirrorsOf(records);
    const last = records.at(-1);
    this.saveParticipant({ ...p, ...(last ? { last_record: last } : {}), head, synced_at: new Date().toISOString(), last_receipt: receipt, ...(m.length ? { mirrors: m } : {}) });
    for (const fn of this.receiptListeners) { try { fn(receipt); } catch { /* */ } }
    if (fresh.length) for (const fn of this.copyListeners) { try { fn(this.participant(did)!, fresh); } catch { /* */ } }
    return receipt;
  }

  /**
   * Subscribe to a participant's journal: new records (catalog updates and so on) arrive
   * at once, the indexer admits them and issues a receipt. If the history is replaced, the subscription
   * is closed and the participant is marked as diverged.
   */
  async follow(did: Did, skip?: string, attempt?: number): Promise<void> {
    if (this.follows.has(did)) return;
    const p = this.participant(did);
    if (!p || p.credential?.revoked || p.diverged) return;
    // sources in order: the author, then their mirrors (spec 13): if the author is offline, the journal comes from a mirror
    const sources = [{ key: 'author', url: p.url, mirror: null as StorageRef | null }, ...(p.mirrors ?? []).map(m => ({ key: m.did, url: m.url, mirror: m }))];
    for (const src of sources.filter(s => s.key !== skip)) {
      // continue from the freshest known head: that of our own subscription or the one accepted at registration (catchUp)
      const h1 = this.heads.get(did) ?? null, h2 = this.participant(did)?.head ?? null;
      const anchor = (h1 && (!h2 || h1.seq >= h2.seq) ? h1 : h2) ?? undefined;
      let established = false;
      const onRecords = (recs: SignedRecord[]) => {
        this.heads.set(did, sub.head() ?? anchor ?? null);
        if (!recs.length) return;
        const head = { author: did, seq: recs.at(-1)!.seq, id: recordId(recs.at(-1)!) };
        const prev = this.ingestQueue.get(did) ?? Promise.resolve();
        this.ingestQueue.set(did, prev.then(() => this.ingest(did, recs, head)).catch(() => {}));
      };
      // the connection was lost after it was established — go straight to the next source (on the loss event, not on a timer)
      const lost = () => { if (this.follows.get(did) !== sub) return; this.follows.delete(did); if (established && !this.closing.has(sub)) void this.follow(did, src.key); };
      const sub: LogSubscription = src.mirror
        ? subscribeMirroredLog(src.url, this.keys, src.mirror.did, did, { ...(anchor ? { anchor } : {}), onRecords, onClose: lost,
          // the mirror served the wrong thing — the mirror is at fault, not the author: on to the next source
          onError: () => { this.closing.add(sub); sub.close(); if (this.follows.get(did) === sub) { this.follows.delete(did); if (established) void this.follow(did, src.key); } } })
        : subscribeLog(src.url, this.keys, did, { ...(anchor ? { anchor } : {}), onRecords, onClose: lost,
          onError: e => { const cur = this.participant(did); if (cur) this.saveParticipant({ ...cur, diverged: e.message }); this.unfollow(did); void this.proveFork(did).catch(() => {}); } });
      this.follows.set(did, sub);
      try { await sub.ready; established = true; this.followSource.set(did, src.key); for (const fn of this.sourceListeners) { try { fn(did, src.key); } catch { /* */ } } return; }
      catch { if (this.follows.get(did) === sub) this.follows.delete(did); this.closing.add(sub); sub.close(); }
    }
    // the journal was being followed and no source answers now: try again after a growing pause
    if (skip === undefined && attempt === undefined) return;
    clearTimeout(this.followRetries.get(did));
    const n = attempt ?? 0;
    this.followRetries.set(did, setTimeout(() => { this.followRetries.delete(did); void this.follow(did, undefined, n + 1); }, reconnectPause(n)));
  }
  private followRetries = new Map<Did, ReturnType<typeof setTimeout>>();
  /** The journal head of the current subscription — the next source continues from it. */
  private heads = new Map<Did, LogHead | null>();
  /** Subscriptions closed by us (their loss is no reason to look for another source). */
  private closing = new WeakSet<object>();

  unfollow(did: Did): void { clearTimeout(this.followRetries.get(did)); this.followRetries.delete(did); const s = this.follows.get(did); if (s) { this.closing.add(s); s.close(); } this.follows.delete(did); }
  /** Where the participant's journal is coming from now: 'author', the did of a mirror or null. */
  followingFrom(did: Did): string | null { return this.followSource.get(did) ?? null; }
  private followSource = new Map<Did, string>();
  private sourceListeners = new Set<(did: Did, source: string) => void>();
  /** Learn where the participant's journal started coming from after a (re)connection: 'author' or the did of a mirror. */
  onSource(fn: (did: Did, source: string) => void): () => void { this.sourceListeners.add(fn); return () => this.sourceListeners.delete(fn); }

  /** Subscribe to all active participants (for example, when the service starts). */
  async followAll(): Promise<void> { await Promise.all(this.participants().map(p => this.follow(p.did))); }
  stopFollowing(): void { for (const d of [...this.follows.keys(), ...this.followRetries.keys()]) this.unfollow(d); }

  /** Catch up with the participant's journal from the known head (at registration) and subscribe to what follows. */
  private async catchUp(did: Did): Promise<Receipt> {
    const p = this.participant(did)!;
    this.unfollow(did);
    let fetched: { records: SignedRecord[]; head: LogHead | null };
    try { fetched = await fetchLog(this.channel(p.url), this.keys, did, p.head ?? undefined); }
    catch (e) {
      this.saveParticipant({ ...p, diverged: (e as Error).message });
      await this.proveFork(did).catch(() => null);
      throw new AccordError('chain_mismatch', (e as Error).message);
    }
    const head = fetched.head;
    if (!head) throw new AccordError('bad_request', 'the participant\'s journal is empty');
    const receipt = await this.ingest(did, fetched.records, head);
    this.heads.set(did, head);
    await this.follow(did);
    return receipt;
  }

  // ---------- fork (02 §Fork) ----------

  private forkPath(did: Did) { return join(Indexer.paths(this.dir).forks, `${fileOf(did)}.json`); }
  /** Proof of a fork in the author's journal, if there is one. */
  fork(did: Did): ForkProof | null { const p = this.forkPath(did); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as ForkProof : null; }

  /**
   * Accept a fork proof (our own or sent by anyone): the author is no longer served,
   * search returns the proof instead of their records; a repeated registration is refused.
   */
  acceptFork(x: unknown): ForkProof {
    const f = asForkProof(x);
    if (!f) throw new AccordError('bad_request', 'this is not a fork proof: two different signed records by the author with the same seq');
    if (!this.fork(f.author)) writeFileSync(this.forkPath(f.author), JSON.stringify(f) + '\n');
    const p = this.participant(f.author);
    if (p) { this.saveParticipant({ ...p, diverged: `journal fork at seq ${f.seq}` }); this.unfollow(f.author); }
    return f;
  }

  /** The history diverged — find the proof: the records the indexer has already seen against the author's full journal now. */
  private async proveFork(did: Did): Promise<ForkProof | null> {
    const p = this.participant(did);
    if (!p || this.fork(did)) return this.fork(did);
    const known = [...this.copies(did).map(c => c.record), ...(p.last_record ? [p.last_record] : [])];
    if (!known.length) return null;
    const now = await fetchLog(this.channel(p.url), this.keys, did);
    const f = findFork(known, now.records);
    return f ? this.acceptFork(f) : null;
  }

  // ---------- reviews ----------

  /** Accept a copy of a review: the author's signature, a certificate of a trusted ledger, the author is a party to the deal. */
  private reviewListeners = new Map<Did, Set<(r: SignedRecord) => void>>();
  async acceptReview(from: Did, record: unknown): Promise<{ accepted: true }> {
    // hidden review (spec 07 §Hidden review): instead of a deal certificate — a proof of the ticket, checked against the network
    const v = (record as SignedRecord | null)?.type === RT_REVIEW_HIDDEN ? await verifyHiddenReview(record, this.config.chains ?? []) : verifyReview(record, this.config.chains ?? []);
    if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
    if (v.review.author !== from) throw new AccordError('forbidden', 'a copy of a review must be sent by its author');
    if (this.removed()[recordId(v.review)]) throw new AccordError('forbidden', 'the review was removed by court decision');
    const p = join(Indexer.paths(this.dir).reviews, `${fileOf(v.body.subject)}.jsonl`);
    if (existsSync(p) && readFileSync(p, 'utf8').includes(v.review.sig)) return { accepted: true };
    appendFileSync(p, JSON.stringify(v.review) + '\n');
    for (const fn of this.reviewListeners.get(v.body.subject) ?? []) { try { fn(v.review); } catch { /* */ } }
    return { accepted: true };
  }

  reviews(subject: Did): SignedRecord[] {
    const p = join(Indexer.paths(this.dir).reviews, `${fileOf(subject)}.jsonl`);
    return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SignedRecord) : [];
  }

  // ---------- removal by court decision (spec 03, ADR 0062) ----------

  /** Removed records: record id → warrant id. */
  removed(): Record<RecordId, string> { const f = Indexer.paths(this.dir).removed; return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }

  /**
   * Execute a court warrant: the warrant is signed by a trusted court, addressed to this indexer, has not expired and names the author's records.
   * Copies of the records are erased and never accepted again: they are absent from search, from query subscriptions and from reviews.
   * The execution is a record in our own journal: under which warrant and what was removed.
   */
  async remove(raw: unknown): Promise<SignedRecord> {
    const v = verifyWarrant(raw);
    if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
    const w = v.warrant, sc = w.scope.remove;
    if (!(this.config.courts ?? []).includes(w.issuer)) throw new AccordError('forbidden', 'the warrant was not issued by a court this indexer trusts');
    if (w.to !== this.did || !sc) throw new AccordError('forbidden', 'the warrant is not for removal at this indexer');
    if (!sc.records?.length || !sc.author) throw new AccordError('bad_request', 'an indexer holds only records: required are records and author');
    const rm = this.removed();
    for (const id of sc.records) rm[id as RecordId] = v.id;
    writeFileSync(Indexer.paths(this.dir).removed, JSON.stringify(rm, null, 2) + '\n');
    const f = this.cPath(sc.author);
    if (existsSync(f)) { const keep = this.copies(sc.author).filter(c => !rm[c.id]); writeFileSync(f, keep.map(c => JSON.stringify(c)).join('\n') + (keep.length ? '\n' : '')); }
    const p = this.participant(sc.author);
    if (p?.last_record && rm[recordId(p.last_record)]) { const { last_record: _, ...rest } = p; this.saveParticipant(rest); }
    // the review is signed with a role key: the author in the warrant is that key
    const rd = Indexer.paths(this.dir).reviews;
    for (const name of readdirSync(rd).filter(n => n.endsWith('.jsonl'))) {
      const all = readFileSync(join(rd, name), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SignedRecord);
      const keep = all.filter(r => !(r.author === sc.author && rm[recordId(r)]));
      if (keep.length !== all.length) writeFileSync(join(rd, name), keep.map(r => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''));
    }
    return this.log.append({ type: RT_INDEXER_REMOVED, body: { warrant: w, records: sc.records, author: sc.author, at: new Date().toISOString() } as unknown as Json });
  }

  // ---------- search ----------

  /**
   * Search over the copies. Returns **all** matches for the filter (page by page) and
   * the authors' context records. The order follows the query's sort (without it — by distance when near is given), then id and variant;
   * the agent recomputes the sort key of each row itself (spec: 03 §Result order).
   */
  async search(full: SearchQuery): Promise<SearchResultsBody> {
    await this.requireTrust();
    // after is a cursor: the last row of the previous page (spec 03 §Result order). It is part of the query, and therefore of the
    // query_hash of the signed response: the indexer commits that the page holds all rows strictly after the cursor.
    const q = (full ?? {}) as SearchQuery, after = q.after;
    const schemas = new Map((await this.schemas()).map(s => [s.id, s.body]));
    const schema = schemas.get(q.schema);
    if (!schema) throw new AccordError('not_found', 'this indexer has no such schema');
    const errs = queryErrors(schema, q);
    if (errs.length) throw new AccordError('bad_request', errs.join('; '));

    const found: SearchItem[] = [];
    const context = new Map<Did, SignedRecord[]>();
    const forks: ForkProof[] = [];
    for (const p of this.participants()) {
      // forked journal: if the author's records would have matched, the fork proof is returned instead of them
      const forked = this.fork(p.did);
      if (forked) { if (this.current(p.did).some(c => c.schema === q.schema && c.record.type === q.type && matchRecord(schema, q, c.record))) forks.push(forked); continue; }
      if (p.diverged || (p.credential && (p.credential.revoked || Date.parse(p.credential.expires_at) <= Date.now()))) continue;   // a revoked or expired passport, a diverged history — not shown
      const cur = this.current(p.did).filter(c => c.schema === q.schema && (!this.policy.visible || this.policy.visible(p, c)));
      const ctx = cur.filter(c => c.record.type !== q.type).map(c => c.record);
      const all = cur.map(c => c.record);
      const byAuthor = authorDistance(schema, q, all);
      if (q.near && q.near.on !== 'record' && !inZone(q, byAuthor)) continue;
      for (const c of cur) {
        if (c.record.type !== q.type) continue;
        const m = matchRecord(schema, q, c.record);
        if (!m) continue;
        // distance is computed from the same records the agent will see: the record itself and the author's context (spec 03 §Verification by the agent)
        const dist = q.near ? hitDistance(schema, q, c.record, [c.record, ...ctx]) : null;
        if (!inZone(q, dist)) continue;
        context.set(p.did, ctx);
        const rows = q.group === 'variant' && m.variants.length ? m.variants.map(v => [v]) : [m.variants];
        for (const variants of rows) found.push({ id: c.id, author: p.did, variants, distance_m: dist, key: hitSortKey(schema, q, c.record, variants, dist) });
      }
    }
    found.sort((a, b) => compareHits(q, a, b));
    const limit = q.limit ?? SEARCH_LIMIT_DEFAULT;
    const rest = after ? found.filter(x => compareHits(q, after, x) < 0) : found;
    const page = rest.slice(0, limit);
    const authorsInPage = [...new Set(page.map(x => x.author))];
    const authors: Record<string, { claims: Record<string, Json>; credential_expires_at: string | null; url: string | null }> = {};
    for (const d of authorsInPage) { const p = this.participant(d)!; authors[d] = { claims: p.claims, credential_expires_at: p.credential?.expires_at ?? null, url: p.url, ...(p.mirrors?.length ? { mirrors: p.mirrors } : {}) }; }
    const records = new Map<RecordId, SignedRecord>();
    for (const it of page) {
      const c = this.current(it.author).find(x => x.id === it.id);
      if (c) records.set(c.id, c.record);
    }
    for (const d of authorsInPage) for (const r of context.get(d) ?? []) records.set(recordId(r), r);
    const response = signSearchResponse(this.keys, {
      query_hash: queryHash(full), at: new Date().toISOString(), total: found.length,
      items: page, more: rest.length > limit, authors,
    });
    return { response, records: [...records.values()], ...(forks.length ? { forks } : {}) };
  }

  // ---------- messages ----------

  /** Open query subscriptions: close them with an explicit event (for example, when the trust view is interrupted). */
  private queryWatchClosers = new Set<(reason: string) => void>();

  /** The indexer.watch stream: a participant gets their receipts at the moment of issue. */
  streams(): Record<string, StreamHandler> {
    return {
      // a query subscription has the same access and the same usage as a single search (spec 03 §Search subscription):
      // opening it is one search; it lives until the end of the pass; the end of the stream is an explicit indexer.query.closed event with the number of
      // matches sent (sent), so that the subscriber sees both a loss of connection and missed events (each match carries n)
      [MT_INDEXER_QUERY_WATCH]: (env, send) => {
        let grant: { until: number } | null;
        try { grant = this.gate(env.from); }
        catch (e) { const x = e as AccordError; send('accord.error', { code: x.code ?? 'payment_required', message: x.detail ?? x.message }); return; }
        const q = env.body as unknown as SearchQuery;
        let off: (() => void) | null = null, closed = false, n = 0, timer: (() => void) | null = null;
        const stop = () => { closed = true; off?.(); off = null; timer?.(); this.queryWatchClosers.delete(close); };
        const close = (reason: string) => { if (closed) return; stop(); send(MT_INDEXER_QUERY_CLOSED, { query_hash: qHash(q), reason, sent: n }); };
        this.watchQuery(q, b => { if (!closed) send(MT_INDEXER_QUERY_MATCH, { ...(b as Record<string, Json>), n: ++n }); })
          .then(f => {
            if (closed) { f(); return; }
            off = f;
            this.queryWatchClosers.add(close);
            send(MT_INDEXER_QUERY_WATCHING, { query_hash: qHash(q), ...(grant ? { until: new Date(grant.until).toISOString() } : {}) });
            // the end of the paid term is a one-shot trigger exactly at the moment it ends, not polling
            if (grant) timer = atDeadline(grant.until, () => close('the pass has expired — a new search subscription is required'));
          }, e => { closed = true; const x = e as AccordError; send('accord.error', { code: x.code ?? 'bad_request', message: x.detail ?? x.message }); });
        return stop;
      },
      // reviews of a participant: past ones at once, new ones at the moment of admission (spec 07)
      [MT_INDEXER_REVIEWS_WATCH]: (env, send) => {
        const subject = (env.body as { subject?: unknown } | null)?.subject;
        if (!isDid(subject)) { send('accord.error', { code: 'bad_request', message: '{ subject }' }); return; }
        send(MT_INDEXER_REVIEWS_PUSH, { subject, reviews: this.reviews(subject) as unknown as Json });
        const fn = (r: SignedRecord) => send(MT_INDEXER_REVIEWS_PUSH, { subject, reviews: [r] as unknown as Json });
        let set = this.reviewListeners.get(subject); if (!set) this.reviewListeners.set(subject, set = new Set());
        set.add(fn);
        return () => { set!.delete(fn); };
      },
      [MT_INDEXER_WATCH]: (env, send) => {
        const p = this.participant(env.from);
        if (!p) throw new Error('the participant is not registered');
        send(MT_INDEXER_RECEIPT, (p.last_receipt ?? null) as unknown as Json);
        return this.onReceipt(r => { if (r.author === env.from) send(MT_INDEXER_RECEIPT, r as unknown as Json); });
      },
    };
  }

  handlers(): Record<string, MessageHandler> {
    const receipt = (env: Envelope, r: Receipt) => replyTo(this.keys, env, { type: MT_INDEXER_RECEIPT, body: r as unknown as Json });
    return {
      [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env),
      [MT_INDEXER_SCHEMAS]: async env => replyTo(this.keys, env, { type: MT_INDEXER_SCHEMA_LIST, body: { schemas: (await this.schemas()).map(s => s.record) as unknown as Json } }),
      [MT_INDEXER_REGISTER]: async env => receipt(env, await this.register(env.from, env.body)),
      [MT_INDEXER_REVIEW]: async env => replyTo(this.keys, env, { type: MT_INDEXER_REVIEW_LIST, body: await this.acceptReview(env.from, (env.body as { record?: unknown } | null)?.record) as unknown as Json }),
      [MT_INDEXER_REVIEWS]: async env => replyTo(this.keys, env, { type: MT_INDEXER_REVIEW_LIST, body: { reviews: this.reviews(String((env.body as { subject?: unknown } | null)?.subject) as Did) as unknown as Json } }),
      [MT_INDEXER_REMOVE]: async env => replyTo(this.keys, env, { type: MT_INDEXER_REMOVED, body: { record: await this.remove((env.body as { warrant?: unknown } | null)?.warrant) as unknown as Json } }),
      [MT_INDEXER_FORK]: async env => { const f = this.acceptFork(env.body); return replyTo(this.keys, env, { type: MT_INDEXER_FORK_ACCEPTED, body: { author: f.author, seq: f.seq } }); },
      [MT_INDEXER_SEARCH]: async env => { this.gate(env.from); return replyTo(this.keys, env, { type: MT_INDEXER_RESULTS, body: (await this.search(env.body as unknown as SearchQuery)) as unknown as Json }); },
    };
  }
}

/** One-shot trigger at the moment deadline (ms). A long term is split into parts: setTimeout holds no more than ~24.8 days. */
function atDeadline(deadline: number, fn: () => void): () => void {
  const MAX = 2_147_483_647;
  let t: ReturnType<typeof setTimeout>;
  const arm = () => { const d = deadline - Date.now(); t = d > MAX ? setTimeout(arm, MAX) : setTimeout(fn, Math.max(0, d)); };
  arm();
  return () => clearTimeout(t);
}

export { isDid };
