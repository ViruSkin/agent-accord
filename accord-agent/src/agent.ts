// Framework of a person's agent: passport, indexers, search with verification, comparing indexers. spec: 03, 09
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  keepTrying, refusedByIndexer, readJson, createKeyFile, loadKeyFile, rotateParticipantKeys, type KeyRotation, HttpChannel, Log, FileLogStorage, writeReview, signAnonReview, verifyReview, RT_REVIEW_HIDDEN, dealKeyBinding, generateKeyPair,
  partiesOf, signActing, requestCredentialCopies, requestUserCredential, createPresentation, keyPairFromSeed, fromB64u, toB64u as b64u, type Envelope as CopyEnvelope, reviewClaim, verifyReviewClaim, RT_REVIEW_CLAIM, subscribeLog, watchReviews, sendReview, fetchReviews, computeReputation, principalsOf, rolesOf,
  type Closure, type Reputation, type TrustedChain, type HashId, type SignedRecord, request, createEnvelope, fetchIndexerSchemas, verifySearchResults, queryErrors, nextPageQuery, seamErrors, hitSortKey, compareHits, type SortValue,
  applyForCredential, learnKeys, awaitCredential as awaitVerifierDecision, queryHash, discover, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS, MT_INDEXER_FREE, MT_INDEXER_PASS_ISSUED, verifySearchPass, toHex, requestMeeting, answerMeeting, askMirror, keepMirror, mirrorsOf, fetchLogAny, RT_STORAGE, type StorageReceipt, mirrorClosedRecords, sendSealedCopies, type Requester, answerEntry, type EntryTicket, type EntryRequest, type HolderProof, type SearchPass, type MeetingDeal, type MeetingRequest, type MeetingToken, type ProximityLink,
  type KeyPair, type Did, type RecordId, type Json, type SchemaBody, type SearchQuery, type VerifiedHit, type SearchResponse, type ForkProof, reportFork,
  type IndexerSchema, type Channel, type Credential, type Disclosure,
  ARBITER_SCHEMA, RT_ARBITER_LISTING, listedTariff, tariffErrors, tariffFee, schemaId, type ArbiterListing, issuePower, presentPower, powerCovers, hashId, statusTag, type PowerCheck, POWER_TYPE, type PowerScope, type PowerFields, type DocumentPresentation, type Offer,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, isSealed, unseal, type HeldDocument, verifyDocument, holdingTag, documentDigest, signHolderProof, holderProofToQr,
  ProviderDeals, handleLogGet, verifyReceipt, subscribeStream, recordId, MT_INDEXER_WATCH, validateBySchema, selectDisclosures, verifyCredentialBundle, type PresentationBody, MT_LOG_GET, MT_INDEXER_REGISTER, MT_INDEXER_RECEIPT,
  type DealBehavior, type MessageHandler, type Receipt, type Visibility, writeJson, canonicalString, verifyPower,
  drawnQuote, RESPONDENT_ROLE, type ArbiterCandidate, type ArbiterCase, type Agreement,
} from 'accord-core';

import { payFromAccount, cashOut, fundFromAccount, type IssuerRef } from '../../accord-issuer/src/index.ts';
import { DealsOnBehalf } from './on-behalf.ts';
import { WalletCopy, type LightOptions, type StorageAt, Whereabouts, ClaimsAgainstUs, isClaim, type ClaimTerms, Party, seatOf, drawnArbiter, appealRuling, disputeWithDrawn, showArbiter, type ArbiterSeat, searchHour, ChainClient, documentHolding, documentRevokeBody, revokes, passportLeaf, documentRevocation, type PlanPublic, verifyReviewPerson, verifyHiddenReview, type LineTo, type ShieldedAddress, type VoteProxy } from '../../accord-chain/src/index.ts';
import { AgentDeals } from './deals.ts';
import { OwnNodes } from './own.ts';
import { DocumentWallet } from './documents.ts';
import { Purses } from './purse.ts';
import { Will } from './will.ts';
import { Paid } from './paid.ts';

export interface IndexerEntry { did: Did; url: string; schemas: IndexerSchema[]; added_at: string }

/** A query not tied to a particular indexer: the schema is given by name. */
export type QueryTemplate = Omit<SearchQuery, 'schema' | 'v'> & { v?: 0; schema: string };

/** A hit. indexer — who returned it; for hits from the own node list it is the agent itself (own). */
export interface Hit extends VerifiedHit { indexer: Did; schema: IndexerSchema; own?: boolean }

export interface SearchOutcome {
  indexer: Did;
  query: SearchQuery;
  total: number;
  hits: Hit[];
  /** Response verification errors: the indexer answered incorrectly, so the response is not trusted. */
  errors: string[];
  /** Signed response of the last page (the own node list has none). */
  response?: SearchResponse;
  /** Fork proofs for the journals of authors whose records would have matched (02 §Fork): do not trust such authors. */
  forks?: ForkProof[];
  /** Results of the own node list (not of an indexer). */
  own?: boolean;
}

export interface PersonCredentialState {
  verifier: Did; verifier_url: string; application_id: string; status: string;
  credential: Credential | null; disclosures: Disclosure[] | null;
}

export type ChannelFactory = (url: string) => Channel;
/** How many signed search responses are kept. */
const KEEP_EVIDENCE = 500;
const fileOf = (did: Did) => did.slice(did.lastIndexOf(':') + 1);

/** A person from the trust circle: did and the address where their journal can be read (gateway or mirror). */
export interface CircleMember { did: Did; url: string; name?: string }

export class Agent {
  /** Party in the Accord Network: shielded wallet, deal keys, own escrow lines. */
  party: Party | null = null;
  /** Joint purses with other agents (ADR 0127). */
  readonly purses: Purses;
  /** The person's will (ADR 0133). */
  readonly will: Will;
  /** Money outside deals: pay and tell, be told (ADR 0180). */
  readonly paid: Paid;
  /** Claims against the person after closed deals (ADR 0141). */
  readonly claims: ClaimsAgainstUs;
  /** Deals made with a principal's money: we tell them, or we are told (ADR 0148). */
  readonly onBehalf: DealsOnBehalf;
  /** Our address, for the arbiters of our deals (ADR 0142). */
  readonly whereabouts: Whereabouts;
  private constructor(readonly dir: string, readonly keys: KeyPair, private readonly channel: ChannelFactory, readonly log: Log) { this.purses = new Purses(this, channel); this.will = new Will(this, channel); this.paid = new Paid(this, channel); this.onBehalf = new DealsOnBehalf(this, channel);
    const me = this;
    this.whereabouts = new Whereabouts({ dir, keys, agreements: () => [...me.deals.agreements(), ...me.provided().deals()].map(d => d.agreement), arbiterUrl: d => me.arbiterUrl(d),
      others: () => me.onBehalf.list().map(d => d.agreement), acting: id => me.acting(id as HashId), indexers: () => me.indexers().map(ix => ({ did: ix.did, url: ix.url, keys: me.searchKeys(ix.did) })) }, channel);
    this.claims = new ClaimsAgainstUs({ dir, keys, get party() { return me.party; }, closure: id => me.closure(id),
      deal: id => me.deals.agreement(id) ?? me.provided().deal(id)?.agreement ?? null, keep: a => { me.provided().keep(a); }, arbiterUrl: d => me.arbiterUrl(d) }, channel);
  }

  static paths(dir: string) {
    return { keys: join(dir, 'keys.json'), next: join(dir, 'next-key.json'), trust: join(dir, 'trust.json'), own: join(dir, 'own'), indexers: join(dir, 'indexers'), evidence: join(dir, 'evidence'), credential: join(dir, 'credential.json'), copies: join(dir, 'credential-copies.json'), documents: join(dir, 'documents.json'), log: join(dir, 'log.jsonl'), closures: join(dir, 'closures'), circle: join(dir, 'circle.json'), bank: join(dir, 'bank.json') };
  }
  /** New agent. The next-key secret (the next key set) goes into a separate file next-key.json: it SHOULD be moved off the machine. */
  static async init(dir: string): Promise<Agent> { createKeyFile(Agent.paths(dir).keys, { nextPath: Agent.paths(dir).next }); return Agent.open(dir); }
  static async open(dir: string, channel: ChannelFactory = url => new HttpChannel(url)): Promise<Agent> {
    const p = Agent.paths(dir);
    const keys = loadKeyFile(p.keys);
    for (const d of [p.indexers, p.evidence, p.closures]) mkdirSync(d, { recursive: true });
    return new Agent(dir, keys, channel, await Log.open(keys, new FileLogStorage(p.log)));
  }
  get did(): Did { return this.keys.did; }

  /**
   * Rotate the keys (spec 01 §Key rotation) to the set announced in advance: needs the next-key secret (nextPath,
   * next-key.json by default; the new next-key secret is written there too). did, passport, journal, reputation and wallet stay the same.
   * The rotation record goes into the own journal: subscribers (indexers, deal parties) learn at once, and signatures made
   * later with the previous keys no longer pass with them.
   */
  async rotateKeys(o: { nextPath?: string; afterPath?: string; leaked?: boolean } = {}): Promise<{ rotation: KeyRotation; record: SignedRecord }> {
    const p = Agent.paths(this.dir);
    const party = this.party;
    return rotateParticipantKeys(p.keys, this.keys, this.log, { nextPath: o.nextPath ?? p.next, ...(o.afterPath ? { afterPath: o.afterPath } : {}), ...(o.leaked ? { leaked: true } : {}),
      // the network learns of the rotation from a signature by the new set: from then on it rejects operations signed by the previous set (spec 12 §Key rotation)
      ...(party ? { announce: async () => {
      await party.client.must('keys.rotate', {});
      // the former secret opens the former wallet too
      if (o.leaked) await party.moveWallet().catch(e => console.error(`the wallet has not been moved to the new keys: ${(e as Error).message}`));
    } } : {}) });
  }

  // ---------- holder documents (ADR 0014) ----------
  /** Documents issued to the person: health card records, prescriptions, etc. The format belongs to the issuer. */
  get documents(): DocumentWallet { return new DocumentWallet(Agent.paths(this.dir).documents, () => new Set([this.did, ...Object.values(this.docKeys()).map(r => this.party?.dealKey(r).did).filter((d): d is Did => !!d)])); }

  // ---------- transferable documents (ADR 0016): tickets, etc. ----------
  private docKeysFile() { return join(this.dir, 'document-keys.json'); }
  /** One-time holder keys: key ref → did (for own transferable documents). */
  private docKeys(): Record<string, string> { return existsSync(this.docKeysFile()) ? JSON.parse(readFileSync(this.docKeysFile(), 'utf8')) as Record<string, string> : {}; }
  /** A new one-time key to which a document (ticket) will be issued or transferred. Linked to nobody but its holder. */
  holderKey(ref: string): Did {
    if (!this.party) throw new Error('the agent is not connected to the network');
    const did = this.party.dealKey(ref).did;
    const all = this.docKeys(); if (!all[did]) { all[did] = ref; writeJson(this.docKeysFile(), all); }
    return did;
  }
  /** Holder key (one-time): to sign a request with it, for example a search with a pass. */
  holderKeys(holder: Did): KeyPair { return this.keyFor(holder); }
  private passesFile() { return join(this.dir, 'search-passes.json'); }
  /** Search passes by indexer (spec 03 §Search subscription). */
  searchPasses(): Record<string, SearchPass> { return existsSync(this.passesFile()) ? JSON.parse(readFileSync(this.passesFile(), 'utf8')) as Record<string, SearchPass> : {}; }
  /** Search at the indexer with this pass (sign the search with its key). */
  useSearchPass(p: SearchPass) { writeJson(this.passesFile(), { ...this.searchPasses(), [p.issuer]: p }); }
  /** Ask for this hour's free share at the indexer (spec 03 §Search subscription, ADR 0118): the passport is proven without being shown. */
  async freeSearchPass(indexer: Did): Promise<SearchPass | null> {
    const w = this.party?.wallet;
    if (!w?.anonymous) return null;
    const hour = searchHour(), holder = this.holderKey(`free-search:${indexer}:${hour}`), k = this.keyFor(holder);
    if (this.searchPasses()[indexer]?.holder === holder) return null;       // this hour's share has been spent
    const person = await w.searchProof(indexer, hour, holder);
    const r = await request(this.channel(this.indexer(indexer).url), k, createEnvelope(k, { to: indexer, type: MT_INDEXER_FREE, body: { person } as unknown as Json }), MT_INDEXER_PASS_ISSUED);
    const v = verifySearchPass((r.body as { pass?: unknown } | null)?.pass, { issuer: indexer, holder });
    if (!v.ok) throw new Error(`search pass: ${v.errors.join('; ')}`);
    this.useSearchPass(v.pass);
    return v.pass;
  }
  /** Which key signs the search: with a valid pass — the pass key, otherwise the own did. */
  private searchKeys(indexer: Did): KeyPair {
    const p = this.searchPasses()[indexer];
    return p && Date.now() >= Date.parse(p.from) && Date.now() < Date.parse(p.until) ? this.keyFor(p.holder) : this.keys;
  }
  private keyFor(holder: string): KeyPair {
    const ref = this.docKeys()[holder];
    if (!ref || !this.party) throw new Error('we do not have the key of this document');
    return this.party.dealKey(ref);
  }
  private async chainOf(): Promise<{ url: string; chain: string }> {
    if (!this.party) throw new Error('the agent is not connected to the network');
    return { url: this.party.client.url, chain: this.party.client.chain };
  }
  /** Who holds the document now (according to the network). */
  async documentHolder(id: string): Promise<Did | null> {
    const h = this.documents.get(id); if (!h) throw new Error('no such document');
    return (await documentHolding(await this.chainOf(), h.document, h.document.sigs[0]!.by))?.holder ?? null;
  }
  /**
   * Transfer a document (give a ticket as a gift): our one-time key signs the operation, and the network checks that we hold it and
   * that it may still be transferred. Returns a package for the recipient (document and fields); without the recipient's key it is useless to anyone.
   */
  async giveDocument(id: string, to: Did): Promise<HeldDocument> {
    const h = this.documents.get(id); if (!h) throw new Error('no such document');
    const holder = await this.documentHolder(id);
    if (!holder) throw new Error('the document is not transferable or not registered');
    const c = await this.chainOf();
    const client = await ChainClient.connect(c.url, this.keyFor(holder), c.chain);
    try {
      const r = await client.send('document.transfer', { tag: holdingTag(h.document), issuer: h.document.sigs[0]!.by, to });
      if (!r.ok) throw new Error(`the network did not accept the transfer: ${r.error}`);
    } finally { client.close(); }
    this.documents.remove(id);
    return h;
  }
  /** Accept a transferred document: it is ours only if our key holds it in the network. */
  async acceptDocument(h: HeldDocument): Promise<void> {
    const v = verifyDocument(h.document);
    if (!v.ok) throw new Error(`document: ${v.errors.join('; ')}`);
    const holder = (await documentHolding(await this.chainOf(), h.document, h.document.sigs[0]!.by))?.holder;
    if (!holder || !this.docKeys()[holder]) throw new Error('we are not the holder of this document in the network');
    if (!this.documents.add([h], { transferred: true }) && !this.documents.get(h.document.id)) throw new Error('the document was not accepted: the fields are not from it, or it was given away');
    const all = this.heldBy(); all[h.document.id] = holder; writeJson(join(this.dir, 'document-holders.json'), all);
  }
  /** Open data sealed to our one-time holder key (for example, the key of a channel period). */
  async unsealForHolder(s: unknown, holder: string): Promise<Json> {
    if (!isSealed(s)) throw new Error('expected sealed data');
    return unseal(s, holder === this.did ? this.keys : this.keyFor(holder));
  }
  /** Which of our keys holds each received document (for those issued to us, the key from the document itself). */
  private heldBy(): Record<string, string> { const f = join(this.dir, 'document-holders.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as Record<string, string> : {}; }
  /** The key that holds the document (issued to us — the key from the document itself, received as a gift — a one-time key). */
  private holdingKeys(id: string): KeyPair {
    const h = this.documents.get(id); if (!h) throw new Error('no such document');
    const holder = this.heldBy()[id] ?? h.document.holder;
    return holder === this.did ? this.keys : this.keyFor(holder);
  }
  /** Holder proof for presenting over the network (for — to whom): a fresh signature by our key that holds the document. */
  holderCode(id: string, forDid?: Did, challenge?: string): string {
    const h = this.documents.get(id); if (!h) throw new Error('no such document');
    return holderProofToQr(signHolderProof(this.holdingKeys(id), h.document.transfers > 0 ? holdingTag(h.document) : documentDigest(h.document), new Date(), forDid, challenge));
  }
  /** Documents the person's device can use to pass at an entrance over the near channel (ADR 0027). */
  entryTickets(): EntryTicket[] {
    const now = Date.now();
    // entry is possible at anyone who signed the document (the issuer); for a document with several signatures, at each of the signers
    return this.documents.list().filter(h => Date.parse(h.document.expires_at) > now).flatMap(h => [...new Set(h.document.sigs.map(s => s.by))].map(issuer => ({
      tag: h.document.transfers > 0 ? holdingTag(h.document) : documentDigest(h.document), issuer, key: this.holdingKeys(h.document.id), id: h.document.id })));
  }
  /**
   * Answer an entry challenge over the near channel: verify the issuer's signature, ask the person which document to
   * enter with (confirm returns a tag or null), sign a holder proof for this challenge. null — refusal.
   */
  answerEntry(link: ProximityLink, confirm: (r: EntryRequest) => HashId | null | Promise<HashId | null>): Promise<HolderProof | null> {
    return answerEntry(link, { tickets: this.entryTickets(), confirm });
  }

  /** Collect own documents from the issuer (clinic): the response is sealed to us. Returns the number of new ones. */
  async fetchDocuments(issuer: Did, url: string): Promise<number> {
    const res = await request(this.channel(url), this.keys, createEnvelope(this.keys, { to: issuer, type: MT_DOCUMENT_FETCH, body: {} }), MT_DOCUMENTS);
    if (res.from !== issuer) throw new Error('the wrong participant answered');
    const sealed = (res.body as { sealed?: unknown } | null)?.sealed;
    if (!isSealed(sealed)) throw new Error('the documents must be sealed to us');
    const open = await unseal(sealed, this.keys) as { documents?: HeldDocument[] };
    return this.documents.add(open.documents ?? []);
  }

  // ---------- power of attorney (spec 04 §Deal by power of attorney, ADR 0096) ----------

  /**
   * Issue a power of attorney to a representative: on our behalf, within scope, for a term. We sign it ourselves and attach
   * our passport (disclose — which claims to show to the parties). Give the document to the representative (acceptPower on their side).
   */
  grantPower(representative: Did, scope: PowerScope, o: { ttlMs: number; disclose?: string[] }): HeldDocument {
    const c = this.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('a power of attorney is signed with a passport: there is no passport');
    const h = issuePower(this.keys, { representative, scope, ttlMs: o.ttlMs, signer: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, o.disclose ?? []) } });
    const f = join(this.dir, 'powers-granted.json');
    writeJson(f, [...this.powersGranted(), h]);
    return h;
  }
  /** Powers of attorney we have issued (so that we can revoke them). */
  powersGranted(): HeldDocument[] { const f = join(this.dir, 'powers-granted.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as HeldDocument[] : []; }
  /** Revoke an issued power of attorney: a network operation, each party learns of it at the moment of the check; concluded deals stand. */
  async revokePower(id: string) {
    const h = this.powersGranted().find(x => x.document.id === id);
    if (!h) throw new Error('we did not issue such a power of attorney');
    if (!this.party) throw new Error('the agent is not connected to the network');
    return this.party.client.send('document.revoke', documentRevokeBody(h.document));
  }
  /**
   * A power of attorney together with what the representative needs for the job: the principal's payout address (selling on their
   * behalf) and one-time holder keys to which documents of purchases made for them will be issued (one per purchase).
   */
  grantPowerKit(representative: Did, scope: PowerScope, o: { ttlMs: number; disclose?: string[]; holders?: number }): PowerKit {
    if (!this.party) throw new Error('the agent is not connected to the network');
    const power = this.grantPower(representative, scope, o);
    const holders = Array.from({ length: o.holders ?? 5 }, (_, i) => this.holderKey(`power:${power.document.id}:${i}`));
    return { power, pay_to: this.payTo(), holders, ...(this.onBehalf.address ? { url: this.onBehalf.address } : {}) };
  }
  /**
   * Accept a power of attorney (we are the representative): false — it is not a power of attorney issued to us; one that does not
   * verify is an error. With a kit, also the address and the keys: the money of the principal will go to this address, so it is
   * taken only under a verified power of attorney and never replaced by another one. authority — whom we trust to appoint
   * representatives by law.
   */
  async acceptPower(x: HeldDocument | PowerKit, o: { authority?: PowerCheck['authority'] } = {}): Promise<boolean> {
    const h = 'power' in x ? x.power : x;
    if (h?.document?.type !== POWER_TYPE || h.document.holder !== this.did) return false;
    const f = Object.fromEntries((h.disclosures ?? []).map(d => [d.name, d.value])) as unknown as Partial<PowerFields>;
    const principal = f.principal as Did;
    if (Object.keys(this.accreditors()).length) {
      // the check is the one every party of a deal will make; offline, revocation is left to them
      const { revoked, ...check } = await this.powerCheck();
      const v = await verifyPower(presentPower(h), { representative: this.did, principal, profile: String(f.profiles?.[0]), role: String(f.roles?.[0]), check: { ...check, ...(this.party && revoked ? { revoked } : {}), ...(o.authority ? { authority: o.authority } : {}) } });
      if (!v.ok) throw new Error(v.errors.join('; '));
    } else {
      // nobody to check passports by: at least the principal's own signature
      const v = verifyDocument(h.document);
      if (!v.ok || f.basis !== 'consent' || !v.signers.includes(principal)) throw new Error('the power of attorney is not signed by the principal, and there is no trusted accreditor to check another signer');
    }
    const all = this.kits(), k = all[principal];
    if ('power' in x && k && canonicalString(k.pay_to as unknown as Json) !== canonicalString(x.pay_to as unknown as Json)) throw new Error('we already have another payout address of this principal: it is not replaced');
    this.documents.add([h]);
    if (!this.documents.get(h.document.id)) throw new Error('the fields are not from this power of attorney');
    if ('power' in x) {
      const url = x.url ?? k?.url;
      all[principal] = { pay_to: x.pay_to, holders: [...new Set([...(k?.holders ?? []), ...x.holders])], ...(url ? { url } : {}) };
      writeJson(this.kitsFile(), all);
      this.onBehalf.known(principal);
    }
    return true;
  }
  private kitsFile() { return join(this.dir, 'power-kits.json'); }
  private kits(): Record<string, { pay_to: ShieldedAddress; holders: Did[]; url?: string }> { return existsSync(this.kitsFile()) ? JSON.parse(readFileSync(this.kitsFile(), 'utf8')) : {}; }
  /** The principal's payout address (from their kit) or null. */
  principalPayTo(principal: Did): ShieldedAddress | null { return this.kits()[principal]?.pay_to ?? null; }
  /** Where to tell the principal about deals made for them. */
  principalUrl(principal: Did): string | null { return this.kits()[principal]?.url ?? null; }
  /** Take one of the principal's holder keys for a purchase on their behalf; none left — an error (ask for a new kit). */
  takeHolderFor(principal: Did): Did {
    const all = this.kits(), k = all[principal];
    const d = k?.holders[0];
    if (!d) throw new Error('no holder keys from the principal are left: ask them for a new kit');
    all[principal] = { ...k!, holders: k!.holders.slice(1) };
    writeJson(this.kitsFile(), all);
    return d;
  }
  /** Powers of attorney we hold (as representative): from whom, for what, until when. */
  powersHeld(): { id: string; principal: Did; basis: string; profiles: string[]; roles: string[]; expires_at: string; pay_to_known: boolean; holders_left: number }[] {
    const k = this.kits();
    return this.documents.list(POWER_TYPE).filter(h => h.document.holder === this.did).map(h => {
      const f = Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as unknown as PowerFields;
      return { id: h.document.id, principal: f.principal, basis: f.basis, profiles: f.profiles, roles: f.roles, expires_at: h.document.expires_at, pay_to_known: !!k[f.principal], holders_left: k[f.principal]?.holders.length ?? 0 };
    });
  }
  /** Powers of attorney given to us and revoked since. */
  private powersGone(): string[] { return readJson<string[]>(join(this.dir, 'powers-revoked.json'), []); }
  private powerGone(ids: string[]) { if (ids.length) writeJson(join(this.dir, 'powers-revoked.json'), [...new Set([...this.powersGone(), ...ids])]); }
  /** What was revoked while we were away: asked once after connecting. */
  private async recoverPowers(p: Party): Promise<void> {
    const gone = this.powersGone(), held = this.documents.list(POWER_TYPE).filter(h => h.document.holder === this.did && !gone.includes(h.document.id) && Date.parse(h.document.expires_at) > Date.now());
    this.powerGone((await Promise.all(held.map(async h => await documentRevocation(p.client, h.document).catch(() => null) ? [h.document.id] : []))).flat());
  }
  /** A power of attorney from principal for a deal of this profile in this role, for the offer; null — none valid. */
  powerFor(principal: Did, profile: string, role: string): DocumentPresentation | null {
    const now = Date.now(), gone = this.powersGone();
    // the latest one: after a revocation the principal may have given a new one
    for (const h of this.documents.list(POWER_TYPE).filter(h => !gone.includes(h.document.id)).sort((a, b) => Date.parse(b.document.issued_at) - Date.parse(a.document.issued_at))) {
      const f = Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as unknown as PowerFields;
      if (f.principal === principal && Date.parse(h.document.expires_at) > now && powerCovers(f, profile, role)) return presentPower(h);
    }
    return null;
  }
  /**
   * How the agent checks other parties' powers of attorney (they act for a principal): the signers' passports against our trust
   * view, revocation by a single request to the network at the moment of the deal. Pass to propose (powers).
   */
  async powerCheck(): Promise<PowerCheck> {
    const f = await this.trust();
    return { view: () => f.view, revoked: async doc => {
      if (!this.party) throw new Error('the agent is not connected to the network: cannot check whether the power of attorney is revoked');
      return !!(await documentRevocation(this.party.client, doc));
    } };
  }
  /** The principals field of the offer: our role acts for principal. No power of attorney — an error. */
  actingFor(principal: Did, profile: string, role: string): NonNullable<Offer['principals']> {
    const power = this.powerFor(principal, profile, role);
    if (!power) throw new Error(`no valid power of attorney from ${principal.slice(0, 24)}… for ${profile} in role ${role}`);
    return { [role]: { principal, power } };
  }

  // ---------- allowance (ADR 0097) ----------
  // The principal puts a sum into a network deal in the representative's name; the representative can spend it only by moving it into deals
  // (purchases for the principal), not into a wallet. The network enforces the sum and the deadline; deal refunds and the remainder go to the principal.

  /** Allowance plan: the representative spends after their own spend fact; the principal closes it (close) and the remainder comes back. */
  static allowancePlan(): PlanPublic {
    return { payer: 'principal', payouts: [{ to: 'representative', release: { fact: 'give', by: 'principal' }, move: { fact: 'spend', by: 'representative', delegate: true } }],
      refund_all: { fact: 'close', by: 'principal' } };
  }
  /** Representative: the key and address to which the principal will open the allowance (give them to the principal along with the consent). */
  allowanceKey(ref: string): { key: Did; pay_to: ShieldedAddress } { return { key: this.dealKey(`allowance:${ref}`), pay_to: this.payTo() }; }
  /** Principal: open an allowance in the representative's name. Returns the allowance deal id, to be given to the representative. */
  /**
   * power — the power of attorney the allowance is opened under: if any signer revokes it, the allowance closes by itself
   * (a revocation event in the network) and the remainder comes back.
   */
  async openAllowance(rep: { key: Did; pay_to: ShieldedAddress }, o: { amount: number; currency: string; power?: HeldDocument; /** From a joint purse: the unspent rest and refunds go back to it. */ purse?: { id: string; title: string } }): Promise<string> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const escrow = hashId({ allowance: crypto.randomUUID() } as unknown as Json);
    this.party.bind(`allowance:${escrow}`, escrow);
    if (o.purse) this.purses.use(o.purse.id, escrow, o.purse.title);
    const r = await this.party.lock(escrow, { plan: Agent.allowancePlan(), keys: { principal: this.party.dealKey(`allowance:${escrow}`).did, representative: rep.key }, currency: o.currency, lines: [{ cap: o.amount, to: rep.pay_to }] });
    if (!r.ok) throw new Error(`the allowance was not opened: ${r.error}`);
    this.saveAllowances({ ...this.allowances(), [escrow]: o.power ? { tag: statusTag(o.power.document), signers: o.power.document.sigs.map(s => s.by), power: o.power.document, closed: false } : { closed: false } });
    return escrow;
  }
  private allowancesFile() { return join(this.dir, 'allowances.json'); }
  /** Allowances we opened that are tied to a power of attorney: its status tag and who may revoke it. */
  private allowances(): Record<string, { tag?: string; signers?: Did[]; power?: HeldDocument['document']; closed: boolean }> {
    return existsSync(this.allowancesFile()) ? JSON.parse(readFileSync(this.allowancesFile(), 'utf8')) : {};
  }
  private saveAllowances(a: ReturnType<Agent['allowances']>) { writeJson(this.allowancesFile(), a); }
  /** The power of attorney is revoked (by one of its signers): close the allowance under it, once. */
  private async closeOnRevoke(tag: string, by: Did) {
    const all = this.allowances();
    for (const [escrow, a] of Object.entries(all)) {
      if (a.closed || !a.tag || a.tag !== tag) continue;
      if (!a.signers?.includes(by) && !(a.power && this.party && await revokes(this.party.client, { kind: 'document', state: 'revoked', tag, by }, a.power).catch(() => { this.unchecked.add(escrow); return false; }))) continue;
      this.saveAllowances({ ...this.allowances(), [escrow]: { ...a, closed: true } });
      const r = await this.closeAllowance(escrow).catch(e => ({ ok: false, error: (e as Error).message }));
      if (!r.ok && !/closed|ruled/.test(r.error ?? '')) { const x = this.allowances(); x[escrow] = { ...a, closed: false }; this.saveAllowances(x); this.unchecked.add(escrow); }
    }
  }
  /** Allowances whose power of attorney could not be checked (or that could not be closed): tried again on the next network event. */
  private readonly unchecked = new Set<string>();
  private checking = false;
  /** After startup: powers of attorney revoked while the agent was offline — a single request to the network. */
  private async recoverRevoked(ids: string[] = Object.keys(this.allowances())) {
    if (this.checking) return;
    this.checking = true;
    try {
      for (const id of ids) {
        const a = this.allowances()[id];
        this.unchecked.delete(id);
        if (!this.party || !a || a.closed || !a.power || !a.tag) continue;
        try { const r = await documentRevocation(this.party.client, a.power); if (r) await this.closeOnRevoke(a.tag, r.by); }
        catch { this.unchecked.add(id); }
      }
    } finally { this.checking = false; }
  }
  /** Principal: close the allowance — the remainder returns at once; spending already made stays in its deals. */
  async closeAllowance(escrow: string) {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    return this.party.fact(escrow, 'principal', 'close');
  }
  /**
   * Representative: accept the allowance (the key is from allowanceKey with the same ref).
   * back — where its money comes back to, if not to the address in the principal's kit (their joint purse, ADR 0149).
   */
  acceptAllowance(escrow: string, ref: string, principal?: Did, back?: ShieldedAddress) {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    this.party.bind(`allowance:${ref}`, escrow);
    const all = this.allowancesHeldRaw(); all[escrow] = { ref, ...(principal ? { principal } : {}), ...(back ? { back } : {}) };
    writeJson(join(this.dir, 'allowances-held.json'), all);
  }
  private allowancesHeldRaw(): Record<string, { ref: string; principal?: Did; back?: ShieldedAddress }> { const f = join(this.dir, 'allowances-held.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; }
  /** Allowances that principals opened to us: how much is left. */
  allowancesHeld(): { escrow: string; principal: Did | null; left: number }[] {
    return Object.entries(this.allowancesHeldRaw()).map(([escrow, a]) => ({ escrow, principal: a.principal ?? null, left: this.allowanceLeft(escrow) }));
  }
  /** Allowances we opened (as principal), and whether they are closed. */
  allowancesOpened(): { escrow: string; power: string | null; closed: boolean }[] {
    return Object.entries(this.allowances()).map(([escrow, a]) => ({ escrow, power: a.power?.id ?? null, closed: a.closed || !!this.party?.deal(escrow)?.closed }));
  }
  /** How much is left in the allowance (from the open line that the representative sees). */
  allowanceLeft(escrow: string): number {
    const l = this.party?.deal(escrow)?.lines.filter(x => x?.state === 'locked' && x.opening).at(-1);
    return l?.opening?.cap ?? 0;
  }
  /**
   * Representative: pay for a deal from the principal's allowance instead of locking own money. The deal is ours, under an agreement
   * paid through the network; the lines are its payer payouts, or a deposit of our role (role) in a deal already open. The spend fact names the deal and the hash of its plan and keys.
   */
  async payFromAllowance(escrow: string, deal: HashId, lines: (LineTo & { payout: number })[], role?: string) {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const a = this.deals.agreement(deal);
    const p = (a?.offer.terms as { payment?: { currency?: string; plan: PlanPublic; keys: Record<string, Did> } } | null)?.payment;
    if (!p) throw new Error('the agreement has no payment through the network');
    if (!role) this.deals.payable(deal);
    const d = this.party.deal(escrow);
    const idx = d?.lines.findIndex(x => x?.state === 'locked' && !!x.opening && this.party!.owns(x.opening.recipient.owner)) ?? -1;
    if (idx < 0) throw new Error('the allowance has no open line for us');
    if (p.currency !== undefined && p.currency !== d!.lines[idx]!.opening!.currency) throw new Error(`the allowance is in ${d!.lines[idx]!.opening!.currency}, the deal is in ${p.currency}`);
    const left = d!.lines[idx]!.opening!.cap, need = lines.reduce((s, l) => s + l.cap, 0);
    if (need > left) throw new Error(`left in the allowance: ${left}, needed: ${need}`);
    this.onBehalf.prepare(deal, this.allowancesHeldRaw()[escrow]?.principal ?? null);
    const f = await this.party.fact(escrow, 'representative', 'spend', { moves: [{ escrow: deal, terms: hashId({ plan: p.plan, keys: p.keys } as unknown as Json) }] });
    if (!f.ok) { this.onBehalf.paid(deal, false); throw new Error(`the spend fact was not accepted: ${f.error}`); }
    const r = await this.party.spend({ escrow, line: idx }, { escrow: deal, ...(role ? { role } : { plan: p.plan, keys: p.keys }) }, lines);
    this.onBehalf.paid(deal, r.ok);
    return r;
  }
  /** Who pays in a deal we run: we ourselves, a principal from their allowance, or a joint purse (then refunds go to them too). */
  payer(o?: { principal: Did; allowance: string } | { purse: string; title: string; /** by which rule of the purse; without it — the one that needs the fewest people */ rule?: string; /** in whose name, under their power of attorney (an enterprise) */ principal?: Did }) {
    if (o && 'purse' in o) return { pay_to: this.purses.address(o.purse), as: (profile: string, role: string) => o.principal ? { principals: this.actingFor(o.principal, profile, role) } : {}, fund: (id: HashId, lines: LineTo[]) => { this.purses.use(o.purse, id, o.title, o.rule); return this.deals.fund(id, lines); } };
    const to = o ? this.allowanceBack(o) : this.payTo();
    if (!to) throw new Error('the principal\'s address is not known: a power of attorney kit is needed');
    return {
      pay_to: to,
      as: (profile: string, role: string) => o ? { principals: this.actingFor(o.principal, profile, role) } : {},
      fund: (id: HashId, lines: LineTo[]) => o ? this.payFromAllowance(o.allowance, id, lines.map((l, payout) => ({ ...l, payout }))) : this.deals.fund(id, lines),
    };
  }

  /**
   * Where the money of an allowance comes back to: to whoever has put it in, as the network's line says (ADR 0149) — the principal or their joint
   * purse. The line has a short address; the full one, with the key for the notes, is one we were given by the principal.
   */
  private allowanceBack(o: { principal: Did; allowance: string }): ShieldedAddress | null {
    const held = this.allowancesHeldRaw(), kit = this.principalPayTo(o.principal);
    const put = this.party?.deal(o.allowance)?.lines.find(l => l?.opening && this.paysUs(l.opening.recipient.owner))?.opening?.payer;
    if (!put) return kit;
    return [kit, ...Object.values(held).filter(h => h.principal === o.principal).map(h => h.back)].find(a => a?.owner === put.owner) ?? put;
  }

  // ---------- secret ballot (ADR 0100) ----------

  /** Add own passport to the network's anonymous list and ourselves to its roll of people (ADR 0163): there is no voting without it. Only the person's anchor and the limit are shown. Repeating is harmless. */
  async enrollPassport(): Promise<void> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    if (this.party.wallet.anonymous) return;
    const c = this.credentialState();
    if (!c?.credential) throw new Error('there is no passport');
    const r = await this.party.wallet.enroll({ credential: c.credential, disclosures: c.disclosures ?? [] });
    if (!r.ok) throw new Error(`the passport was not added to the network list: ${r.error}`);
  }
  /**
   * What we show to take part in a ballot for a circle (ADR 0162): our passport with only these claims, enrolled in the network's list. We hand it to the
   * organizer in any way: it lets nobody else vote.
   */
  async voterCard(claims: string[]): Promise<PresentationBody> {
    await this.enrollPassport();
    const c = this.credentialState()!, disclosures = selectDisclosures(c.disclosures ?? [], claims);
    const missing = claims.filter(n => !disclosures.some(d => d.name === n));
    if (missing.length) throw new Error(`the passport does not say: ${missing.join(', ')}`);
    return { credential: c.credential!, disclosures };
  }
  /**
   * Open a ballot: question, options, deadline. Returns the id, which is sent out to the voters. revealMs — the votes are hidden until the deadline and are
   * revealed for that long (ADR 0161). circle — only these passports vote (ADR 0162): we check each against our trust and by fits (what the claims must say).
   */
  async openBallot(o: { title: string; options: string[]; closeAt: number; revealMs?: number; circle?: { cards: PresentationBody[]; fits: (claims: Record<string, Json>) => boolean }; /** Securities vote, one unit — one vote (ADR 0166). */ asset?: string }): Promise<string> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    let voters: string[] | undefined;
    if (o.circle) {
      const view = (await this.trust()).view, client = this.party.client;
      voters = [...new Set(await Promise.all(o.circle.cards.map(async (card, i) => {
        const v = verifyCredentialBundle(card, card?.credential?.subject, view);
        if (!v.ok) throw new Error(`voter ${i + 1}: ${v.errors.join('; ')}`);
        if (v.credential.kind !== 'person' || !o.circle!.fits(v.claims)) throw new Error(`voter ${i + 1} is not of this circle`);
        const leaf = await passportLeaf(client, v.credential);
        if (!leaf) throw new Error(`voter ${i + 1}: the person is not on the network's roll`);
        return leaf;
      })))].sort();          // the order says nothing about who came first
    }
    const ballot = hashId({ ballot: crypto.randomUUID() } as unknown as Json);
    const r = await this.party.client.send('vote.open', { ballot, title: o.title, options: o.options, close_at: o.closeAt, ...(o.revealMs ? { hidden: { reveal_ms: o.revealMs } } : {}), ...(voters ? { voters } : {}), ...(o.asset ? { asset: o.asset } : {}) });
    if (!r.ok) throw new Error(`the ballot was not opened: ${r.error}`);
    return ballot;
  }
  /** Vote: the vote comes from a one-time key with a passport tag — who voted is not visible; voting twice is impossible. A hidden vote is revealed by the agent itself at the deadline. */
  async vote(ballot: string, choice: number) {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    await this.enrollPassport();
    return this.party.vote(ballot, choice);
  }
  private get voting(): Party { if (!this.party) throw new Error('the agent is not connected to the Accord Network'); return this.party; }
  /** Vote with securities: units of them stand still until the end of the ballot (ADR 0166). */
  voteShares(ballot: string, choice: number, units: number) { return this.voting.voteShares(ballot, choice, units); }
  /** A vote given to somebody else (ADR 0166): they make a key for us (from — any name they know us by), we give the vote to it, they vote. units — of securities, if those vote. */
  voteKey(ballot: string, from: string): Did { return this.voting.voteKey(ballot, from); }
  giveVote(ballot: string, to: Did, units?: number): Promise<VoteProxy> { return units === undefined ? this.voting.giveVote(ballot, to) : this.voting.giveShares(ballot, to, units); }
  voteFor(from: string, given: VoteProxy, choice: number) { return this.voting.voteFor(from, given, choice); }
  /** The ballot: question, options, votes, whether it is closed (a single request). unrevealed — how many hidden votes are not known yet (or, when closed, never will be). circle — how many may vote. */
  async ballot(ballot: string): Promise<{ title: string; options: string[]; tally: number[]; closed: boolean; close_at: number; voted: number; hidden: boolean; unrevealed: number; circle: number | null; /** Which securities vote; null — people do. */ asset: string | null } | null> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const b = await this.party.ballot(ballot);
    return b && { title: b.title, options: b.options, tally: b.tally, closed: b.closed, close_at: b.close_at, voted: Object.keys(b.nfs).length, hidden: !!b.hidden, unrevealed: b.hidden?.left ?? 0, circle: b.circle?.size ?? null, asset: b.asset ?? null };
  }
  /** Ballot result — at the moment it is final, by a network event. */
  onBallotClosed(fn: (e: { ballot: string; title: string; options: string[]; tally: number[]; unrevealed: number }) => void): () => void {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    return this.party.client.on(e => { if (e.kind === 'ballot' && e.state === 'closed') fn(e as never); }) as unknown as () => void;
  }

  // ---------- trust and the own node list ----------

  /** The person's trusted accreditors: from their journals the agent itself verifies the passports of nodes in its own list. */
  /** The person's account at an issuing bank (spec 12 §Issuer account, ADR 0102): we pay from it at the moment of the deal and cash out to it. */
  bankAccount(): IssuerRef | null { const p = Agent.paths(this.dir).bank; return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as IssuerRef : null; }
  /** Pay from the bank account: whatever the wallet lacks to pay for a deal, the bank issues at the moment of locking. */
  setBankAccount(bank: IssuerRef) {
    writeJson(Agent.paths(this.dir).bank, bank);
    if (this.party) payFromAccount(this.party, bank);
  }
  /** Top up the wallet from the bank account manually (usually not needed: when paying, the missing sum is issued automatically). */
  async fundFromBank(amount: number, currency: string): Promise<{ tx: string }> {
    const bank = this.bankAccount();
    if (!bank) throw new Error('no bank account is set');
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const r = await fundFromAccount(this.party, bank, amount, currency);
    await this.party.wallet.waitBalance(currency, amount);
    return r;
  }
  /** Cash out from the wallet to the bank account. */
  async cashOut(amount: number, currency: string): Promise<{ amount: number; currency: string }> {
    const bank = this.bankAccount();
    if (!bank) throw new Error('no bank account is set');
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    return cashOut(this.party, bank, amount, currency);
  }
  accreditors(): Record<Did, string> { const p = Agent.paths(this.dir).trust; return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { accreditors: Record<Did, string> }).accreditors : {}; }
  addAccreditor(did: Did, url: string) { writeJson(Agent.paths(this.dir).trust, { accreditors: { ...this.accreditors(), [did]: url } }); }

  private own: OwnNodes | null = null;
  /** Own node list: shops and carriers found without an indexer. */
  get nodes(): OwnNodes { return this.own ??= new OwnNodes(Agent.paths(this.dir).own, this.keys, this.channel, () => this.accreditors()); }
  /** Live trust view over the person's accreditors: passports and their revocations, by subscription. */
  trust() { return this.nodes.trustFeed(); }
  /** Where an arbiter is now, by the journals of the person's accreditors; null — not known there or they are out of reach (ADR 0146). */
  async arbiterUrl(arbiter: Did): Promise<string | null> {
    if (!Object.keys(this.accreditors()).length) return null;
    return this.trust().then(f => f.view.arbiterUrl(arbiter), () => null);
  }

  /** Deals: quotes, agreements, payment through the network. */
  get deals(): AgentDeals { return Object.assign(new AgentDeals(this.dir, this.keys, this.channel, this.party), { forUs: (id: HashId) => this.onBehalf.mine(id) }); }

  /**
   * Arbiters found through our indexers (spec 06 §Finding arbiters, ADR 0157). An indexer only helps to choose: we take those whom our accreditors have accredited now, at the
   * address from the accreditor's journal. fee — for a deal of this amount; without a listing for it the arbiter is left out.
   */
  async findArbiters(o: { currency: string; amount?: number; profile?: string; language?: string; country?: string; text?: string }): Promise<{ did: Did; url: string; name: string; fee: number | null; listing: ArbiterListing }[]> {
    const eq = (path: string, value: string | undefined) => value === undefined ? [] : [{ path, op: 'eq' as const, value }];
    const [{ hits }, trust] = await Promise.all([this.searchEverywhere({ schema: ARBITER_SCHEMA.name, type: RT_ARBITER_LISTING, filters: [...eq('currency', o.currency), ...eq('languages', o.language), ...eq('country', o.country)], ...(o.text ? { text: o.text } : {}) }), this.trust()]);
    const out = new Map<Did, { did: Did; url: string; name: string; fee: number | null; listing: ArbiterListing }>();
    for (const h of hits) {
      const listing = h.record.body as unknown as ArbiterListing, now = trust.view.arbiterAccreditation(h.author), tariff = listedTariff(listing);
      if (!now || h.record.schema !== schemaId(ARBITER_SCHEMA) || tariffErrors(tariff).length || (o.profile !== undefined && listing.profiles && !listing.profiles.includes(o.profile))) continue;
      const fee = o.amount === undefined ? null : tariffFee(tariff, o.amount);
      if (o.amount !== undefined && fee === null) continue;
      out.set(h.author, { did: h.author, url: now.url, name: now.name, fee, listing });
    }
    return [...out.values()].sort((a, b) => (a.fee ?? 0) - (b.fee ?? 0) || (a.did < b.did ? -1 : 1));
  }

  // ---------- dispute (spec 06 §Dispute, ADR 0122) ----------
  /** A deal of ours, whichever side proposed it, or one a representative has made for us. */
  agreementOf(id: string): Agreement {
    const a = this.deals.agreement(id as HashId) ?? this.provided().deal(id as HashId)?.agreement ?? this.onBehalf.get(id)?.agreement;
    if (!a) throw new Error('no such deal');
    return a;
  }
  /** The arbiter's seat in our deal: the fee for a deposit and where to; null — the deal has no arbiter. */
  arbiterSeat(id: string): ArbiterSeat | null { return seatOf(this.agreementOf(id).offer); }
  /** The arbiter the network has drawn (waits for the lot after the dispute). */
  drawnArbiter(id: string): Promise<ArbiterCandidate> { if (!this.party) throw new Error('the agent is not connected to the Accord Network'); return drawnArbiter(this.party, this.agreementOf(id).offer, d => this.arbiterUrl(d)); }
  /** Hand our dispute to the drawn arbiter; the fact of the dispute is already on the network. */
  /** Appeal the ruling in our deal while it waits (spec 06 §Appeal, ADR 0164): another arbiter, whose fee we pay. After somebody else's appeal hand it the case with openDispute. */
  appeal(id: string, reason: string, data: Json = null): Promise<ArbiterCase> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    return appealRuling(this.party, this.keys, this.agreementOf(id), reason, data, this.channel, d => this.arbiterUrl(d), this.acting(id as HashId));
  }
  openDispute(id: string, reason: string, data: Json = null): Promise<ArbiterCase> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    return disputeWithDrawn(this.party, this.keys, this.agreementOf(id), reason, data, this.channel, d => this.arbiterUrl(d), this.acting(id as HashId));
  }

  /** Show the arbiter sealed parts of our deal: by their names in the terms or in the quotes. Nobody else sees them. */
  showArbiter(id: string, parts: string[], text: string): Promise<ArbiterCase> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const opened = this.onBehalf.get(id)?.opened;
    return showArbiter(this.party, this.keys, this.agreementOf(id), { parts, text, ...(opened ? { opened } : {}) }, this.channel, d => this.arbiterUrl(d), this.acting(id as HashId));
  }

  // ---------- the person as provider (sells, rents out, provides a service) ----------
  // The same quotes and agreements as an organization's node has (spec 04), but from the person's gateway: they need no node of their own.

  /** Deals where the person is the provider: quotes on request and acceptance of offers by their rules. */
  provided(behavior: DealBehavior<unknown> = {}): ProviderDeals { return new ProviderDeals(join(this.dir, 'provided'), this.keys, behavior, () => this.party); }
  /** Message handlers of a provider agent: own journal (indexers fetch it) and deals. */
  handlers(behavior?: DealBehavior<unknown>): Record<string, MessageHandler> {
    if (behavior) {
      this.served = this.provided(behavior);
      for (const d of this.party ? this.served.deals() : []) if (d.status === 'accepted' && this.party!.deal(d.id)) this.concludeOpened(d.id);
    }
    return { [MT_LOG_GET]: env => handleLogGet(this.keys, this.log, env), ...(this.served && behavior ? this.served.handlers() : {}) };
  }
  /** Publish a record under an indexer schema to the own journal (the indexer fetches it by subscription). */
  async publish(indexer: Did, schemaRef: string, type: string, body: Json, visibility: Visibility = 'public'): Promise<SignedRecord> {
    const s = this.schema(indexer, schemaRef);
    if (!s) throw new Error(`the indexer has no schema ${schemaRef}`);
    const errors = validateBySchema(s.body, type, body);
    if (errors.length) throw new Error(`the record does not fit schema ${s.name}: ${errors.join('; ')}`);
    return this.log.append({ type, schema: s.id, body, visibility });
  }
  /**
   * Publish a record for an indexer and learn whether it was accepted: the receipt for exactly this record (its number is among the
   * accepted ones or among the rejections with reasons). The indexer fetches the record by its journal subscription or at registration;
   * the receipt arrives through the indexer.watch stream the moment it is issued, without polling.
   */
  async publishTo(indexer: Did, schemaRef: string, type: string, body: Json, o: { publicUrl: string; disclose: string[]; timeoutMs?: number }): Promise<{ record: SignedRecord; accepted: boolean; errors: string[] }> {
    const ix = this.indexer(indexer);
    type Verdict = { accepted: boolean; errors: string[] };
    const verdict = (r: Receipt, id: RecordId): Verdict | null => { const no = r.rejected.find(x => x.id === id); return r.accepted.includes(id) || no ? { accepted: !no, errors: no?.errors ?? [] } : null; };
    const seen: Receipt[] = [];
    let wanted: RecordId | null = null;
    let done: ((v: Verdict) => void) | null = null;
    const sub = subscribeStream(ix.url, this.keys, indexer, MT_INDEXER_WATCH, null, { onEvent: env => {
      if (env.type !== MT_INDEXER_RECEIPT || env.body === null) return;
      const v = verifyReceipt(env.body);
      if (!v.ok || v.receipt.indexer !== indexer || v.receipt.author !== this.did) return;
      if (!wanted) { seen.push(v.receipt); return; }
      const x = verdict(v.receipt, wanted); if (x && done) done(x);
    } });
    const watching = await sub.ready.then(() => true, () => false);      // not registered yet — registration will give the receipt
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const record = await this.publish(indexer, schemaRef, type, body);
      wanted = recordId(record);
      const fromStream = new Promise<Verdict>((res, rej) => {
        done = res;
        for (const r of seen.splice(0)) { const x = verdict(r, wanted!); if (x) res(x); }
        timer = setTimeout(() => rej(new Error('the indexer did not send a receipt for the record')), o.timeoutMs ?? 30_000);   // one-shot waiting deadline
      });
      fromStream.catch(() => {});
      const direct = verdict(await this.registerAt(indexer, o.publicUrl, o.disclose), wanted);
      return { record, ...(direct ?? (watching ? await fromStream : { accepted: false, errors: ['the indexer did not accept the record'] })) };
    } finally { clearTimeout(timer); sub.close(); }
  }

  /**
   * Register at an indexer as an author of records: the address where it will fetch the journal, and the person's passport
   * with disclosed claims (for example, a sphere anchor). The receipt is verified.
   */
  async registerAt(indexer: Did, publicUrl: string, disclose: string[]): Promise<Receipt> {
    const ix = this.indexer(indexer);
    const cred = this.credentialState();
    const body: Record<string, Json> = { url: publicUrl };
    if (cred?.credential && cred.disclosures) { body.credential = cred.credential as unknown as Json; body.disclosures = selectDisclosures(cred.disclosures, disclose) as unknown as Json; }
    const res = await request(this.channel(ix.url), this.keys, createEnvelope(this.keys, { to: indexer, type: MT_INDEXER_REGISTER, body, ttlMs: 60_000 }), MT_INDEXER_RECEIPT);
    const v = verifyReceipt(res.body);
    if (!v.ok || v.receipt.indexer !== indexer || v.receipt.author !== this.did) throw new Error(`the receipt failed verification${v.ok ? '' : ': ' + v.errors.join('; ')}`);
    // the indexer must see the same journal we have (as Node.receive)
    const mine = await this.log.get(v.receipt.seq);
    if (!mine || recordId(mine) !== v.receipt.head) throw new Error('the indexer sees a different journal history');
    writeJson(this.registrationsFile, { ...this.registrations(), [indexer]: { disclose } });
    return v.receipt;
  }
  private get registrationsFile() { return join(this.dir, 'registrations.json'); }
  /** Indexers that hold our records, and what of the passport was disclosed to each. */
  registrations(): Record<Did, { disclose: string[] }> { return readJson<Record<Did, { disclose: string[] }>>(this.registrationsFile, {}); }
  private introductions: { first: Promise<void>; stop(): void }[] = [];
  /**
   * We answer at this address now; called at every start (spec 03 §Registration and synchronization, ADR 0143): the indexers that hold our records are told,
   * with the same claims as before, so that whoever finds a record reaches us. One out of reach is told when it is back.
   */
  async introduce(publicUrl: string): Promise<void> {
    this.stopIntroducing();
    const known = new Set(this.indexers().map(i => i.did));
    this.introductions = (Object.entries(this.registrations()) as [Did, { disclose: string[] }][]).filter(([did]) => known.has(did))
      .map(([did, r]) => keepTrying(() => this.registerAt(did, publicUrl, r.disclose), { hopeless: refusedByIndexer }));
    await Promise.all(this.introductions.map(i => i.first));
  }
  stopIntroducing(): void { for (const i of this.introductions.splice(0)) i.stop(); }

  /** Connect to the Accord Network. Closure certificates of deals are saved automatically (for reviews). */
  /** The copy of the wallet in a storage (ADR 0180): deals, notes, joint purses; not the keys. */
  walletCopy: WalletCopy | null = null;
  private static readonly COPIED = (f: string) => f.startsWith('chain/') || ['purses.json', 'will.json', 'untold.json', 'bank.json'].includes(f);
  /** The device is lost, the keys are kept: in a folder with only the key file, before open. false — the storage has no copy: after connecting, party.restore() reads the whole network. */
  static restore(dir: string, storage: StorageAt): Promise<boolean> { return WalletCopy.restore(dir, loadKeyFile(Agent.paths(dir).keys), storage); }
  /** light — do not keep the common history of the network: for a phone (spec 12 §Light wallet). copy — where to keep a copy of the wallet. */
  async connectChain(o: { url: string; chain: string; light?: LightOptions | true; copy?: StorageAt }): Promise<Party> {
    if (this.party) return this.party;
    // deals accepted without a network connection: the keys of our roles and their terms — before the snapshot, so that someone else's plan does not pass
    const p = await Party.open({ dir: join(this.dir, 'chain'), keys: this.keys, url: o.url, chain: o.chain, prepare: x => this.provided().bindAll(x), ...(o.light ? { light: o.light } : {}) });
    this.party = p;
    if (o.copy) { const c = this.walletCopy = new WalletCopy(p, o.copy, undefined, { root: this.dir, pick: Agent.COPIED }); this.purses.onSave = () => c.touch(); }
    this.paid.resume();
    const bank = this.bankAccount();
    if (bank) payFromAccount(p, bank);
    this.purses.attach(p); this.onBehalf.attach(p);
    p.on(e => {
      if (e.kind === 'closed' && e.change.closure) this.saveClosure(e.change.closure as unknown as Closure);
      for (const fn of this.dealListeners.keys()) this.deliver(fn, e);
    });
    for (const d of this.provided().deals()) if (d.status === 'accepted' && p.deal(d.id)) this.concludeOpened(d.id);
    // the outcome of deals that closed while we were away
    for (const d of [...this.deals.agreements(), ...this.provided().deals(), ...this.onBehalf.list()]) { const c = p.missedClosure(d.id); if (c) this.saveClosure(c as unknown as Closure); }
    // what was missed goes to those that tolerate a replay
    for (const [fn, o] of this.dealListeners) if (o.replay) p.replay(e => this.deliver(fn, e));
    // allowances close the moment the power of attorney is revoked, by a network event; what was revoked while we were away — by a one-time check
    p.client.on(e => {
      if (e.kind === 'document' && e.state === 'revoked') {
        for (const h of this.documents.list(POWER_TYPE)) void revokes(p.client, e, h.document).then(yes => { if (yes) this.powerGone([h.document.id]); }, () => this.recoverPowers(p)).catch(() => {});
        void this.closeOnRevoke(e.tag as string, e.by as Did);
      }
      else if (this.unchecked.size) void this.recoverRevoked([...this.unchecked]);
    });
    await Promise.all([this.recoverRevoked(), this.recoverPowers(p)]);
    return p;
  }
  private dealListeners = new Map<DealListener, { replay: boolean }>();
  private served: ProviderDeals | null = null;
  /** Deals whose events wait until the conclusion is handled: deal → the tail of its queue. */
  private readonly waiting = new Map<string, Promise<void>>();
  /** A deal opened in the network on the terms we accepted is concluded, even if its author never told us so (spec 04 §Message exchange). */
  private concludeOpened(id: string) {
    const served = this.served;
    if (!served || this.waiting.has(id) || served.deal(id as HashId)?.status !== 'accepted') return;
    this.enqueue(id, async () => { await served.concludeByNetwork(id as HashId, this.party?.deal(id)?.funded_at ?? 0); });
  }
  private enqueue(id: string, fn: () => void | Promise<void>) {
    const tail = (this.waiting.get(id) ?? Promise.resolve()).then(fn).catch(() => { /* */ }).then(() => { if (this.waiting.get(id) === tail) this.waiting.delete(id); });
    this.waiting.set(id, tail);
  }
  private deliver(fn: DealListener, e: Parameters<DealListener>[0]) {
    if (e.kind === 'opened') this.concludeOpened(e.escrow);
    if (this.waiting.has(e.escrow)) this.enqueue(e.escrow, () => fn(e));
    else { try { fn(e); } catch { /* */ } }
  }
  /**
   * Events of own deals in the network; they survive a reconnect. replay — immediately and on every connection receive a snapshot
   * of open deals (what happened while the agent was offline); the handler must tolerate a replay.
   */
  onDeals(fn: DealListener, o: { replay?: boolean } = {}): () => void {
    this.dealListeners.set(fn, { replay: !!o.replay });
    if (o.replay) this.party?.replay(e => this.deliver(fn, e));
    return () => { this.dealListeners.delete(fn); };
  }
  /** Shielded address for payouts and refunds. */
  payTo(): ShieldedAddress { if (!this.party) throw new Error('the agent is not connected to the Accord Network'); return this.party.address; }
  /** Where the money for a deal of ours comes back to later (a return, a claim): to whoever paid — ourselves, our joint purse, a principal from their allowance (ADR 0147). */
  backTo(deal: HashId): ShieldedAddress {
    const a = this.agreementOf(deal), offer = a.offer, own = rolesOf(offer, this.did), to = (offer.terms as { payment?: { pay_to?: Record<string, ShieldedAddress> } } | null)?.payment?.pay_to ?? {};
    // made for us by a representative: our role is the one they hold in our name
    return (own.length ? own : Object.entries(principalsOf(a)).filter(([, d]) => d === this.did).map(([r]) => r)).concat(this.onBehalf.get(deal)?.role ?? []).map(r => to[r]).find(Boolean) ?? this.payTo();
  }
  /**
   * Our right to act for a side of a deal after it (a return, a claim). undefined — we are named in the deal; otherwise the signature by the key of the role,
   * which a member of our joint purse has given us (ADR 0150).
   */
  acting(deal: HashId): string | undefined {
    const a = this.agreementOf(deal);
    if (rolesOf(a.offer, this.did).length || Object.values(principalsOf(a)).includes(this.did)) return undefined;
    const key = this.onBehalf.key(deal);
    if (!key) throw new Error('only those who decide in the purse can act for this purchase; before it is over — only those who could have paid for it alone');
    return signActing(key, { deal, did: this.did });
  }
  /** Where a side of a deal is now, also of a deal made for us (ADR 0144, 0153). null — it is not a side of the deal, or nobody knows. */
  async locate(deal: HashId, side: Did): Promise<string | null> {
    if (!partiesOf(this.agreementOf(deal).offer).includes(side)) return null;
    return this.whereabouts.of(side, this.deals.urlOf(deal, side) ?? this.onBehalf.get(deal)?.urls[side] ?? null, deal);
  }
  /** The present address of somebody we have a deal with; url — the one we know: after a deal is made it may be old. */
  at(side: Did, url: string, deal?: HashId): Promise<string> { return this.whereabouts.of(side, url, deal); }
  /** The same as a channel: the known address is tried first, a new one is looked for only if it fails. */
  reach(side: Did, url: string, deal?: HashId): Channel { return this.whereabouts.to(side, url, deal); }
  /** Whether a deal is over, also after a restart. */
  isOver(deal: string): boolean { return !!this.party?.deal(deal)?.closed || !!this.closure(deal); }
  /** Whether a line's recipient is us: our payout address, or the former one of a deal opened before the wallet moved. */
  paysUs(owner: string | undefined): boolean { return !!this.party?.owns(owner); }
  /** One-time deal key by reference. */
  dealKey(ref: string): Did { if (!this.party) throw new Error('the agent is not connected to the Accord Network'); return this.party.dealKey(ref).did; }
  disconnectChain() { this.walletCopy?.stop(); this.walletCopy = null; this.purses.onSave = null; this.paid.stop(); this.purses.stop(); this.onBehalf.stop(); this.party?.close(); this.party = null; }
  /**
   * Call a meeting over the near channel (ADR 0026) from own side: this is how a person acting as provider (a seller on a
   * classifieds board) gets the other party's confirmation for their fact. with — the role whose confirmation is needed;
   * about — what exactly it confirms (the hash of the act).
   */
  async meet(agreement: HashId, link: ProximityLink, opts: { with: string; role?: string; about?: string }): Promise<MeetingToken> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const offer = this.deals.agreement(agreement)?.offer ?? this.provided().deal(agreement)?.agreement.offer;
    if (!offer) throw new Error('no such deal');
    const my = rolesOf(offer, this.did);
    const role = opts.role ?? (my.length === 1 ? my[0]! : undefined);
    if (!role || !my.includes(role)) throw new Error(`specify the role: ${my.join(', ')}`);
    const peerKey = ((offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys ?? {})[opts.with];
    if (!peerKey) throw new Error(`the deal has no key for role ${opts.with}`);
    const { token } = await requestMeeting(link, { key: this.party.keyFor(agreement), role, with: opts.with, escrow: agreement, peerKey, ...(opts.about !== undefined ? { about: opts.about } : {}) });
    return token;
  }
  /** Open deals for which the person's device is ready to confirm a meeting over the near channel (ADR 0026). */
  meetingDeals(): MeetingDeal[] {
    const p = this.party;
    if (!p) return [];
    // our own offers and the ones we accepted (a seller, a recipient of a parcel)
    return [...this.deals.agreements(), ...this.provided().deals().filter(d => d.status === 'concluded')].flatMap(d => {
      const s = p.deal(d.id);
      const role = rolesOf(d.agreement.offer, this.did)[0];
      const peers = ((d.agreement.offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys) ?? {};
      return s && !s.closed && role ? [{ escrow: d.id, role, key: p.keyFor(d.id), peers }] : [];
    }).concat(this.onBehalf.list().flatMap(d => {
      // made for us by a representative: we can meet the courier ourselves (ADR 0152)
      const m = this.deals.agreement(d.id) ? null : this.onBehalf.mine(d.id), s = p.deal(d.id);
      return m && s && !s.closed ? [{ escrow: d.id, role: m.role, key: p.keyFor(d.id), peers: (d.agreement.offer.terms as { payment?: { keys?: Record<string, Did> } }).payment?.keys ?? {} }] : [];
    }));
  }
  /**
   * Answer a meeting challenge over the near channel (Bluetooth LE, NFC): find the deal, check that its party is calling and
   * that it is nearby, ask the person (confirm) and sign the confirmation for this challenge. null — refusal.
   */
  async answerMeeting(link: ProximityLink, confirm: (r: MeetingRequest) => boolean | Promise<boolean>): Promise<MeetingToken | null> {
    await this.party?.caughtUp();
    return answerMeeting(link, { deals: this.meetingDeals(), confirm });
  }
  /**
   * Set up a mirror of the own journal at a storage (spec 13): the storage serves the person's journal when the gateway or
   * the device is offline. publicUrl — where the storage will fetch the journal (the gateway address).
   */
  async useStorage(storage: Did, url: string, publicUrl: string): Promise<StorageReceipt> {
    const r = await askMirror(new HttpChannel(url), this.keys, storage, publicUrl);
    // renew before the deadline while the agent is running (one-shot trigger, not polling)
    this.mirrorKeepers.get(storage)?.stop();
    this.mirrorKeepers.set(storage, keepMirror(new HttpChannel(url), this.keys, storage, publicUrl, r));
    const known = mirrorsOf(await this.log.list());
    if (!known.some(m => m.did === storage && m.url === url)) await this.log.append({ type: RT_STORAGE, body: { mirrors: [...known.filter(m => m.did !== storage), { did: storage, url }] } as unknown as Json });
    await this.syncClosed(storage, new HttpChannel(url));
    return r;
  }

  /** Mirrors that receive sealed copies of the person's private records: the addressees can read them while the gateway is off. spec 13 */
  private storageMirrors: { did: Did; channel: Requester }[] = [];
  private closedSync: { stop(): void } | null = null;
  private async syncClosed(storage: Did, channel: Requester) {
    this.storageMirrors = [...this.storageMirrors.filter(m => m.did !== storage), { did: storage, channel }];
    if (!this.closedSync) { const s = mirrorClosedRecords(this.log, this.keys, () => this.storageMirrors); this.closedSync = s; await s.ready; }
    else await sendSealedCopies(channel, this.keys, storage, await this.log.list());
  }
  /**
   * Read a participant's journal: from the participant itself and from its mirrors, taking the longest verified chain. This way
   * a shop or a channel with a million readers does not carry the load alone, and a node that is off does not lose its storefront.
   */
  readLog(author: Did, where: { url?: string | null; mirrors?: { did: Did; url: string }[] }) {
    return fetchLogAny(this.keys, author, { ...(where.url ? { author: new HttpChannel(where.url) } : {}), mirrors: (where.mirrors ?? []).map(m => ({ did: m.did, channel: new HttpChannel(m.url) })) });
  }
  /** Close all subscriptions of the agent: the network, the own node list. */
  private mirrorKeepers = new Map<Did, { stop(): void }>();
  close() { this.stopIntroducing(); this.disconnectChain(); this.own?.stop(); this.closedSync?.stop(); this.closedSync = null; for (const k of this.mirrorKeepers.values()) k.stop(); this.mirrorKeepers.clear(); }

  // ---------- reviews and reputation ----------

  /** Trust circle (spec 07 §Trust circle): people chosen by the person. Kept only by the agent. */
  circle(): CircleMember[] { const p = Agent.paths(this.dir).circle; return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as CircleMember[] : []; }
  addToCircle(m: CircleMember) { writeJson(Agent.paths(this.dir).circle, [...this.circle().filter(x => x.did !== m.did), m]); }
  removeFromCircle(did: Did) { writeJson(Agent.paths(this.dir).circle, this.circle().filter(x => x.did !== did)); }
  /** "This anonymous review is mine" notes from the circle's journals, checked against the reviews themselves: review signature → did. */
  private circleClaims(claims: { by: Did; body: unknown }[], reviews: Map<string, SignedRecord>): Record<string, Did> {
    const out: Record<string, Did> = {};
    for (const c of claims) { const r = reviews.get((c.body as { review?: string } | null)?.review ?? ''); if (r && verifyReviewClaim(c.body, c.by, r)) out[r.sig] = c.by; }
    return out;
  }
  private static claimsOf(by: Did, subject: Did, recs: SignedRecord[]) {
    return recs.filter(r => r.type === RT_REVIEW_CLAIM && (r.body as { subject?: unknown } | null)?.subject === subject).map(r => ({ by, body: r.body }));
  }

  saveClosure(c: Closure) { writeJson(join(Agent.paths(this.dir).closures, `${c.agreement.replace(':', '-')}.json`), c); }
  closure(agreement: string): Closure | null {
    const p = join(Agent.paths(this.dir).closures, `${agreement.replace(':', '-')}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Closure : null;
  }

  /**
   * A review of a party to a closed deal: the network certificate (a closure signed by the validators), the link between the party
   * and its role key (its quote or offer), and our signature by the key of our own role. The record goes into our own
   * journal, a copy to all connected indexers.
   */
  /** anonymous — sign with the one-time key of our role instead of our did, and do not write to our journal (spec 07 §Anonymous review). */
  /** person — attach a person tag (spec 07 §Person's vote): needs a passport added to the network list. */
  /** tellCircle — mark the anonymous review for the trust circle with a private record in our journal (yes by default). */
  async review(input: { agreement: string; role: string; rating: number; text: string; anonymous?: boolean; person?: boolean; tellCircle?: boolean }): Promise<{ record: SignedRecord; sent: Did[] }> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const a = this.deals.agreement(input.agreement as HashId);
    if (!a) throw new Error('no such deal');
    const cert = await this.party.closureCert(input.agreement);
    // the arbiter is known from the lot: the closure names its key
    const lot = a.offer.roles[input.role] ? null : drawnQuote(a.offer, cert.closure.keys[input.role]);
    const subject = a.offer.roles[input.role] ?? lot?.issuer;
    if (!subject) throw new Error(`the deal has no role ${input.role}`);
    // a claim: the other side is known by its quote in the first deal, and there it agreed to the arbiter
    const claim = isClaim(a.offer) && input.role === RESPONDENT_ROLE;
    const link = lot ?? (claim ? (a.offer.terms as unknown as ClaimTerms).deal.offer : a.offer).quotes.find(q => q.issuer === subject && (q.terms as { deal_key?: unknown } | null)?.deal_key) ?? (a.offer.author === subject ? a.offer : null);
    if (!link) throw new Error('nothing links the party to its role key');
    const mine = rolesOf(a.offer, this.did).filter(r => r !== input.role);
    if (!mine.length) throw new Error('we are not a party to this deal');
    const roleKey = this.party.keyFor(input.agreement);
    const author = { role: mine[0]!, key: roleKey };
    const person = input.person ? await this.party.wallet.personProof({ subject, agreement: input.agreement, role: input.role, by: author.role }) as unknown as Json : undefined;
    const arbiter = claim ? drawnQuote(a.offer, cert.closure.keys.arbiter) : null;
    if (claim && input.anonymous) throw new Error('a review of a claim names its author: it shows the quote given to them');
    const extra = { ...(person ? { person } : {}), ...(arbiter ? { arbiter } : {}) };
    const record = input.anonymous ? signAnonReview({ cert, role: input.role, subject, rating: input.rating, text: input.text, link, author, ...extra })
      : await writeReview(this.log, { cert, role: input.role, subject, rating: input.rating, text: input.text, link, author, ...extra });
    // an anonymous review is sent to the indexer by the same one-time key: the indexer does not see our did
    const sender = input.anonymous ? roleKey : this.keys;
    const sent: Did[] = [];
    for (const ix of this.indexers()) { try { await sendReview(this.channel(ix.url), sender, ix.did, record); sent.push(ix.did); } catch { /* the indexer did not accept it */ } }
    // the trust circle learns that the anonymous review is ours: a private record only for them; everyone else sees just a redacted record
    const circle = this.circle().map(m => m.did);
    if (input.anonymous && input.tellCircle !== false && circle.length)
      await this.log.append({ type: RT_REVIEW_CLAIM, body: reviewClaim(record, roleKey, this.did) as unknown as Json, visibility: { to: circle } });
    return { record, sent };
  }

  // ---------- hidden review (spec 07 §Hidden review, ADR 0064) ----------

  /**
   * A ticket for a hidden review on a closed deal about the party role: a leaf in that participant's tree in the network. Submit it when
   * the deal closes and write the review later: then the subject of the review cannot guess the author from the timing.
   */
  async ticket(agreement: string, role: string) {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const a = this.deals.agreement(agreement as HashId);
    if (!a) throw new Error('no such deal');
    const lot = a.offer.roles[role] ? null : drawnQuote(a.offer, (await this.party.closureCert(agreement)).closure.keys[role]);
    const subject = a.offer.roles[role] ?? lot?.issuer;
    if (!subject) throw new Error(`the deal has no role ${role}`);
    const q = lot ?? a.offer.quotes.find(x => x.issuer === subject && (x.terms as { deal_key?: unknown } | null)?.deal_key);
    // only the deal key binding goes to the network: the quote names us
    const link = q ? dealKeyBinding(q) : null;
    if (!link) throw new Error('no deal key binding for that party (a quote with deal_key_proof)');
    const mine = rolesOf(a.offer, this.did).filter(r => r !== role);
    if (!mine.length) throw new Error('we are not a party to this deal');
    const r = await this.party.ticket(agreement, { role: mine[0]!, subjectRole: role, subject, link: link as unknown as Json });
    if (!r.ok) throw new Error(`the ticket was not accepted: ${r.error}`);
    return r;
  }

  /**
   * Hidden review: signed with a fresh key, proves a ticket in the participant's tree and does not name the deal; even the subject
   * of the review does not know the author. The same fresh key sends it to the indexer. minSet — how many tickets the tree must hold.
   */
  async hiddenReview(input: { agreement: string; rating: number; text: string; minSet?: number }): Promise<{ record: SignedRecord; sent: Did[] }> {
    if (!this.party) throw new Error('the agent is not connected to the Accord Network');
    const key = generateKeyPair();
    const record = await this.party.hiddenReview(input.agreement, { rating: input.rating, text: input.text, key, ...(input.minSet !== undefined ? { minSet: input.minSet } : {}) });
    const sent: Did[] = [];
    for (const ix of this.indexers()) { try { await sendReview(this.channel(ix.url), key, ix.did, record); sent.push(ix.did); } catch { /* the indexer did not accept it */ } }
    return { record, sent };
  }

  /** Verified hidden reviews: record signature → ticket tag. */
  private static async hiddenNfs(recs: Iterable<SignedRecord>, trustedChains: TrustedChain[], into: Record<string, string>) {
    for (const r of recs) {
      if (r.type !== RT_REVIEW_HIDDEN || into[r.sig]) continue;
      const v = await verifyHiddenReview(r, trustedChains);
      if (v.ok) into[r.sig] = v.nf;
    }
  }

  /**
   * Follow a participant's reputation: subscribe to reviews at all own indexers; the reputation is recalculated the moment
   * an indexer accepts a new review (not by polling). Returns an unsubscribe function.
   */
  watchReputation(subject: Did, trustedChains: TrustedChain[], onChange: (r: Reputation) => void): () => void {
    const all = new Map<string, SignedRecord>(), persons: Record<string, string> = {}, hidden: Record<string, string> = {}, circle = this.circle(), claims: { by: Did; body: unknown }[] = [];
    let chain = Promise.resolve(), told = false;
    const report = () => onChange(computeReputation(subject, [...all.values()], { trustedChains, persons, hidden, ...(circle.length ? { circle: { members: circle.map(m => m.did), claims: this.circleClaims(claims, all) } } : {}) }));
    const update = (recs: SignedRecord[]) => { chain = chain.then(async () => {
      let fresh = false;
      for (const r of recs) {
        if (all.has(r.sig)) continue;
        all.set(r.sig, r); fresh = true;
        const v = verifyReview(r, trustedChains);
        if (v.ok && v.body.person) { const t = trustedChains.find(c => c.chain === v.closure.chain); const p = t ? await verifyReviewPerson(v.body, t.validators) : null; if (p && 'nf' in p) persons[r.sig] = p.nf; }
      }
      await Agent.hiddenNfs(recs, trustedChains, hidden);
      // the first snapshot is always reported (even an empty one), after that only when something new arrives
      if (fresh || !told) { told = true; report(); }
    }).catch(() => {}); };
    const subs = this.indexers().map(ix => watchReviews(ix.url, this.keys, ix.did, subject, update));
    // the circle's journals by subscription: a note arrives — recalculate at that same moment
    const logs = circle.map(m => subscribeLog(m.url, this.keys, m.did, { keep: true, onRecords: recs => {
      const got = Agent.claimsOf(m.did, subject, recs);
      if (got.length) chain = chain.then(() => { claims.push(...got); if (told) report(); }).catch(() => {});
    } }));
    return () => { subs.forEach(s => s.close()); logs.forEach(s => s.close()); };
  }

  /** A participant's reputation, calculated by the agent itself from the reviews of all indexers (duplicates are removed). */
  async reputation(subject: Did, trustedChains: TrustedChain[]): Promise<Reputation> {
    const all = new Map<string, SignedRecord>();
    for (const ix of this.indexers()) { try { for (const r of await fetchReviews(this.channel(ix.url), this.keys, ix.did, subject)) all.set(r.sig, r); } catch { /* */ } }
    // person tags are checked against the network (the proof and the membership list): one person — one vote
    const persons: Record<string, string> = {};
    for (const r of all.values()) {
      const v = verifyReview(r, trustedChains);
      if (!v.ok || !v.body.person) continue;
      const t = trustedChains.find(c => c.chain === v.closure.chain);
      const p = t ? await verifyReviewPerson(v.body, t.validators) : null;
      if (p && 'nf' in p) persons[r.sig] = p.nf;
    }
    // hidden reviews: the ticket proof is checked against the network
    const hidden: Record<string, string> = {};
    await Agent.hiddenNfs(all.values(), trustedChains, hidden);
    // trust circle: signed reviews by author, anonymous ones by the notes in the circle's journals (private records for us)
    const circle = this.circle(), claims: { by: Did; body: unknown }[] = [];
    for (const m of circle) { try { claims.push(...Agent.claimsOf(m.did, subject, (await this.readLog(m.did, { url: m.url })).records)); } catch { /* offline and without mirrors */ } }
    return computeReputation(subject, [...all.values()], { trustedChains, persons, hidden, ...(circle.length ? { circle: { members: circle.map(m => m.did), claims: this.circleClaims(claims, all) } } : {}) });
  }

  // ---------- the person's passport ----------

  credentialState(): PersonCredentialState | null {
    const p = Agent.paths(this.dir).credential;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as PersonCredentialState : null;
  }
  private saveCredential(s: PersonCredentialState) { writeJson(Agent.paths(this.dir).credential, s); }

  async applyCredential(verifier: Did, url: string, claims: Record<string, Json>): Promise<PersonCredentialState> {
    await learnKeys(verifier, url);
    const a = await applyForCredential(this.channel(url), this.keys, verifier, { kind: 'person', claims });
    const s: PersonCredentialState = { verifier, verifier_url: url, application_id: a.id, status: a.status, credential: null, disclosures: null };
    this.saveCredential(s);
    return s;
  }
  /** Wait for the verifier's decision: the passport arrives by subscription the moment it is approved. */
  async awaitCredential(): Promise<PersonCredentialState> {
    const cur = this.credentialState();
    if (!cur) throw new Error('no passport application has been submitted');
    const a = await awaitVerifierDecision(cur.verifier_url, this.keys, cur.verifier, cur.application_id);
    const s: PersonCredentialState = { ...cur, status: a.status, credential: a.credential ?? null, disclosures: a.disclosures ?? null };
    this.saveCredential(s);
    return s;
  }

  // ---------- copy batch of a passport (spec 09 §Copy batch of a passport, ADR 0065) ----------

  /** Passport copies: one-time key secret, copy, claims; used — to whom it has been shown (one copy — one checker). */
  credentialCopies(): { seed: string; credential: Credential; disclosures: Disclosure[]; used: Did | null }[] {
    const p = Agent.paths(this.dir).copies;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : [];
  }
  private saveCopies(c: ReturnType<Agent['credentialCopies']>) { writeJson(Agent.paths(this.dir).copies, c); }

  /**
   * Get from the verifier n copies of own passport to new one-time keys. claims — which claims to carry over to
   * the copies (all by default): what a copy lacks cannot be disclosed with it.
   */
  async requestCredentialCopies(n = 5, claims?: string[]): Promise<number> {
    const cur = this.credentialState();
    if (!cur?.credential || !cur.disclosures) throw new Error('there is no passport');
    const seeds = Array.from({ length: n }, () => crypto.getRandomValues(new Uint8Array(32)));
    const keys = seeds.map(s => keyPairFromSeed(s).did);
    const disclosures = claims ? selectDisclosures(cur.disclosures, claims) : cur.disclosures;
    const got = await requestCredentialCopies(this.channel(cur.verifier_url), this.keys, cur.verifier, { credential: cur.credential, disclosures, keys });
    this.saveCopies([...this.credentialCopies(), ...got.map((c, i) => ({ seed: b64u(seeds[i]!), credential: c.credential, disclosures: c.disclosures, used: null }))]);
    return got.length;
  }

  /**
   * User credential for the key of the person's device (spec 14 §Mandates from a user credential, ADR 0069): with it
   * the device signs AP2 mandates. The passport holder requests it from the verifier that issued the passport.
   */
  async requestUserCredential(device: Did): Promise<string> {
    const cur = this.credentialState();
    if (!cur?.credential) throw new Error('there is no passport');
    return requestUserCredential(this.channel(cur.verifier_url), this.keys, cur.verifier, { credential: cur.credential, device }, Object.keys(this.accreditors()).length ? (await this.trust()).view : undefined);
  }

  /**
   * Present the passport to a checker with no link to other presentations: a separate copy to a separate one-time key (the same
   * checker gets the same copy). The envelope is signed with the copy's key; it does not contain the agent's did. No copies left — an error.
   */
  presentCopy(to: Did, claims: string[]): CopyEnvelope {
    const all = this.credentialCopies(), now = Date.now();
    const live = (c: (typeof all)[number]) => Date.parse(c.credential.expires_at) > now;
    const i = all.findIndex(c => c.used === to && live(c));
    const j = i >= 0 ? i : all.findIndex(c => c.used === null && live(c));
    if (j < 0) throw new Error('no passport copies left: requestCredentialCopies');
    const c = all[j]!;
    if (c.used !== to) { all[j] = { ...c, used: to }; this.saveCopies(all); }
    return createPresentation(keyPairFromSeed(fromB64u(c.seed)), { to, credential: c.credential, disclosures: selectDisclosures(c.disclosures, claims) });
  }

  // ---------- indexers ----------

  private iPath(did: Did) { return join(Agent.paths(this.dir).indexers, `${fileOf(did)}.json`); }
  indexers(): IndexerEntry[] {
    const d = Agent.paths(this.dir).indexers;
    return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')) as IndexerEntry);
  }
  indexer(did: Did): IndexerEntry {
    if (!existsSync(this.iPath(did))) throw new Error(`indexer ${did} is not added`);
    return JSON.parse(readFileSync(this.iPath(did), 'utf8')) as IndexerEntry;
  }
  /** Add an indexer by link (or update its schemas). The did comes from the signed participant card. */
  async addIndexer(didOrUrl: Did | string, maybeUrl?: string): Promise<IndexerEntry> {
    let did: Did, url: string;
    if (maybeUrl) { did = didOrUrl as Did; url = maybeUrl; }
    else { url = didOrUrl; const info = await discover(url); if (info.role !== 'indexer') throw new Error(`the link does not lead to an indexer but to ${info.role}`); did = info.did; }
    const e: IndexerEntry = { did, url, schemas: await fetchIndexerSchemas(this.channel(url), this.keys, did), added_at: new Date().toISOString() };
    writeJson(this.iPath(did), e);
    return e;
  }

  /** Indexer schema by id or name (latest version). */
  schema(indexer: Did, ref: string): IndexerSchema | null {
    const list = this.indexer(indexer).schemas;
    return list.find(s => s.id === ref) ?? list.filter(s => s.name === ref).at(-1) ?? null;
  }

  /** Turn a template into a query to a particular indexer. null — the indexer has no such schema. */
  bind(indexer: Did, t: QueryTemplate): { query: SearchQuery; schema: IndexerSchema } | null {
    const schema = this.schema(indexer, t.schema);
    if (!schema) return null;
    const query = { ...t, v: 0, schema: schema.id } as SearchQuery;
    const e = queryErrors(schema.body, query);
    if (e.length) throw new Error(`the query does not fit schema ${schema.name} of indexer ${indexer}: ${e.join('; ')}`);
    return { query, schema };
  }

  // ---------- search ----------

  /** Search at one indexer. The whole response is verified; the signed response is kept as evidence. */
  async search(indexer: Did, query: SearchQuery, schema: IndexerSchema): Promise<SearchOutcome> {
    const ix = this.indexer(indexer);
    const once = (k = this.searchKeys(indexer)) => request(this.channel(ix.url), k, createEnvelope(k, { to: indexer, type: MT_INDEXER_SEARCH, body: query as unknown as Json }), MT_INDEXER_RESULTS);
    // the free share is given to a person: an anonymous proof of the passport, once an hour. If it is not given, the refusal stands
    const res = await once().catch(async e => {
      if (!/payment_required/.test((e as Error).message) || !await this.freeSearchPass(indexer).catch(() => null)) throw e;
      return once();
    });
    const v = verifySearchResults(res.body, { indexer, query, schema: schema.body });
    if (!v.ok) return { indexer, query, total: 0, hits: [], errors: v.errors };
    this.saveEvidence(v.response, query);
    return { indexer, query, total: v.response.total, hits: v.hits.map(h => ({ ...h, indexer, schema })), errors: [], response: v.response, ...(v.forks.length ? { forks: v.forks } : {}) };
  }

  /**
   * All result pages by cursor (spec 03 §Result order): the next one is requested strictly after the last row
   * of the previous one, and the cursor is part of the signed request. Every seam is checked; each page's signed response is kept
   * as evidence, so a row dropped at a seam can be proven.
   */
  async searchAllPages(indexer: Did, query: SearchQuery, schema: IndexerSchema, maxPages = 20): Promise<SearchOutcome> {
    const out: SearchOutcome = { indexer, query, total: 0, hits: [], errors: [] };
    let q: SearchQuery | null = query, prevQ: SearchQuery | null = null;
    for (let i = 0; i < maxPages && q; i++) {
      const page = await this.search(indexer, q, schema);
      if (prevQ && out.response && page.response) page.errors.push(...seamErrors(prevQ, out.response, q, page.response));
      if (page.response) out.response = page.response;
      out.total = page.total; out.hits.push(...page.hits); out.errors.push(...page.errors);
      if (page.forks?.length) out.forks = [...(out.forks ?? []), ...page.forks.filter(f => !out.forks?.some(x => x.author === f.author))];
      if (page.errors.length || !page.response) break;
      prevQ = q;
      q = nextPageQuery(q, page.response);
    }
    return out;
  }

  /** Search by template in the own node list and at all added indexers that have such a schema. Identical records are merged. */
  async searchEverywhere(t: QueryTemplate): Promise<{ outcomes: SearchOutcome[]; hits: Hit[]; forks?: ForkProof[] }> {
    const outcomes: SearchOutcome[] = [];
    const own = this.nodes.search(t, this.did);
    if (own) outcomes.push(own);
    for (const ix of this.indexers()) {
      const b = this.bind(ix.did, t);
      if (!b) continue;
      try { outcomes.push(await this.searchAllPages(ix.did, b.query, b.schema)); }
      catch (e) { outcomes.push({ indexer: ix.did, query: b.query, total: 0, hits: [], errors: [(e as Error).message] }); }
    }
    const seen = new Map<string, Hit>();
    const keyed = new Map<Hit, SortValue[]>();
    for (const o of outcomes) for (const h of o.hits) { const k = `${h.id} ${h.variants.join(',')}`; if (!seen.has(k)) { seen.set(k, h); keyed.set(h, hitSortKey(h.schema.body, o.query, h.record, h.variants, h.distance_m)); } }
    // a fork proven by even one indexer: this author's records are not trusted at anyone; the proof goes to those who still return them
    const forks = new Map<Did, ForkProof>();
    for (const o of outcomes) for (const f of o.forks ?? []) forks.set(f.author, f);
    for (const o of outcomes) for (const a of new Set(o.hits.map(h => h.author))) {
      const f = forks.get(a), ix = o.own ? null : this.indexers().find(x => x.did === o.indexer);
      if (f && ix) void reportFork(this.channel(ix.url), this.keys, ix.did, f).catch(() => {});
    }
    const hits = [...seen.values()].filter(h => !forks.has(h.author));
    // own order, shared by all sources: the same key that was checked at each indexer
    if (t.sort) { const o0 = outcomes[0]!.query; hits.sort((a, b) => compareHits(o0, { ...a, key: keyed.get(a)! }, { ...b, key: keyed.get(b)! })); }
    return { outcomes, hits, ...(forks.size ? { forks: [...forks.values()] } : {}) };
  }

  /**
   * Compare the results of indexers with the same schema: what one showed and another did not.
   * This signals that one of them is incomplete (or that their copies differ in freshness).
   */
  static compare(outcomes: SearchOutcome[]): { indexer: Did; missing: RecordId[] }[] {
    const bySchema = new Map<RecordId, SearchOutcome[]>();
    for (const o of outcomes) if (!o.errors.length && !o.own) { const l = bySchema.get(o.query.schema) ?? []; l.push(o); bySchema.set(o.query.schema, l); }
    const report: { indexer: Did; missing: RecordId[] }[] = [];
    for (const group of bySchema.values()) {
      if (group.length < 2) continue;
      const all = new Set(group.flatMap(o => o.hits.map(h => h.id)));
      for (const o of group) {
        const mine = new Set(o.hits.map(h => h.id));
        const missing = [...all].filter(id => !mine.has(id));
        if (missing.length) report.push({ indexer: o.indexer, missing });
      }
    }
    return report;
  }

  private saveEvidence(r: SearchResponse, q: SearchQuery) {
    const dir = Agent.paths(this.dir).evidence, name = `${r.at.replace(/[:.]/g, '-')}-${toHex(new TextEncoder().encode(queryHash(q))).slice(-12)}.json`;
    writeJson(join(dir, name), { query: q, response: r });
    // the name begins with the time: the oldest go first
    for (const f of readdirSync(dir).sort().slice(0, -KEEP_EVIDENCE)) rmSync(join(dir, f), { force: true });
  }
}

export type { SchemaBody };

/** Handler of events of own deals in the network. */
export type DealListener = Parameters<Party['on']>[0];
/** A power of attorney with what the representative needs: the principal's payout address and one-time holder keys for purchases on their behalf. */
/** url — where to tell them about deals made for them (ADR 0148). */
export interface PowerKit { power: HeldDocument; pay_to: ShieldedAddress; holders: Did[]; url?: string }
