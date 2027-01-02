// Shielded wallet: notes, proofs, transfers without revealing amounts or parties. ADR 0009 item 18
import type { Brief } from './store.ts';
import { LeafAbsent, type NoteSlip, type Place } from './light.ts';
import type { VoteProxy } from './ballot.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { reviewEpoch, reviewPersonMessage, type ReviewPerson } from './review-person.ts';
import { searchScope, searchPersonMessage } from './search-person.ts';
import { makeAuditTag, networkSetOf, type TagKey, MT_AUDIT_TAGKEY, reconnectPause, request, createEnvelope, HttpChannel, unseal, isSealed, type AuditTag, concat, utf8, generateKeyPair, fromB64u, toB64u, viewPair, type ViewPair, sealForAudit, rememberKeySet, type AuditSealed, type Did, type HashId, type Json, type KeyPair, type Credential, type Disclosure } from 'accord-core';
import { MemberTree } from './members.ts';
import type { PoolOutput } from './state.ts';
import { openTax, sealTax, taxPair, type TaxPair } from './taxseal.ts';
import { TAX_PARTS, kindField, taxTerms, taxTermsCm, taxTermsFit, type TaxTerms, FR, PURSE_MOVE, baseOf, viewKeyOf, authOf, addressField, lineBlind, purseRho, purseSeen, purseValue, lineRho, lineSeen, lineValue, assetField, DEPTH, fieldOf, hex, NoteTree, noteCommitment, nullifierOf, ownerOf, proveWith, unhex, ZEROS, lineCommitment, amountCommitment, condCommitment, escrowField, transferPublic, type CircuitName, lockPublic, claimPublic, claimTaxPublic, taxTable, taxCommitment, taxOf, type ClaimTaxInputs, ratePublic, movePublic, type MoveInputs, moveOutPublic, moveCommit, moveLeaf, moveNullifier, type MoveOutInputs, memberLeaf, secretHashOf, rateNullifier, personNullifier, personPublic, voteScope, voteCommit, hiddenVoteMessage, proxyVoteMessage, voteMessage, EPOCH_MS, type PublicInputs, type LockInputs, type ClaimInputs, type RateInputs, type PersonInputs, purseOwner, purseLockPublic, pursePayPublic, limitCommitment, PURSE_MERGE } from './zk.ts';
import { purseAct, type PurseVote } from './purse.ts';
import { proofBinding, signTx, rateMessage, type Tx } from './tx.ts';
import { DEFAULT_PARAMS, PERSON_CLAIM, type TaxRate } from './state.ts';
import type { PlanPublic } from './state.ts';
import { decryptNote, encryptNote, encryptFor, type NoteCipher } from './notes.ts';
import type { TxType } from './tx.ts';
import { auditConfig, rollOf, type ChainClient, type TxResult } from './client.ts';
import type { AuditConfig, Jurisdiction } from './state.ts';
import { spendingKey } from './seat.ts';
import { padHeirs, shareOf, takePublic, willTermsCm, type TakeInputs, type WillLetter } from './will.ts';
import { auditCms, auditContext, type AuditPayload } from './audit.ts';

/** Shielded address: a did (to encrypt the note) and the note owner (a field element). Passed to the payer directly. */
/** view — the key the notes are encrypted for (without it — the keys of the did): it can be handed to an heir without the owner's other secrets. */
export interface ShieldedAddress { did: Did; owner: string; view?: string }

/** The opening of a shielded escrow line: its payer passes it to the recipient (sealed in the agreement). */
/** index — the plan's payout number; payer — who put the line in (the remainder and refund go to them); cm — the line's hash on the network. */
export interface LineOpening { escrow: string; index: number; cap: number; currency: string; blind: string; recipient: ShieldedAddress; payer: ShieldedAddress; cm: string;
  /** What the payout is for, if it is taxable (ADR 0135): the plan has only the hash. */ tax?: TaxTerms }
/** A line to put in. */
/** copy — who else sees the line: the money goes to somebody else than the side of the deal (ADR 0147). It gives no right to the money. */
export interface LineTo { cap: number; to: ShieldedAddress; tax?: TaxTerms; copy?: Did }

/** A hidden amount for a fact (amount_from): cm goes into the fact, the opening goes to the deal's parties. */
/** The opening of a hidden amount: the value and the random number for its hash. */
export interface SumOpening { cm: string; value: number; blind: string }
/** The hash opens to exactly this amount (checked before signing an act, ADR 0107). */
export function sumOpens(o: unknown, value: number): o is SumOpening {
  const x = o as SumOpening;
  try { return !!x && x.value === value && x.cm === hex(amountCommitment(BigInt(value), unhex(x.blind))); } catch { return false; }
}
export function commitAmount(value: number): SumOpening {
  const blind = fieldOf(crypto.getRandomValues(new Uint8Array(32)));
  return { cm: hex(amountCommitment(BigInt(value), blind)), value, blind: hex(blind) };
}

/** The hidden limit of a purse's rule, as the members know it. */
export interface PurseLimit { max: number; currency: string; salt: string }
export const purseLimitCm = (l: PurseLimit | null | undefined): string => hex(l ? limitCommitment(BigInt(l.max), assetField(l.currency), unhex(l.salt)) : 0n);
/**
 * Under which rule a purse pays and who collects the votes for it. ask gets exactly what is voted for (purseAct) and the openings behind the
 * hashes: a member votes for amounts and recipients it has checked.
 */
export interface PurseCall { rule: number; limit?: PurseLimit | null; /** The note voted for earlier (a payment decided together with other things). */ rho?: string; ask(act: Json, seen: { lines?: LineOpening[]; pay?: PayOpening }): Promise<PurseVote[]> }
/** The opening of a payment note: the voters check it against the hash they vote for. */
export interface PayOpening { to: ShieldedAddress; value: number; currency: string; rho: string }
export const payCm = (p: PayOpening): string => hex(noteCommitment(BigInt(p.value), assetField(p.currency), unhex(p.to.owner), unhex(p.rho)));

export interface OwnNote { value: number; currency: string; rho: bigint; cm: bigint; index: number; nf: string; spent: boolean; /** the siblings inside its chunk of the tree, known for good (a light wallet) */ low?: string[] | undefined }

/** What an heir has already found under a will. */
export interface EstateNotes { next: number; notes: Map<string, OwnNote>; currencies: Set<string> }
export const newEstate = (): EstateNotes => ({ next: 0, notes: new Map(), currencies: new Set() });

/** A note we make: enough to find its place and to tell its owner. */
interface MadeNote { owner: string; value: number; currency: string; rho: bigint }
const rand = () => fieldOf(crypto.getRandomValues(new Uint8Array(32)));

/** The claim of a redemption: a secret and the did that may present it (spec 12 §Issuer account). */
export const redemptionClaim = (secret: Uint8Array, holder: Did): string => Buffer.from(sha256(Buffer.concat([secret, Buffer.from(holder)]))).toString('hex');

export class Wallet {
  readonly sk: bigint;
  readonly owner: bigint;
  /** The viewing key: with it and view an heir recognizes the notes. */
  private readonly nk: bigint;
  /** The pair the notes are encrypted for. A seat has none: its notes go to the drawn one's did. */
  readonly view: ViewPair | null;
  private nfOf(cm: bigint) { return nullifierOf(this.purse ? this.sk : this.nk, cm); }
  /** What an heir needs to take a share (ADR 0133): it sees the money but cannot spend it. */
  estate(): Pick<WillLetter, 'nk' | 'auth' | 'view'> { return { nk: hex(this.nk), auth: hex(authOf(this.sk)), view: toB64u(this.view!.seed) }; }
  private readonly tree = new NoteTree();
  /** A light wallet: neither the tree nor the lists of people are here, only what we need of them (spec 12 §Light wallet). */
  private get light() { return this.client?.light ?? null; }
  /** Somebody of ours whose wallet this note is for (another address, a purse): told at once. */
  given: ((slip: NoteSlip) => void) | null = null;
  /** The paths of our notes under one root. */
  private async pathsOf(ns: OwnNote[]): Promise<{ root: bigint; path(n: OwnNote): bigint[] }> {
    const real = ns.filter(n => n.value), none = ZEROS.slice(0, DEPTH);
    if (!this.light) { const root = this.leaves.length ? this.tree.root : ZEROS[DEPTH]!; return { root, path: n => (n.value ? this.tree.path(n.index).path : none) }; }
    if (!real.length) return { root: ZEROS[DEPTH]!, path: () => none };
    const r = await this.light.trees.paths('notes', real.map((n): Place => ({ index: n.index, leaf: n.cm, low: n.low })));
    real.forEach((n, i) => { n.low = r.low[i]; });
    return { root: r.root, path: n => (n.value ? r.paths[real.indexOf(n)]! : none) };
  }
  /** What we have made ourselves: a light wallet does not look for it. For whom it is not ours — what to tell them. */
  private made(r: TxResult, outs: { owner: string; value: number; currency: string; rho: bigint }[]): NoteSlip[] {
    if (!r.ok) return [];
    return outs.flatMap(x => {
      const cm = hex(noteCommitment(BigInt(x.value), assetField(x.currency), unhex(x.owner), x.rho)), o = x.value ? r.outputs?.find(y => y.cm === cm) : undefined;
      if (!o) return [];
      const slip: NoteSlip = { v: 0, owner: x.owner, value: x.value, currency: x.currency, rho: hex(x.rho), cm, index: o.index };
      if (x.owner === hex(this.owner)) { if (this.light) this.keep(o, x.value, x.currency, x.rho); return []; }
      this.given?.(slip);
      return [slip];
    });
  }
  /** Ours, made by another wallet of ours in this process: nothing to check. */
  take(s: NoteSlip) { if (this.light && s.owner === hex(this.owner)) this.keep(s, s.value, s.currency, unhex(s.rho)); }
  /**
   * Somebody tells us of a note they have made for us. It counts only after we have found it in the network's tree ourselves. A wallet that follows
   * the whole network finds it without being told. false — there is no such note of ours.
   */
  async accept(s: NoteSlip): Promise<boolean> {
    if (s.owner !== hex(this.owner)) return false;
    const cm = noteCommitment(BigInt(s.value), assetField(s.currency), this.owner, unhex(s.rho));
    if (hex(cm) !== s.cm) return false;
    if (!this.light) { await this.queue; return this.notes.has(s.cm); }
    if (this.notes.has(s.cm)) return true;
    // our node may be a moment behind the payer's
    for (let k = 0; k < 4 && s.index >= await this.client!.poolSize(); k++) await new Promise(r => setTimeout(r, reconnectPause(k)));
    try {
      const r = await this.light.trees.paths('notes', [{ index: s.index, leaf: cm }]), n = this.keep(s, s.value, s.currency, unhex(s.rho));
      if (n) { n.low = r.low[0]; this.save(); }
      // another member may have spent it before we were told
      if (n && this.purse) for (const b of await this.client!.history([this.purse.id], 0)) await this.ingest(b.outputs as PoolOutput[], b.nullifiers);
      return !!n;
    } catch (e) { if (e instanceof LeafAbsent) return false; throw e; }
  }
  /** Which of these notes the network knows as spent: after a refusal, or when the record of what we have spent may be old. Only what the node has just seen anyway is asked about. */
  private async lookSpent(ns: { nf: string }[]) { for (const n of ns) if (n.nf && await this.client!.proven(['nullifier', n.nf]) === true) this.spent.add(n.nf); this.account([]); this.save(); this.wake(); }
  /**
   * The wallet from the keys alone: the whole history is read once and not kept. Needed when neither the file of the wallet nor its copy is left,
   * or when somebody has paid and never told us.
   */
  async restore(): Promise<void> {
    if (!this.light) return;
    const client = this.client!, size = await client.poolSize();
    for await (const page of client.notes(0, size)) await this.scan(page);
    const mine = new Set([...this.notes.values()].map(n => n.nf));
    for await (const nfs of client.spentNotes()) for (const nf of nfs) if (mine.has(nf)) this.spent.add(nf);
    this.account([]); this.save(); this.wake();
  }
  private get leaves(): readonly bigint[] { return this.tree.leaves; }
  private notes = new Map<string, OwnNote>();
  private spent = new Set<string>();
  private client: ChainClient | null = null;
  /** The wallet of the purse that replaces this one (ADR 0131). */
  private heir: Wallet | null = null;
  /** Notes that stayed with the members of a purse, in order: ours are among them. Kept for purses only. */
  private keptLog: Brief[] = [];
  /** Taxes withheld in deals: ours are among them if we are a treasury (ADR 0134). */
  private taxLog: Brief[] = [];
  private treasury: { pair: TaxPair; currencies: Set<string> } | null = null;
  /** Withheld for us, by the line of the deal. */
  readonly taxes = new Map<string, { value: number; currency: string }>();
  /** The key for the network's rate table: taxes are sealed for it. */
  get taxKey(): string { return this.taxPair().pub; }
  private taxPair(): TaxPair { return this.treasury?.pair ?? taxPair(this.seed); }
  /** We are the treasury for these currencies: open what has been and will be sealed for us. */
  collectTaxes(currencies: string[]): Promise<void> {
    this.treasury = { pair: this.taxPair(), currencies: new Set([...this.treasury?.currencies ?? [], ...currencies]) };
    return this.queue = this.queue.then(() => this.openTaxes(this.taxLog)).catch(() => {});
  }
  private openTaxes(outputs: Brief[]) {
    if (!this.treasury) return;
    for (const o of outputs) {
      const s = o.seen as { v: string; tax: string; line: string }, r = openTax(this.treasury.pair, s.tax, s.v, s.line);
      if (r && r.value > 0n && r.value <= BigInt(Number.MAX_SAFE_INTEGER)) for (const c of this.treasury.currencies) if (this.keep(o, Number(r.value), c, r.rho)) this.taxes.set(s.line, { value: Number(r.value), currency: c });
    }
  }
  /** The hash of the common secret of a purse's members (spec 12 §Assembly). */
  get base(): string { return hex(baseOf(this.sk)); }
  private queue: Promise<void> = Promise.resolve();
  private waiters = new Set<() => void>();
  /** Anonymous limit: the participant's secret, their limit per minute, the list's leaves and the operation counter by minute. */
  readonly secret: bigint;
  private readonly seed: Uint8Array;
  private quota = 0;
  /** The same person's other wallet: the passport stays enrolled as it was, the operations of a minute are counted together. */
  enrolledAs(w: Wallet) { this.quota = w.quota; this.used = w.used; this.place = w.place; }
  private memberLeaves: bigint[] = [];
  /** The tree of the anonymous limit list: the path of one's own leaf without recomputing over all the leaves. */
  private members = MemberTree.empty();
  private used = new Map<number, number>();
  /** The network's auditors: every shielded operation gets a copy for them (spec 11). */
  private audit: AuditConfig | null = null;

  /**
   * of — the owner's wallet, if this wallet is a one-time one (spec 12 §Shielded wallets, ADR 0066): its key and address are its own, while the
   * operation limit by passport and the audit copies are the owner's (by in the copy is their did).
   * gen — which key set of the owner the spending key comes from: after a leak the money moves to an address of a newer set (sweep, spec 12 §Shielded wallets).
   */
  /** seat — the wallet of a role filled by lot (ADR 0122): its spending key comes from the seat's secret, the notes in it are encrypted for us. */
  constructor(readonly keys: KeyPair, private readonly of: Wallet | null = null, readonly gen = 0, private readonly seat: Uint8Array | null = null,
    /** The wallet of a joint purse (ADR 0127): keys — the members' common ones, of — the member's own wallet. merge votes for putting its own notes together. */
    readonly purse: { id: string; merge(act: Json): PurseVote } | null = null,
    /** The will the money is under (ADR 0133): a part of the address. */
    readonly will: string | null = null) {
    const seed = seat ?? [...keys.previous, keys.secretKey][gen];
    if (!seed) throw new Error(`the owner has no key set ${gen}`);
    this.seed = seed;
    // the spending key is derived from the Accord key: one key per person for both signatures and the shielded wallet
    this.sk = spendingKey(seed);
    this.nk = viewKeyOf(this.sk);
    this.owner = purse ? purseOwner(baseOf(this.sk), purse.id) : ownerOf(this.sk, will ? unhex(will) : 0n);
    this.view = seat ? null : viewPair(sha256(concat(seed, utf8('accord/shielded/view/v0'))));
    // the secret of the passport list does not move money: it stays with the passport enrolled under it
    this.secret = of ? of.secret : fieldOf(sha256(concat(keys.origin ?? keys.secretKey, utf8('accord/member/v0'))));
  }

  /** Whether the passport is enrolled in the list: then shielded operations go out without the sender's name. */
  get anonymous(): boolean { return this.of ? this.of.anonymous : this.quota > 0 && this.myLeaf() >= 0; }
  /** Where our passport is in the list and our person on the roll: a light wallet has neither of them. */
  private place = { member: -1, person: null as string | null };
  private myLeaf(): number {
    if (this.light) return this.place.member;
 const l = memberLeaf(secretHashOf(this.secret), this.quota); return this.memberLeaves.findIndex(x => x === l); }

  /**
   * Enroll a passport in the list for anonymous operations and, if it says which person it is about, put the person on the roll (ADR 0163): only that and the limit
   * are disclosed. Once: the operation is signed with the holder's did
   * (the network checks the passport), after that shielded operations do not name this did.
   */
  async enroll(passport: { credential: Credential; disclosures: Disclosure[] }): Promise<TxResult> {
    if (!this.client) throw new Error('the wallet is not connected');
    const ops = passport.disclosures.find(d => d.name === 'ops')?.value as { per_min?: number } | undefined;
    const quota = ops?.per_min ?? (passport.credential.kind === 'organization' ? DEFAULT_PARAMS.limits.organization.per_min : DEFAULT_PARAMS.limits.person.per_min);
    const c = passport.credential, disclosures = passport.disclosures.filter(d => d.name === 'ops' || d.name === PERSON_CLAIM);
    if (this.light) return this.enrollLight(c, disclosures, quota);
    // enrolled already, for example before a restart
    if (await this.client.proven(['enrolled', `${c.issuer}#${c.id}`]) && this.memberLeaves.includes(memberLeaf(secretHashOf(this.secret), quota))) { this.quota = quota; return { id: '' as HashId, ok: true, error: null, height: this.client.height }; }
    const r = await this.client.send('passport.enroll', { credential: c, disclosures, secret_hash: hex(secretHashOf(this.secret)) } as unknown as Json);
    if (r.ok) { this.quota = quota; await this.until(() => this.myLeaf() >= 0); }
    return r;
  }

  private async enrollLight(c: Credential, disclosures: Disclosure[], quota: number): Promise<TxResult> {
    const client = this.client!, person = disclosures.find(d => d.name === PERSON_CLAIM)?.value, key = ['enrolled', `${c.issuer}#${c.id}`];
    this.place.person = typeof person === 'string' ? person : null;
    const look = async () => {
      const en = await client.proven(key) as { index: number } | null;
      if (!en) return false;
      try { await this.light!.trees.paths('members', [{ index: en.index, leaf: memberLeaf(secretHashOf(this.secret), quota) }]); } catch (e) { if (e instanceof LeafAbsent) return false; throw e; }
      this.quota = quota; this.place.member = en.index;
      return true;
    };
    if (await look()) return { id: '' as HashId, ok: true, error: null, height: client.height };
    const r = await client.send('passport.enroll', { credential: c, disclosures, secret_hash: hex(secretHashOf(this.secret)) } as unknown as Json);
    if (r.ok && !await look()) throw new Error('the network has taken the passport, but the node does not show it in the list');
    return r;
  }

  /**
   * Sign an operation with a one-time key (or signer) and attach a limit proof:
   * "my passport is in the list, this is my k-th operation in this minute". k can be set (for checks).
   */
  async rateLimited(type: TxType, body: Record<string, unknown>, signer: KeyPair = generateKeyPair(), forceK?: number): Promise<Tx> {
    if (this.of) return this.of.rateLimited(type, body, signer, forceK);     // one limit per person, a shared counter
    if (!this.client) throw new Error('the wallet is not connected');
    const at = Date.now(), epoch = Math.floor(at / EPOCH_MS);
    const k = forceK ?? (this.used.get(epoch) ?? 0);
    if (k >= this.quota) throw new Error('the operation limit for this minute is used up');
    if (forceK === undefined) this.used.set(epoch, k + 1);
    const index = this.myLeaf();
    const { path, root } = this.light ? await this.light.trees.paths('members', [{ index, leaf: memberLeaf(secretHashOf(this.secret), this.quota) }]).then(r => ({ path: r.paths[0]!, root: r.root })) : this.members.path(index);
    const msg = fieldOf(rateMessage({ v: 0, chain: this.client.chain, from: signer.did, type, body: body as Json, at }));
    const inputs: RateInputs = { root: hex(root), epoch, nf: hex(rateNullifier(this.secret, epoch, k)), msg: hex(msg) };
    const proof = await proveWith('ratelimit', { secret: hex(this.secret), quota: String(this.quota), k: String(k), index: String(index), path: path.map(hex),
      root: inputs.root, epoch: String(epoch), nf: inputs.nf, msg: inputs.msg }, ratePublic(inputs));
    return signTx(signer, { chain: this.client.chain, type, body: { ...body, rl: { proof, inputs } } as unknown as Json, at });
  }
  /**
   * The person tag for a review (spec 07 §Person's vote, ADR 0060): the person circuit — "I am on the roll of people", nf from
   * the participant's scope, without a number: one tag per person. The root is confirmed by a state leaf proof.
   */
  async personProof(o: { subject: Did; agreement: string; role: string; by: string }): Promise<ReviewPerson> {
    return this.proveMember(reviewEpoch(o.subject), reviewPersonMessage(o));
  }
  /** The free share of search at an indexer for this hour, for the one-time key holder (spec 03 §Search subscription, ADR 0118). */
  searchProof(indexer: Did, hour: number, holder: Did): Promise<ReviewPerson> { return this.proveMember(searchScope(indexer, hour), searchPersonMessage(indexer, hour, holder)); }
  /** "I am on the network's roll of people": the tag in a scope attached to a message, with a proof of the root. */
  private async proveMember(scope: number, msg: string): Promise<ReviewPerson> {
    if (this.of) return this.of.proveMember(scope, msg);
    if (!this.client) throw new Error('the wallet is not connected');
    const { proof, inputs } = await this.provePerson({}, scope, msg, 'the person is not on the network\'s roll');
    const u = new URL('/proof', this.client.url); u.searchParams.set('key', JSON.stringify(['people']));
    const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`the node did not give a proof of the roll: ${r.status}`);
    return { proof, inputs, members: await r.json() as ReviewPerson['members'] };
  }
  /** The person circuit over these leaves of the roll: we are one of them. The whole list is read, so whoever gave it does not learn which. */
  /** from: circle — these leaves; otherwise the network's roll, as it is now or as it was when this ballot was opened. */
  private async provePerson(from: { circle?: string[] | undefined; ballot?: string }, scope: number, msg: string, absent: string): Promise<{ proof: string; inputs: PersonInputs }> {
    const own = memberLeaf(secretHashOf(this.secret), 0);
    const { index, path, root } = this.light && !from.circle ? await this.placeOnRoll(own, from.ballot, absent) : await (async () => {
      const leaves = (from.circle ?? await rollOf(this.client!, from.ballot)).map(unhex), index = leaves.findIndex(x => x === own);
      if (index < 0) throw new Error(absent);
      return { index, ...MemberTree.of(leaves).path(index) };
    })();
    const inputs: PersonInputs = { root: hex(root), scope, nf: hex(personNullifier(this.secret, scope)), msg };
    const proof = await proveWith('person', { secret: hex(this.secret), quota: '0', index: String(index), path: path.map(hex),
      root: inputs.root, scope: String(scope), nf: inputs.nf, msg: inputs.msg }, personPublic(inputs));
    return { proof, inputs };
  }
  private async placeOnRoll(own: bigint, ballot: string | undefined, absent: string): Promise<{ index: number; path: bigint[]; root: bigint }> {
    const p = this.place.person === null ? null : await this.client!.proven(['person', this.place.person]) as { index: number | null } | null;
    if (!p || p.index === null) throw new Error(absent);
    try { const r = await this.light!.trees.paths('people', [{ index: p.index, leaf: own }], ballot); return { index: p.index, path: r.paths[0]!, root: r.root }; } catch (e) { throw e instanceof LeafAbsent ? new Error(absent) : e; }
  }
  /**
   * A vote (ADR 0100): the person's tag in the ballot's scope, attached to the choice. The vote is signed with a one-time key —
   * neither the wallet nor the passport is named in the operation. salt — the votes are hidden until the deadline (ADR 0161): only a commitment goes out.
   * circle — the leaves of those who may vote (ADR 0162); otherwise it is the roll of people as it was when the ballot was opened (ADR 0163).
   */
  /** Give our vote in this ballot to a one-time key of somebody else (ADR 0166): the tag is attached to the key, the choice is theirs. */
  async voteProxy(ballot: string, to: Did, circle?: string[]): Promise<VoteProxy> {
    if (!this.client) throw new Error('the wallet is not connected');
    return { v: 0, ballot, to, ...await this.provePerson({ circle, ballot }, voteScope(ballot), proxyVoteMessage(ballot, to), circle ? 'the person is not in the circle of this ballot' : 'the person was not on the network\'s roll when the ballot was opened') };
  }
  async voteTx(ballot: string, choice: number, o: { salt?: string; circle?: string[] } = {}): Promise<Tx> {
    if (!this.client) throw new Error('the wallet is not connected');
    const vote = o.salt === undefined ? { choice } : { commit: voteCommit(ballot, choice, o.salt) };
    const { proof, inputs } = await this.provePerson({ circle: o.circle, ballot }, voteScope(ballot), vote.commit === undefined ? voteMessage(ballot, choice) : hiddenVoteMessage(ballot, vote.commit),
      o.circle ? 'the person is not in the circle of this ballot' : 'the person was not on the network\'s roll when the ballot was opened');
    return signTx(generateKeyPair(), { chain: this.client.chain, type: 'vote.cast', body: { ballot, ...vote, proof, inputs } as unknown as Json });
  }
  get address(): ShieldedAddress { return { did: this.keys.did, owner: hex(this.owner), ...(this.view ? { view: this.view.pub } : {}) }; }
  /** An address inside an opening: whoever claims encrypts for the owner's did if it does not know the view. */
  private get short(): ShieldedAddress { return { did: this.keys.did, owner: hex(this.owner) }; }
  private noteTo(a: ShieldedAddress): ShieldedAddress { return a.owner === hex(this.owner) ? this.address : a; }

  /** Connect to a network client: a snapshot of the notes, then every new note by subscription. */
  async attach(client: ChainClient) {
    this.client = client;
    // the snapshot and the subscription are taken in one step, without waiting in between: a block missed here would leave a gap in the tree
    const initial = client.pool.outputs.slice(), nullifiers = client.pool.nullifiers.slice();
    for (const m of client.members) this.memberLeaves[m.index] = unhex(m.leaf);
    this.members = MemberTree.of(Array.from(this.memberLeaves));
    client.on(e => {
      if (e.kind === 'pool') this.enqueue(e.outputs as never, e.nullifiers as string[]);
      if (e.kind === 'member') { this.memberLeaves[e.index as number] = unhex(e.leaf as string); this.members = this.members.set(e.index as number, unhex(e.leaf as string)); for (const w of [...this.waiters]) w(); }
    });
    const ready = this.queue.then(() => this.start(client, initial, nullifiers));
    this.queue = ready.catch(() => {});
    this.audit = await auditConfig(client.url).catch(() => null);
    for (const j of this.audit?.jurisdictions ?? []) for (const m of j.members) rememberKeySet(m.keyset);
    await ready;
    await this.queue;
  }

  private enqueue(outputs: PoolOutput[], nullifiers: string[]) {
    this.queue = this.queue.then(() => this.ingest(outputs, nullifiers)).catch(() => { /* a corrupted note does not break the wallet */ }).then(() => { for (const w of [...this.waiters]) w(); });
  }

  /** The history before the subscription: the tree from the places alone, our notes from the last time, then only the notes nobody has read for this wallet yet. */
  private async start(client: ChainClient, outputs: Brief[], nullifiers: string[]) {
    if (client.light) {
      for (const n of client.store?.wallet(hex(this.owner))?.notes ?? []) {
        const cm = unhex(n.cm), nf = hex(this.nfOf(cm));
        if (n.spent) this.spent.add(nf);
        this.notes.set(n.cm, { value: n.value, currency: n.currency, index: n.index, low: n.low, rho: unhex(n.rho), cm, nf, spent: !!n.spent });
      }
      return;
    }
    for (const o of outputs) this.tree.set(o.index, unhex(o.cm));
    for (const nf of nullifiers) this.spent.add(nf);
    const s = client.store?.wallet(hex(this.owner));
    if (s && s.scanned <= outputs.length && s.notes.every(n => outputs[n.index]?.cm === n.cm)) {
      this.scanned = s.scanned;
      for (const n of s.notes) { const cm = unhex(n.cm); this.notes.set(n.cm, { ...n, rho: unhex(n.rho), cm, nf: hex(this.nfOf(cm)), spent: false }); }
    }
    for await (const page of client.notes(this.scanned, outputs.length)) await this.scan(page);
    this.account(outputs);
    this.save();
  }
  private scanned = 0;
  /** The file of the wallet has been written. */
  saving: (() => void) | null = null;
  private saved = { scanned: 0, notes: 0 };
  /** Written when there is a new note, otherwise now and then: whatever is not written is only read once more. */
  private save(now = true) {
    const store = this.client?.store;
    if (!store || (!now && this.notes.size === this.saved.notes && this.scanned < this.saved.scanned + 200)) return;
    store.saveWallet(hex(this.owner), { scanned: this.light ? 0 : this.scanned, notes: [...this.notes.values()].map(n => ({ value: n.value, currency: n.currency, rho: hex(n.rho), cm: hex(n.cm), index: n.index, ...(this.light && n.spent ? { spent: true as const } : {}), ...(n.low ? { low: n.low } : {}) })) });
    this.saving?.();
    this.saved = { scanned: this.scanned, notes: this.notes.size };
  }
  private async ingest(outputs: PoolOutput[], nullifiers: string[]) {
    if (this.light) {
      const mine = new Set([...this.notes.values()].filter(n => !n.spent).map(n => n.nf)), gone = nullifiers.filter(nf => mine.has(nf));
      for (const nf of gone) this.spent.add(nf);
      const had = this.notes.size;
      this.account(outputs);
      if (gone.length || this.notes.size !== had) this.save();
      return;
    }
    // the tree comes first and whole: whatever is written in the notes, every leaf has its place
    for (const o of outputs) this.tree.set(o.index, unhex(o.cm));
    await this.scan(outputs);
    // nullifiers come last: whoever waits for a spend will also see the new notes of the same block
    for (const nf of nullifiers) this.spent.add(nf);
    this.account(outputs);
    this.save(false);
  }
  /** Look for our notes: only by trying to open each of them. */
  private async scan(outputs: PoolOutput[]) {
    const opened = await Promise.all(outputs.map(async o => (o.note ? (this.view && await decryptNote(o.note, this.view)) ?? await decryptNote(o.note, this.keys) : null)));   // no note — a hidden move leaf: only a place in the tree
    for (const [i, o] of outputs.entries()) {
      const n = opened[i];
      if (!n || n.owner !== hex(this.owner)) continue;
      // the sender wrote the contents: a note that cannot be read is not ours and does not stop the others
      try {
        const cm = noteCommitment(BigInt(n.value), assetField(n.currency), this.owner, unhex(n.rho));
        if (cm !== unhex(o.cm)) continue;                   // the note does not match what is on the network
        if (n.value === 0) continue;
        this.notes.set(o.cm, { value: n.value, currency: n.currency, rho: unhex(n.rho), cm, index: o.index, nf: hex(this.nfOf(cm)), spent: false });
      } catch { /* malformed */ }
    }
    // a gap is never skipped: what has not been read is read on the next start
    if (!this.light && outputs.length && outputs[0]!.index <= this.scanned) this.scanned = Math.max(this.scanned, outputs.at(-1)!.index + 1);
  }
  /** What is spent, and what is computed from the places themselves: a tax, the rest of a purse. */
  private account(outputs: Brief[]) {
    for (const n of this.notes.values()) n.spent = this.spent.has(n.nf);
    const taxes = outputs.filter(o => o.seen && 'tax' in o.seen);
    this.taxLog.push(...taxes); this.openTaxes(taxes);
    if (this.purse) { const kept = outputs.filter(o => o.seen && 'nf' in o.seen); this.keptLog.push(...kept); this.recompute(kept); }
  }
  /**
   * What stays in a purse after a spending is made by one member, and the encrypted part of the note is that member's word. The note itself is
   * fixed by what was spent and its amount is published under the members' mask, so we compute it ourselves.
   */
  private recompute(kept: Brief[]) {
    const byNf = new Map([...this.notes.values()].map(n => [n.nf, n]));
    for (const o of kept) {
      const { v, nf } = o.seen as { v: string; nf: [string, string] }, from = byNf.get(nf[0]) ?? byNf.get(nf[1]);
      if (!from) continue;
      const value = purseValue(v, this.sk, nf);
      if (value) for (const w of this.heir ? [this, this.heir] : [this as Wallet]) { const n = w.keep(o, value, from.currency, purseRho(this.sk, nf)); if (n && w === this) byNf.set(n.nf, n); }
    }
  }
  /** A note we have computed ourselves: ours if it is the one in the tree. */
  private keep(o: { index: number; cm: string }, value: number, currency: string, rho: bigint): OwnNote | null {
    const cm = noteCommitment(BigInt(value), assetField(currency), this.owner, rho);
    if (cm !== unhex(o.cm) || (!this.light && this.leaves[o.index] !== cm)) return null;
    const known = this.notes.get(o.cm);
    if (known) return known;
    const n: OwnNote = { value, currency, rho, cm, index: o.index, nf: hex(this.nfOf(cm)), spent: false };
    n.spent = this.spent.has(n.nf); this.notes.set(o.cm, n); this.save(!!this.light); this.wake();
    return n;
  }
  /** What a purse of ours has spent while we were away. */
  hear(b: { outputs: Brief[]; nullifiers: string[] }): Promise<void> { return this.queue = this.queue.then(() => this.ingest(b.outputs as PoolOutput[], b.nullifiers)).catch(() => {}); }
  /** Our part of a deal's line claimed by whoever it was: computed from the opening of the line. */
  learn(o: Brief, op: LineOpening): Promise<void> {
    const run = this.queue.then(() => {
      if (!o.seen || !('side' in o.seen) || o.seen.line !== op.cm) return;
      const { v, side } = o.seen, value = lineValue(v, op.blind, op.cm, side);
      if (value) this.keep(o, value, op.currency, lineRho(op.blind, op.cm, side));
    });
    return this.queue = run.catch(() => {});
  }
  /** Our purse has been replaced by this one: from now on what leaves here is looked for there. */
  async inherit(to: Wallet): Promise<void> { if (!this.purse || !to.purse || this.heir === to) return; await this.queue; await to.queue; this.heir = to; this.recompute(this.keptLog); }
  /** Move everything a replaced purse holds to the one that replaces it: up to two notes at a time, whole. The network refuses any other address. */
  async moveAll(): Promise<void> {
    const to = this.heir;
    if (!to) throw new Error('the purse has not been replaced');
    for (const currency of Object.keys(this.balances())) for (;;) {
      await this.queue;
      const ins = this.unspent(currency).slice(0, 2);
      if (!ins.length) break;
      const r = await this.withReserved(ins, async () => this.submit('shield.transfer', await this.build('shield.transfer', { inputs: ins, outs: [{ to: to.address, value: ins.reduce((s, n) => s + n.value, 0) }], currency, pubIn: 0, pubOut: 0, pubAsset: 0n, move: true }), ins.map(n => n.nf)));
      // another member has moved the same notes a moment earlier
      if (!r.ok) { if (!/already spent/.test(r.error ?? '')) throw new Error(r.error ?? 'the network did not accept the move'); await this.until(() => ins.some(n => this.spent.has(n.nf))); }
    }
  }

  /** Something the waiting ones may depend on has changed (a deal of the party): let them look again. */
  wake() { for (const w of [...this.waiters]) w(); }
  /** Wait until the wallet sees a note (on the event). */
  private until(cond: () => boolean): Promise<void> {
    if (cond()) return Promise.resolve();
    return new Promise(r => { const w = () => { if (cond()) { this.waiters.delete(w); r(); } }; this.waiters.add(w); });
  }

  /** Notes held by operations in progress: other operations do not take them until the network has answered. */
  private reserved = new Set<string>();
  /** The shielded balance in all currencies. */
  balances(): Record<string, number> {
    const b: Record<string, number> = {};
    for (const n of this.notes.values()) if (!n.spent) b[n.currency] = (b[n.currency] ?? 0) + n.value;
    return b;
  }
  /** One's own note by its commitment (hex): the amount and randomness — for the turnover report. */
  noteOf(cm: string): OwnNote | null { return [...this.notes.values()].find(n => hex(n.cm) === cm) ?? null; }
  unspent(currency: string): OwnNote[] { return [...this.notes.values()].filter(n => !n.spent && !this.reserved.has(n.nf) && n.currency === currency).sort((a, b) => b.value - a.value); }
  /** Hold notes for the duration of an operation; release them after its result (spent ones leave by themselves). */
  private async withReserved<T>(notes: OwnNote[], fn: () => Promise<T>): Promise<T> {
    for (const n of notes) this.reserved.add(n.nf);
    try { return await fn(); } finally { for (const n of notes) this.reserved.delete(n.nf); for (const w of [...this.waiters]) w(); }
  }
  balance(currency: string): number { return this.unspent(currency).reduce((s, n) => s + n.value, 0); }

  /** An operation's copy for the auditors (if the network has them): only k of them together can open it, by warrant. */
  private tagKeys = new Map<string, TagKey[]>();
  /** Where to get the tag keys from a jurisdiction's auditors; by default, a request to each auditor at its url (spec 11 §Search by person). */
  tagKeySource: ((j: Jurisdiction, sets: number[]) => Promise<TagKey[]>) | null = null;
  /** The wallet owner's own jurisdiction (by passport): every operation is copied for it too (spec 11 §Jurisdictions). */
  jurisdiction: string | null = null;
  private async tagOf(j: Jurisdiction): Promise<AuditTag> {
    // an auditor has changed its keys — its tag key is new too
    const sets = j.members.map(m => networkSetOf(m.did));
    let keys = this.tagKeys.get(j.code);
    if (!keys || keys.some((x, i) => x.set !== sets[i])) this.tagKeys.set(j.code, keys = await (this.tagKeySource ?? fetchTagKeys(this.keys))(j, sets));
    return makeAuditTag(keys, j.k);
  }
  /** Audit copies: the jurisdictions of the operation's currency and one's own; each for its own auditors. */
  private async auditOf(p: AuditPayload): Promise<{ audit?: Record<string, AuditSealed>; audit_tag?: Record<string, AuditTag> }> {
    // one-time wallet: for the auditors this is the owner's operation — their did and their tag for search by person
    if (this.of) return this.of.auditOf({ ...p, by: this.of.keys.did });
    const a = this.audit;
    if (!a) return {};
    const js = a.jurisdictions.filter(j => j.currencies.includes(p.currency) || j.code === this.jurisdiction);
    if (!js.length) throw new Error(`no jurisdiction for the currency ${p.currency}: there is nobody to make an audit copy for`);
    const context = auditContext(auditCms(p));
    const audit: Record<string, AuditSealed> = {}, audit_tag: Record<string, AuditTag> = {};
    // the tag first: an auditor's answer also carries its present key set, which the copy is sealed for
    for (const j of js) { audit_tag[j.code] = await this.tagOf(j); audit[j.code] = await sealForAudit(p as unknown as Json, j.members.map(m => m.did), j.k, context); }
    return { audit, audit_tag };
  }

  // ---------- building an operation ----------
  /**
   * Prove a ready operation: the body is fully assembled (encrypted notes, audit copy), the proof is bound
   * to it and to the sender (proofBinding).
   */
  private async proven(n: CircuitName, type: TxType, signer: KeyPair, witness: Record<string, unknown>, publicOf: (binding: string) => string[], body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.client) throw new Error('the wallet is not connected');
    const binding = proofBinding({ chain: this.client.chain, from: signer.did, type, body: body as Json });
    return { ...body, proof: await proveWith(n, { ...witness, binding }, publicOf(binding)) };
  }

  /** A wallet operation: the body and the key to sign it with (for shielded spends, a one-time key if the passport is enrolled in the list). */
  private async build(type: TxType, o: { inputs: OwnNote[]; outs: { to: ShieldedAddress; value: number; rho?: string }[]; currency: string; pubIn: number; pubOut: number; pubAsset: bigint; /** to the purse that replaces this one */ move?: boolean; purse?: { rule: number; limit?: PurseLimit | null; votes: PurseVote[] } }, extra: Record<string, unknown> = {}): Promise<{ body: Record<string, unknown>; signer: KeyPair; anon: boolean; outs: MadeNote[] }> {
    if (!this.client) throw new Error('the wallet is not connected');
    // shielded spends go without the sender's name if the passport is enrolled in the list (issuance and top-up are open by nature)
    const anon = this.anonymous && (type === 'shield.transfer' || type === 'shield.withdraw' || type === 'shield.redeem');
    const signer = anon ? generateKeyPair() : this.client.keys;
    const asset = assetField(o.currency);
    const ins = [...o.inputs];
    while (ins.length < 2) ins.push({ value: 0, currency: o.currency, rho: rand(), cm: 0n, index: 0, nf: '', spent: false });
    const outs = [...o.outs];
    while (outs.length < 2) outs.push({ to: this.address, value: 0 });
    // the root is over all the leaves the wallet has seen; the network remembers every root it has had
    const { root, path: pathOf } = await this.pathsOf(ins);
    const inData = ins.map(n => {
      const cm = noteCommitment(BigInt(n.value), asset, this.owner, n.rho);
      return { cm, nf: this.nfOf(cm), path: pathOf(n), index: n.value ? n.index : 0 };
    });
    const nfs: [string, string] = [hex(inData[0]!.nf), hex(inData[1]!.nf)];
    const whole = this.purse && !o.purse;                                    // a merge or a move of a purse's own notes
    const outData = outs.map((x, i) => { const rho = this.purse && i === (whole ? 0 : 1) ? purseRho(this.sk, nfs) : x.rho ? unhex(x.rho) : rand(); return { ...x, rho, cm: noteCommitment(BigInt(x.value), asset, unhex(x.to.owner), rho) }; });
    const made: MadeNote[] = outData.map(x => ({ owner: x.to.owner, value: x.value, currency: o.currency, rho: x.rho }));
    const pub: PublicInputs = { root: hex(root), nf: [hex(inData[0]!.nf), hex(inData[1]!.nf)], cm: [hex(outData[0]!.cm), hex(outData[1]!.cm)],
      pub_in: o.pubIn, pub_out: o.pubOut, asset: hex(o.pubAsset) };
    const witness = {
      sk: hex(this.sk), will: this.will ?? hex(0n), asset: hex(asset),
      in_value: ins.map(n => String(n.value)), in_rho: ins.map(n => hex(n.rho)), in_index: inData.map(d => String(d.index)), in_path: inData.map(d => d.path.map(hex)),
      out_value: outs.map(x => String(x.value)), out_owner: outs.map(x => x.to.owner), out_rho: outData.map(x => hex(x.rho)),
      root: pub.root, nf: pub.nf, cm: pub.cm, pub_in: String(o.pubIn), pub_out: String(o.pubOut), pub_asset: pub.asset,
    };
    const notes = await Promise.all(outData.map(x => encryptNote({ value: x.value, currency: o.currency, rho: hex(x.rho), owner: x.to.owner }, x.to)));
    const audit = await this.auditOf({ v: 0, kind: 'pool', by: this.keys.did, currency: o.currency, pub_in: o.pubIn, pub_out: o.pubOut,
      outs: outData.map(x => ({ to: x.to.did, owner: x.to.owner, value: x.value, rho: hex(x.rho) })) });
    if (this.purse) {
      if (type !== 'shield.transfer' || outs[1]!.to.owner !== hex(this.owner)) throw new Error('a joint purse only pays to an address or into a deal');
      const { in_value, in_rho, in_index, in_path, out_value, out_rho, root: r0, nf, cm, sk, asset: a0 } = witness;
      const limit = o.purse ? purseLimitCm(o.purse.limit) : hex(o.move ? PURSE_MOVE : PURSE_MERGE), to = o.move ? outs[0]!.to.owner : hex(0n), seen = purseSeen(outs[whole ? 0 : 1]!.value, this.sk, nfs);
      const votes = o.purse ? o.purse.votes : [this.purse.merge(o.move ? purseAct.move(pub.cm[0]) : purseAct.pay(pub.cm[0], true))];
      const w = { sk, asset: a0, in_value, in_rho, in_index, in_path, out_value, out_owner: outs[0]!.to.owner, out_rho, limit_max: String(o.purse?.limit?.max ?? 0), limit_salt: o.purse?.limit?.salt ?? hex(0n), root: r0, nf, cm, purse: hex(escrowField(this.purse.id)), limit, to, seen };
      return { body: await this.proven('pursepay', type, signer, w, b => pursePayPublic(pub, this.purse!.id, limit, to, seen, b), { ...extra, inputs: pub, notes, ...audit, purse: { id: this.purse.id, rule: o.purse ? o.purse.rule : o.move ? 'move' : 'merge', limit, votes, seen, ...(o.move ? { to } : {}) } }), signer, anon, outs: made };
    }
    return { body: await this.proven('transfer', type, signer, witness, b => transferPublic(pub, b), { ...extra, inputs: pub, notes, ...audit }), signer, anon, outs: made };
  }

  private async submit(type: TxType, tx: { body: Record<string, unknown>; signer: KeyPair; anon: boolean; outs: MadeNote[] }, spentNfs: string[]): Promise<TxResult & { slips: NoteSlip[] }> {
    if (!this.client) throw new Error('the wallet is not connected');
    const r = tx.anon ? await this.client.sendTx(await this.rateLimited(type, tx.body, tx.signer)) : await this.client.send(type, tx.body as unknown as Json);
    const slips = this.made(r, tx.outs);
    if (r.ok) await this.until(() => spentNfs.every(nf => this.spent.has(nf)));
    else if (this.light && /already spent/.test(r.error ?? '')) await this.lookSpent(spentNfs.map(nf => ({ nf })));
    return { ...r, slips };
  }

  /** Pick up to two notes for an amount; if two are not enough, merge one's own notes first. */
  private async pick(amount: number, currency: string): Promise<OwnNote[]> {
    for (;;) {
      // the change from the last spend may have come in the same block and still be being processed — wait until what has arrived is processed
      await this.queue;
      const u = this.unspent(currency);
      if (u.reduce((s, n) => s + n.value, 0) < amount) {
        // part of the money is in notes held by operations in progress: their result will bring change or release the notes — wait for it (on the event)
        const all = [...this.notes.values()].filter(n => !n.spent && n.currency === currency).reduce((s, n) => s + n.value, 0);
        if (all < amount) throw new Error(`insufficient funds in the shielded wallet: ${currency}`);
        await new Promise<void>(r => { const w = () => { this.waiters.delete(w); r(); }; this.waiters.add(w); });
        continue;
      }
      // hold them at once, in the same tick: a parallel operation will not take the same notes
      if (u[0]!.value >= amount) { this.reserved.add(u[0]!.nf); return [u[0]!]; }
      if (u[0]!.value + u[1]!.value >= amount) { this.reserved.add(u[0]!.nf); this.reserved.add(u[1]!.nf); return [u[0]!, u[1]!]; }
      const [a, b] = [u[0]!, u[1]!];
      this.reserved.add(a.nf); this.reserved.add(b.nf);
      const r = await this.withReserved([a, b], async () => {
        const tx = await this.build('shield.transfer', { inputs: [a, b], outs: [{ to: this.address, value: a.value + b.value }], currency, pubIn: 0, pubOut: 0, pubAsset: 0n });
        return this.submit('shield.transfer', tx, [a.nf, b.nf]);
      });
      if (!r.ok) throw new Error(`merging notes: ${r.error}`);
    }
  }

  /** Shielded transfer: the amount, sender and recipient are visible to nobody but the parties. */
  /** cm — the hash of the recipient's note: with it they and we can tell which payment this was. purse — from a joint purse: the rule and the votes. */
  async send(to: ShieldedAddress, amount: number, currency: string, purse?: PurseCall, /** the note's randomness, if the note must be known before it is sent */ fixed?: string): Promise<TxResult & { cm: string; /** what to tell the recipient */ slip?: NoteSlip }> {
    if (this.purse && !purse) throw new Error('a joint purse pays by a rule and votes');
    const pay: PayOpening = { to, value: amount, currency, rho: fixed ?? purse?.rho ?? hex(rand()) }, cm = payCm(pay);
    const votes = purse ? await purse.ask(purseAct.pay(cm), { pay }) : [];
    const r = await this.again(async () => {
      const ins = await this.pick(amount, currency);
      return this.withReserved(ins, async () => {
        const change = ins.reduce((s, n) => s + n.value, 0) - amount;
        const tx = await this.build('shield.transfer', { inputs: ins, outs: [{ to, value: amount, rho: pay.rho }, { to: this.address, value: change }], currency, pubIn: 0, pubOut: 0, pubAsset: 0n, ...(purse ? { purse: { rule: purse.rule, limit: purse.limit ?? null, votes } } : {}) });
        return this.submit('shield.transfer', tx, ins.map(n => n.nf));
      });
    });
    const { slips, ...rest } = r, slip = slips.find(x => x.cm === cm);
    return { ...rest, cm, ...(slip ? { slip } : {}) };
  }
  /** Another member of the purse may have spent the same notes a moment earlier: the votes are not for notes, so take others and go on. */
  private async again<T extends TxResult>(fn: () => Promise<T>): Promise<T> {
    for (let k = 0; ; k++) {
      const r = await fn();
      if (r.ok || (!this.purse && !this.light) || k >= 3 || !/already spent/.test(r.error ?? '')) return r;
      await this.queue;
    }
  }

  /** Move everything the wallet holds to another address (of a newer key set): whoever stole this wallet's key finds nothing. */
  async sweep(to: ShieldedAddress): Promise<TxResult[]> {
    const out: TxResult[] = [];
    for (const currency of Object.keys(this.balances())) while (this.balance(currency) > 0) {
      const amount = this.unspent(currency).slice(0, 2).reduce((s, n) => s + n.value, 0);
      const r = await this.send(to, amount, currency);
      out.push(r);
      if (!r.ok) throw new Error(`the wallet has not been moved whole: ${r.error}`);
      await this.flush();
    }
    return out;
  }

  /** From an open account to a shielded wallet. */
  async deposit(amount: number, currency: string): Promise<TxResult> {
    const tx = await this.build('shield.deposit', { inputs: [], outs: [{ to: this.address, value: amount }], currency, pubIn: amount, pubOut: 0, pubAsset: assetField(currency) }, { currency, amount });
    return this.submit('shield.deposit', tx, []);
  }

  /** From a shielded wallet to an open account (one's own or someone else's). */
  async withdraw(to: Did, amount: number, currency: string): Promise<TxResult> {
    const ins = await this.pick(amount, currency);
    return this.withReserved(ins, () => this.withdrawWith(ins, to, amount, currency));
  }
  private async withdrawWith(ins: OwnNote[], to: Did, amount: number, currency: string): Promise<TxResult> {
    const change = ins.reduce((s, n) => s + n.value, 0) - amount;
    const tx = await this.build('shield.withdraw', { inputs: ins, outs: [{ to: this.address, value: change }], currency, pubIn: 0, pubOut: amount, pubAsset: assetField(currency) }, { currency, amount, to });
    return this.submit('shield.withdraw', tx, ins.map(n => n.nf));
  }

  /**
   * Redeem at an issuer. The holder is not named on the network; they present secret to the issuer outside the network:
   * claim = sha256(secret ‖ holder's did): the secret is good only in the hands of the holder it was made for, and the network does not see who that is.
   */
  async redeem(issuer: Did, amount: number, currency: string, holder: Did): Promise<TxResult & { secret: string; claim: string }> {
    const ins = await this.pick(amount, currency);
    return this.withReserved(ins, () => this.redeemWith(ins, issuer, amount, currency, holder));
  }
  private async redeemWith(ins: OwnNote[], issuer: Did, amount: number, currency: string, holder: Did): Promise<TxResult & { secret: string; claim: string }> {
    const change = ins.reduce((s, n) => s + n.value, 0) - amount;
    const secretBytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = Buffer.from(secretBytes).toString('hex'), claim = redemptionClaim(secretBytes, holder);
    const tx = await this.build('shield.redeem', { inputs: ins, outs: [{ to: this.address, value: change }], currency, pubIn: 0, pubOut: amount, pubAsset: assetField(currency) }, { currency, amount, issuer, claim });
    const r = await this.submit('shield.redeem', tx, ins.map(n => n.nf));
    return { ...r, secret, claim };
  }

  /** The issuer issues money straight to the recipient's shielded wallet: the amount is open, the recipient is not. */
  async mintTo(to: ShieldedAddress, amount: number, currency: string): Promise<TxResult & { slip?: NoteSlip }> {
    const tx = await this.build('shield.mint', { inputs: [], outs: [{ to, value: amount }], currency, pubIn: amount, pubOut: 0, pubAsset: assetField(currency) }, { currency, amount });
    const { slips, ...r } = await this.submit('shield.mint', tx, []);
    return { ...r, ...(slips[0] ? { slip: slips[0] } : {}) };
  }

  // ---------- shielded escrow ----------
  /** Lock lines: the common part of the payer's lock and a party's deposit. */
  private async lockLines(signer: KeyPair, type: 'shield.escrow.open' | 'shield.escrow.deposit', extra: Record<string, unknown>,
    o: { escrow: string; currency: string; lines: (LineTo & { payout: number })[]; min?: number; cond?: { min: number; salt: string }; seal?: boolean; purse?: PurseCall; /** another set of lines for the same payouts: their blinds must differ */ again?: number }): Promise<TxResult & { openings: LineOpening[] }> {
    if (!o.lines.length || o.lines.length > 4) throw new Error('from 1 to 4 lines');
    if (this.purse && !o.purse) throw new Error('a joint purse pays by a rule and votes');
    const total = o.lines.reduce((s, l) => s + l.cap, 0), asset = assetField(o.currency), esc = escrowField(o.escrow);
    const lines = [...o.lines]; while (lines.length < 4) lines.push({ payout: 99, cap: 0, to: this.address });
    const blinds = lines.map((l, k) => this.purse ? rand() : lineBlind(this.nk, esc, l.payout, k + (o.again ?? 0)));
    const lineCm = lines.map((l, i) => lineCommitment(BigInt(l.cap), asset, esc, l.payout, unhex(l.to.owner), this.owner, blinds[i]!));
    const openings: LineOpening[] = o.lines.map((l, i) => ({ escrow: o.escrow, index: l.payout, cap: l.cap, currency: o.currency, blind: hex(blinds[i]!), recipient: { did: l.to.did, owner: l.to.owner }, payer: this.short, cm: hex(lineCm[i]!), ...(l.tax ? { tax: l.tax } : {}) }));
    const votes = o.purse ? await o.purse.ask(purseAct.lock({ escrow: o.escrow, ...extra, line_cm: lineCm.map(hex), line_index: lines.map(l => l.payout) }), { lines: openings }) : [];
    return this.again(async () => {
      const picked = await this.pick(total, o.currency);
      return this.withReserved(picked, () => this.lockWith(picked, signer, type, extra, o, { lines, blinds, lineCm, openings, votes }));
    });
  }
  private async lockWith(picked: OwnNote[], signer: KeyPair, type: 'shield.escrow.open' | 'shield.escrow.deposit', extra: Record<string, unknown>,
    o: { escrow: string; currency: string; lines: (LineTo & { payout: number })[]; min?: number; cond?: { min: number; salt: string }; seal?: boolean; purse?: PurseCall },
    { lines, blinds, lineCm, openings, votes }: { lines: (LineTo & { payout: number })[]; blinds: bigint[]; lineCm: bigint[]; openings: LineOpening[]; votes: PurseVote[] }): Promise<TxResult & { openings: LineOpening[] }> {
    const total = o.lines.reduce((s, l) => s + l.cap, 0);
    const ins = [...picked];
    const asset = assetField(o.currency), esc = escrowField(o.escrow);
    while (ins.length < 2) ins.push({ value: 0, currency: o.currency, rho: rand(), cm: 0n, index: 0, nf: '', spent: false });
    const { root, path: pathOf } = await this.pathsOf(ins);
    const inData = ins.map(n => { const cm = noteCommitment(BigInt(n.value), asset, this.owner, n.rho); return { cm, nf: this.nfOf(cm), path: pathOf(n), index: n.value ? n.index : 0 }; });
    const change = ins.reduce((s, n) => s + n.value, 0) - total, nfs: [string, string] = [hex(inData[0]!.nf), hex(inData[1]!.nf)], changeRho = this.purse ? purseRho(this.sk, nfs) : rand();
    const pub: LockInputs = { root: hex(root), nf: [hex(inData[0]!.nf), hex(inData[1]!.nf)], cm_change: hex(noteCommitment(BigInt(change), asset, this.owner, changeRho)),
      line_cm: lineCm.map(hex) as LockInputs['line_cm'], escrow: hex(esc), line_index: lines.map(l => l.payout) as LockInputs['line_index'], total_min: o.min ?? 0,
      cond: hex(o.cond ? condCommitment(BigInt(o.cond.min), asset, unhex(o.cond.salt)) : 0n) };
    const witness = {
      sk: hex(this.sk), ...(this.purse ? {} : { will: this.will ?? hex(0n) }), asset: hex(asset), in_value: ins.map(n => String(n.value)), in_rho: ins.map(n => hex(n.rho)), in_index: inData.map(d => String(d.index)), in_path: inData.map(d => d.path.map(hex)),
      change_value: String(change), change_rho: hex(changeRho), line_cap: lines.map(l => String(l.cap)), line_owner: lines.map(l => l.to.owner), line_blind: blinds.map(hex),
      cond_min: String(o.cond?.min ?? 0), cond_salt: o.cond?.salt ?? hex(0n),
      root: pub.root, nf: pub.nf, cm_change: pub.cm_change, line_cm: pub.line_cm, escrow: pub.escrow, line_index: pub.line_index.map(String), total_min: String(pub.total_min), cond: pub.cond,
    };
    const notes = [await encryptNote({ value: change, currency: o.currency, rho: hex(changeRho), owner: hex(this.owner) }, this.address)];
    // the opening of each line goes to the recipient, encrypted without their name
    // seal: false — openings are not sent to the recipients now (they will be passed on later, for example, when a bid is revealed)
    const sealedOpenings = o.seal === false ? openings.map(() => null) : await Promise.all(openings.map(op => encryptFor(op, op.recipient.did)));
    const copies = o.seal === false || !o.lines.some(l => l.copy) ? null : await Promise.all(openings.map((op, i) => o.lines[i]!.copy ? encryptFor(op, o.lines[i]!.copy!) : null));
    const audit = await this.auditOf({ v: 0, kind: 'lock', by: this.keys.did, owner: hex(this.owner), currency: o.currency, escrow: o.escrow, change: { value: change, rho: hex(changeRho) },
      lines: o.lines.map((l, i) => ({ to: l.to.did, owner: l.to.owner, cap: l.cap, index: l.payout, blind: hex(blinds[i]!) })) });
    const ready = { ...extra, escrow: o.escrow, inputs: pub, notes, openings: sealedOpenings, ...(copies ? { copies } : {}), ...audit };
    const purse = this.purse && o.purse ? { id: this.purse.id, rule: o.purse.rule, limit: purseLimitCm(o.purse.limit), votes, seen: purseSeen(change, this.sk, nfs) } : null;
    const txBody = purse
      ? await this.proven('purselock', type, signer, { ...witness, limit_max: String(o.purse!.limit?.max ?? 0), limit_salt: o.purse!.limit?.salt ?? hex(0n), purse: hex(escrowField(purse.id)), limit: purse.limit, seen: purse.seen }, b => purseLockPublic(pub, purse.id, purse.limit, purse.seen, b), { ...ready, purse })
      : await this.proven('lock', type, signer, witness, b => lockPublic(pub, b), ready);
    // signed with the deal's one-time key; the payer's lock also carries a limit proof by passport
    if (!this.client) throw new Error('the wallet is not connected');
    const r = type === 'shield.escrow.open' && this.anonymous ? await this.client.sendTx(await this.rateLimited(type, txBody, signer))
      : await this.client.sendTx(signTx(signer, { chain: this.client.chain, type, body: txBody as unknown as Json }));
    this.made(r, [{ owner: hex(this.owner), value: change, currency: o.currency, rho: changeRho }]);
    if (r.ok) await this.until(() => ins.filter(n => n.value).every(n => this.spent.has(n.nf)));
    else if (this.light && /already spent/.test(r.error ?? '')) await this.lookSpent(ins);
    return { ...r, openings };
  }

  /**
   * Lock money in shielded escrow. The operation is signed with the payer's one-time key
   * (client is connected with it). The lines are for the payouts the payer backs (lines[i] is the i-th payout
   * among them, in plan order). Returns the lines' openings — the recipients get them.
   */
  async lockEscrow(signer: KeyPair, o: { escrow: string; plan: PlanPublic; keys: Record<string, Did>; currency: string; lines: LineTo[]; cond?: { min: number; salt: string }; seal?: boolean; purse?: PurseCall }): Promise<TxResult & { openings: LineOpening[] }> {
    const mine = o.plan.payouts.map((po, i) => ({ po, i })).filter(x => !x.po.from_deposit && !x.po.from_deposits).map(x => x.i);
    if (mine.length !== o.lines.length) throw new Error('there must be as many lines as the payer has payouts');
    o.lines.forEach((l, k) => { const want = o.plan.payouts[mine[k]!]!.tax; if (want !== undefined && !taxTermsFit(l.tax, want)) throw new Error(`line ${k}: the payout is taxable, the terms of tax are not those of the plan`); });
    return this.lockLines(signer, 'shield.escrow.open', { plan: o.plan, keys: o.keys }, { escrow: o.escrow, currency: o.currency, lines: o.lines.map((l, k) => ({ ...l, payout: mine[k]! })), ...(o.cond ? { cond: o.cond } : {}), ...(o.seal === false ? { seal: false } : {}), ...(o.purse ? { purse: o.purse } : {}) });
  }

  /** Make a role's deposit: lines for the payouts it backs (arbiter's fee, insurance premium, cover). */
  /** cond — the hidden deposit condition from the plan (the amount is at least, currency, salt): the proof shows that the deposit meets it. */
  /** appeal — the line is the fee for an appeal against the ruling (ADR 0164). */
  depositEscrow(signer: KeyPair, o: { escrow: string; role: string; currency: string; lines: (LineTo & { payout: number })[]; cond?: { min: number; salt: string }; purse?: PurseCall; appeal?: boolean }) {
    return this.lockLines(signer, 'shield.escrow.deposit', { role: o.role, ...(o.appeal ? { appeal: true } : {}) }, { ...(o.appeal ? { again: 5 } : {}), escrow: o.escrow, currency: o.currency, lines: o.lines, min: o.lines.reduce((s, l) => s + l.cap, 0), ...(o.cond ? { cond: o.cond } : {}), ...(o.purse ? { purse: o.purse } : {}) });
  }

  /**
   * Move a line we put in into another deal (ADR 0094): up to four destination lines (open the deal with
   * a plan and keys, or make a role's deposit), the remainder is a line in the source deal. signer — the role key in the destination deal.
   */
  async moveLine(signer: KeyPair, o: { from: { escrow: string; line: number; opening: LineOpening }; to: { escrow: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string };
    lines: (LineTo & { payout: number })[]; cond?: { min: number; salt: string } }): Promise<TxResult & { openings: LineOpening[]; rem: LineOpening }> {
    if (!this.client) throw new Error('the wallet is not connected');
    if (!o.lines.length || o.lines.length > 4) throw new Error('from 1 to 4 lines');
    const op = o.from.opening;
    if (op.payer.owner !== hex(this.owner)) throw new Error('a line can be moved only by whoever put it in');
    if (this.purse) throw new Error('a joint purse\'s line cannot be moved: the network would not see the votes');
    const moved = o.lines.reduce((s, l) => s + l.cap, 0);
    if (moved > op.cap) throw new Error(`the line holds ${op.cap}, cannot move ${moved}`);
    const asset = assetField(op.currency), esc = escrowField(o.to.escrow), srcEsc = escrowField(op.escrow);
    const lines = [...o.lines]; while (lines.length < 4) lines.push({ payout: 99, cap: 0, to: this.address });
    const blinds = lines.map((l, k) => lineBlind(this.nk, esc, l.payout, k)), remBlind = lineBlind(this.nk, srcEsc, op.index, 4), rem = op.cap - moved;
    const lineCm = lines.map((l, i) => lineCommitment(BigInt(l.cap), asset, esc, l.payout, unhex(l.to.owner), this.owner, blinds[i]!));
    const remCm = lineCommitment(BigInt(rem), asset, srcEsc, op.index, unhex(op.recipient.owner), this.owner, remBlind);
    const pub: MoveInputs = { src_escrow: hex(srcEsc), src_index: op.index, src_line_cm: op.cm, rem_cm: hex(remCm), escrow: hex(esc), line_cm: lineCm.map(hex) as MoveInputs['line_cm'],
      line_index: lines.map(l => l.payout) as MoveInputs['line_index'], total_min: moved, cond: hex(o.cond ? condCommitment(BigInt(o.cond.min), asset, unhex(o.cond.salt)) : 0n) };
    const witness = {
      sk: hex(this.sk), will: this.will ?? hex(0n), asset: hex(asset), cap: String(op.cap), recipient: op.recipient.owner, blind: op.blind, rem_blind: hex(remBlind),
      line_cap: lines.map(l => String(l.cap)), line_owner: lines.map(l => l.to.owner), line_blind: blinds.map(hex), cond_min: String(o.cond?.min ?? 0), cond_salt: o.cond?.salt ?? hex(0n),
      src_escrow: pub.src_escrow, src_index: String(pub.src_index), src_line_cm: pub.src_line_cm, rem_cm: pub.rem_cm, escrow: pub.escrow, line_cm: pub.line_cm,
      line_index: pub.line_index.map(String), total_min: String(pub.total_min), cond: pub.cond,
    };
    const openings: LineOpening[] = o.lines.map((l, i) => ({ escrow: o.to.escrow, index: l.payout, cap: l.cap, currency: op.currency, blind: hex(blinds[i]!), recipient: { did: l.to.did, owner: l.to.owner }, payer: this.short, cm: hex(lineCm[i]!), ...(l.tax ? { tax: l.tax } : {}) }));
    const remOp: LineOpening = { escrow: op.escrow, index: op.index, cap: rem, currency: op.currency, blind: hex(remBlind), recipient: op.recipient, payer: this.short, cm: hex(remCm), ...(op.tax ? { tax: op.tax } : {}) };
    const audit = await this.auditOf({ v: 0, kind: 'move', by: this.keys.did, owner: hex(this.owner), currency: op.currency, escrow: o.to.escrow, from: { escrow: op.escrow, cm: op.cm },
      rem: { to: op.recipient.did, owner: op.recipient.owner, cap: rem, index: op.index, blind: hex(remBlind) }, lines: o.lines.map((l, i) => ({ to: l.to.did, owner: l.to.owner, cap: l.cap, index: l.payout, blind: hex(blinds[i]!) })) });
    const body = await this.proven('move', 'shield.escrow.move', signer, witness, b => movePublic(pub, b), { from: { escrow: op.escrow, line: o.from.line }, escrow: o.to.escrow, ...(o.to.plan ? { plan: o.to.plan, keys: o.to.keys } : { role: o.to.role }), inputs: pub,
      openings: await Promise.all(openings.map(x => encryptFor(x, x.recipient.did))), rem_opening: await encryptFor(remOp, remOp.recipient.did), ...audit });
    const r = await this.client.sendTx(signTx(signer, { chain: this.client.chain, type: 'shield.escrow.move', body: body as unknown as Json }));
    return { ...r, openings, rem: remOp };
  }

  /**
   * Spending by power of attorney (ADR 0097): we are the recipient of a line whose payout allows spending by the recipient
   * (`move.delegate`); we move it into the destination deal as a payer does in a line move. The money stays
   * the payer's: the destination lines and the remainder are theirs (a refund comes to them); the openings go to the recipients and to them.
   */
  async spendLine(signer: KeyPair, o: { from: { escrow: string; line: number; opening: LineOpening }; to: { escrow: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string };
    lines: (LineTo & { payout: number })[]; cond?: { min: number; salt: string } }): Promise<TxResult & { openings: LineOpening[]; rem: LineOpening }> {
    if (!this.client) throw new Error('the wallet is not connected');
    if (!o.lines.length || o.lines.length > 4) throw new Error('from 1 to 4 lines');
    const op = o.from.opening;
    if (op.recipient.owner !== hex(this.owner)) throw new Error('a line can be spent only by its recipient');
    const moved = o.lines.reduce((s, l) => s + l.cap, 0);
    if (moved > op.cap) throw new Error(`the line holds ${op.cap}, cannot spend ${moved}`);
    const owner = unhex(op.payer.owner);
    const asset = assetField(op.currency), esc = escrowField(o.to.escrow), srcEsc = escrowField(op.escrow);
    const lines = [...o.lines]; while (lines.length < 4) lines.push({ payout: 99, cap: 0, to: this.address });
    const blinds = lines.map(() => rand()), remBlind = rand(), rem = op.cap - moved;
    const lineCm = lines.map((l, i) => lineCommitment(BigInt(l.cap), asset, esc, l.payout, unhex(l.to.owner), owner, blinds[i]!));
    const remCm = lineCommitment(BigInt(rem), asset, srcEsc, op.index, unhex(op.recipient.owner), owner, remBlind);
    const pub: MoveInputs = { src_escrow: hex(srcEsc), src_index: op.index, src_line_cm: op.cm, rem_cm: hex(remCm), escrow: hex(esc), line_cm: lineCm.map(hex) as MoveInputs['line_cm'],
      line_index: lines.map(l => l.payout) as MoveInputs['line_index'], total_min: moved, cond: hex(o.cond ? condCommitment(BigInt(o.cond.min), asset, unhex(o.cond.salt)) : 0n) };
    const witness = {
      sk: hex(this.sk), will: this.will ?? hex(0n), owner: op.payer.owner, asset: hex(asset), cap: String(op.cap), recipient: op.recipient.owner, blind: op.blind, rem_blind: hex(remBlind),
      line_cap: lines.map(l => String(l.cap)), line_owner: lines.map(l => l.to.owner), line_blind: blinds.map(hex), cond_min: String(o.cond?.min ?? 0), cond_salt: o.cond?.salt ?? hex(0n),
      src_escrow: pub.src_escrow, src_index: String(pub.src_index), src_line_cm: pub.src_line_cm, rem_cm: pub.rem_cm, escrow: pub.escrow, line_cm: pub.line_cm,
      line_index: pub.line_index.map(String), total_min: String(pub.total_min), cond: pub.cond,
    };
    const openings: LineOpening[] = o.lines.map((l, i) => ({ escrow: o.to.escrow, index: l.payout, cap: l.cap, currency: op.currency, blind: hex(blinds[i]!), recipient: { did: l.to.did, owner: l.to.owner }, payer: op.payer, cm: hex(lineCm[i]!), ...(l.tax ? { tax: l.tax } : {}) }));
    const remOp: LineOpening = { escrow: op.escrow, index: op.index, cap: rem, currency: op.currency, blind: hex(remBlind), recipient: op.recipient, payer: op.payer, cm: hex(remCm), ...(op.tax ? { tax: op.tax } : {}) };
    const audit = await this.auditOf({ v: 0, kind: 'spend', by: this.keys.did, owner: op.payer.owner, currency: op.currency, escrow: o.to.escrow, from: { escrow: op.escrow, cm: op.cm },
      rem: { to: op.recipient.did, owner: op.recipient.owner, cap: rem, index: op.index, blind: hex(remBlind) }, lines: o.lines.map((l, i) => ({ to: l.to.did, owner: l.to.owner, cap: l.cap, index: l.payout, blind: hex(blinds[i]!) })) });
    const body = await this.proven('spend', 'shield.escrow.spend', signer, witness, b => movePublic(pub, b), { from: { escrow: op.escrow, line: o.from.line }, escrow: o.to.escrow, ...(o.to.plan ? { plan: o.to.plan, keys: o.to.keys } : { role: o.to.role }), inputs: pub,
      openings: await Promise.all(openings.map(x => encryptFor(x, x.recipient.did))), rem_opening: await encryptFor(remOp, remOp.recipient.did),
      copies: await Promise.all(openings.map(x => encryptFor(x, op.payer.did))), rem_copy: await encryptFor(remOp, op.payer.did), ...audit });
    const r = await this.client.sendTx(signTx(signer, { chain: this.client.chain, type: 'shield.escrow.spend', body: body as unknown as Json }));
    return { ...r, openings, rem: remOp };
  }

  /**
   * Hidden move (ADR 0095): a line that a fact of the source deal has turned into a leaf of the note tree is moved into
   * the destination deal (to: the terms and salt from the fact; to open it — the plan and keys, or a role's deposit) without naming the source
   * deal. back — after the deadline: everything as a note to oneself (the destination need not be known: to = null, the hash is from the leaf). The remainder is a note to oneself.
   */
  async moveHidden(signer: KeyPair, o: { opening: LineOpening; leaf: { index: number; until: number; commit: string }; to: { escrow: string; terms: string; salt: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string } | null;
    lines: (LineTo & { payout: number })[]; cond?: { min: number; salt: string }; back?: boolean }): Promise<TxResult & { openings: LineOpening[] }> {
    if (!this.client) throw new Error('the wallet is not connected');
    const op = o.opening;
    if (op.payer.owner !== hex(this.owner)) throw new Error('a line can be moved only by whoever put it in');
    if (this.purse) throw new Error('a joint purse\'s line cannot be moved: the network would not see the votes');
    if (o.back ? o.lines.length || o.to : (!o.lines.length || o.lines.length > 4 || !o.to)) throw new Error(o.back ? 'back: without lines and a destination' : 'from 1 to 4 lines and a destination');
    const to = o.to ?? { escrow: '', terms: '', salt: hex(0n) };
    const moved = o.lines.reduce((s, l) => s + l.cap, 0);
    if (moved > op.cap) throw new Error(`the line holds ${op.cap}, cannot move ${moved}`);
    if (!this.light) await this.until(() => this.leaves[o.leaf.index] !== undefined);
    const asset = assetField(op.currency), esc = o.back ? 0n : escrowField(to.escrow);
    const commit = unhex(o.leaf.commit);
    if (!o.back && moveCommit(to.escrow, to.terms, unhex(to.salt)) !== commit) throw new Error('the destination is not the one behind the fact\'s hash');
    const leaf = moveLeaf(unhex(op.cm), commit, o.leaf.until);
    if (!this.light && this.leaves[o.leaf.index] !== leaf) throw new Error('the leaf in the tree is not this line and this destination');
    const { path, root } = this.light ? await this.light.trees.paths('notes', [{ index: o.leaf.index, leaf }]).then(r => ({ path: r.paths[0]!, root: r.root })) : this.tree.path(o.leaf.index);
    const lines = [...o.lines]; while (lines.length < 4) lines.push({ payout: 99, cap: 0, to: this.address });
    const blinds = lines.map((l, k) => lineBlind(this.nk, esc, l.payout, k)), remRho = rand(), rem = op.cap - moved;
    const lineCm = lines.map((l, i) => lineCommitment(BigInt(l.cap), asset, esc, l.payout, unhex(l.to.owner), this.owner, blinds[i]!));
    const remCm = noteCommitment(BigInt(rem), asset, this.owner, remRho);
    const pub: MoveOutInputs = { root: hex(root), nf: hex(moveNullifier(this.sk, unhex(op.cm))), escrow: hex(esc), terms: hex(o.back ? 0n : escrowField(to.terms)), until: o.leaf.until, back: o.back ? 1 : 0,
      line_cm: lineCm.map(hex) as MoveOutInputs['line_cm'], line_index: lines.map(l => l.payout) as MoveOutInputs['line_index'], total_min: moved,
      cond: hex(o.cond ? condCommitment(BigInt(o.cond.min), asset, unhex(o.cond.salt)) : 0n), rem_cm: hex(remCm) };
    const witness = {
      sk: hex(this.sk), will: this.will ?? hex(0n), asset: hex(asset), cap: String(op.cap), src_escrow: hex(escrowField(op.escrow)), src_index: String(op.index), recipient: op.recipient.owner, blind: op.blind,
      index: String(o.leaf.index), path: path.map(hex), line_cap: lines.map(l => String(l.cap)), line_owner: lines.map(l => l.to.owner), line_blind: blinds.map(hex),
      cond_min: String(o.cond?.min ?? 0), cond_salt: o.cond?.salt ?? hex(0n), rem_rho: hex(remRho), salt: to.salt, commit: hex(commit),
      root: pub.root, nf: pub.nf, escrow: pub.escrow, terms: pub.terms, until: String(pub.until), back: String(pub.back), line_cm: pub.line_cm, line_index: pub.line_index.map(String),
      total_min: String(pub.total_min), cond: pub.cond, rem_cm: pub.rem_cm,
    };
    const openings: LineOpening[] = o.lines.map((l, i) => ({ escrow: to.escrow, index: l.payout, cap: l.cap, currency: op.currency, blind: hex(blinds[i]!), recipient: { did: l.to.did, owner: l.to.owner }, payer: this.short, cm: hex(lineCm[i]!), ...(l.tax ? { tax: l.tax } : {}) }));
    const audit = await this.auditOf({ v: 0, kind: 'moveout', by: this.keys.did, owner: hex(this.owner), currency: op.currency, escrow: o.back ? null : to.escrow, from: { escrow: op.escrow, cm: op.cm },
      change: { value: rem, rho: hex(remRho) }, lines: o.lines.map((l, i) => ({ to: l.to.did, owner: l.to.owner, cap: l.cap, index: l.payout, blind: hex(blinds[i]!) })) });
    const body = await this.proven('moveout', 'shield.move.out', signer, witness, b => moveOutPublic(pub, b), { ...(o.back ? {} : { escrow: to.escrow }), ...(o.back ? {} : to.plan ? { plan: to.plan, keys: to.keys } : to.role !== undefined ? { role: to.role } : {}), inputs: pub,
      openings: await Promise.all(openings.map(x => encryptFor(x, x.recipient.did))), rem_note: await encryptNote({ value: rem, currency: op.currency, rho: hex(remRho), owner: hex(this.owner) }, this.address), ...audit });
    const r = await this.client.sendTx(signTx(signer, { chain: this.client.chain, type: 'shield.move.out', body: body as unknown as Json }));
    this.made(r, [{ owner: hex(this.owner), value: rem, currency: op.currency, rho: remRho }]);
    if (r.ok && rem > 0) await this.until(() => [...this.notes.values()].some(n => n.cm === remCm));
    return { ...r, openings };
  }

  /** The recipient checks before shipping: the opening matches the line on the network — the money really is locked for them. */
  static checkOpening(op: LineOpening, lineCm: string): boolean {
    return hex(lineCommitment(BigInt(op.cap), assetField(op.currency), escrowField(op.escrow), op.index, unhex(op.recipient.owner), unhex(op.payer.owner), unhex(op.blind))) === lineCm;
  }

  /**
   * Claim a line: a payout (mode 0) goes to the recipient, the remainder to the payer; a refund (mode 1) goes entirely to the payer.
   * Whoever has the line's opening can claim it; who gets the money is fixed in the line.
   */
  /** tax — the payout is subject to tax in the deal (ADR 0099): the network's current rate table (/tax); the tax goes to the treasury. */
  async claimLine(signer: KeyPair, o: { opening: LineOpening; line: number; mode: 0 | 1; /** the payout of a role filled by lot */ drawn?: boolean; src?: { value: number; blind: string }; tax?: TaxRate[]; /** payouts[i].tax of the plan */ tax_terms?: string }): Promise<TxResult> {
    if (!this.client) throw new Error('the wallet is not connected');
    const client = this.client;
    const op = o.opening, asset = assetField(op.currency);
    let pay = op.cap;
    if (o.mode === 0 && o.src) pay = Math.min(op.cap, o.src.value);
    if (o.mode === 1) pay = 0;
    const rest = op.cap - pay, rhoPay = o.drawn ? rand() : lineRho(op.blind, op.cm, 1), rhoRest = lineRho(op.blind, op.cm, 2);
    const rate = o.tax?.find(r => r.currency === op.currency);
    // a refund is not taxed, and whoever takes it may not know the terms
    const terms = op.tax ?? (o.mode === 1 ? taxTerms('none') : null);
    if (o.tax && !terms) throw new Error('the payout is taxable: the opening of the line has no terms of tax');
    const tax = o.tax && rate ? taxOf(pay, rate.rates, terms!.parts).reduce((s, p) => s + p.tax, 0) : 0;
    const net = pay - tax;
    const srcCm = o.mode === 0 && o.src ? hex(amountCommitment(BigInt(o.src.value), unhex(o.src.blind))) : hex(0n);
    const pub: ClaimInputs = { escrow: hex(escrowField(op.escrow)), index: op.index, line_cm: op.cm, mode: o.mode, src_cm: srcCm,
      cm_pay: hex(noteCommitment(BigInt(net), asset, unhex(op.recipient.owner), rhoPay)), cm_rest: hex(noteCommitment(BigInt(rest), asset, unhex(op.payer.owner), rhoRest)),
      drawn: o.drawn ? 1 : 0, pay_seen: lineSeen(net, op.blind, op.cm, 1), rest_seen: lineSeen(rest, op.blind, op.cm, 2) };
    const priv = {
      cap: String(op.cap), asset: hex(asset), recipient: op.recipient.owner, payer: op.payer.owner, blind: op.blind,
      src_value: String(o.mode === 0 && o.src ? o.src.value : 0), src_blind: o.mode === 0 && o.src ? o.src.blind : hex(0n), rho_pay: hex(rhoPay), rho_rest: hex(rhoRest),
      escrow: pub.escrow, index: String(op.index), line_cm: pub.line_cm, mode: String(o.mode), src_cm: pub.src_cm, cm_pay: pub.cm_pay, cm_rest: pub.cm_rest, drawn: String(pub.drawn), pay_seen: pub.pay_seen, rest_seen: pub.rest_seen,
    };
    const treasury = rate ? { did: rate.treasury, owner: rate.owner } : null;
    let circuit: CircuitName = 'claim', witness: Record<string, unknown> = priv, publicOf = (b: string) => claimPublic(pub, b), inputs: ClaimInputs | ClaimTaxInputs = pub;
    // the tax note is sealed for the treasury inside the proof (ADR 0134); a currency without a rate — for the first treasury, with a zero
    const sealed = o.tax ? sealTax((rate ?? o.tax[0])?.key ?? taxPair(crypto.getRandomValues(new Uint8Array(32))).pub, op.cm) : null;
    if (o.tax && sealed && terms) {
      const t = taxTable(o.tax), pad = <T>(xs: T[], z: T) => [...xs, ...Array(TAX_PARTS - xs.length).fill(z)] as T[];
      const tp: ClaimTaxInputs = { ...pub, tax_cm: hex(taxCommitment(o.tax)), tax_terms: o.tax_terms ?? taxTermsCm(terms), cm_tax: hex(noteCommitment(BigInt(tax), asset, treasury ? unhex(treasury.owner) : 0n, sealed.rho)), tax_ct: sealed.cm, tax_seen: hex((BigInt(tax) + sealed.mask) % FR) };
      circuit = 'claimtax'; witness = { ...priv, tax_assets: t.assets.map(hex), tax_kinds: t.kinds.map(k => k.map(hex)), tax_bps: t.bps.map(b => b.map(String)), part_kinds: pad(terms.parts.map(p => hex(kindField(p.kind))), hex(0n)), part_shares: pad(terms.parts.map(p => String(p.share)), '0'), part_salt: terms.salt, tax_owners: t.owners.map(hex), tax_keys: t.keys.map(hex), ...sealed.witness, tax_cm: tp.tax_cm, tax_terms: tp.tax_terms, cm_tax: tp.cm_tax, tax_ct: tp.tax_ct, tax_seen: tp.tax_seen }; publicOf = b => claimTaxPublic(tp, b);
      inputs = tp;
    }
    // the payout of a seat: the note is for the drawn one alone — everyone in the deal can read what is encrypted for the seat, and without rho nobody can spend it
    const payee = this.seat ? this.keys.did : op.recipient.did;
    const notes = [await encryptNote({ value: net, currency: op.currency, rho: hex(rhoPay), owner: op.recipient.owner }, this.seat ? payee : this.noteTo(op.recipient)),
      await encryptNote({ value: rest, currency: op.currency, rho: hex(rhoRest), owner: op.payer.owner }, this.noteTo(op.payer))];
    const audit = await this.auditOf({ v: 0, kind: 'claim', by: this.keys.did, currency: op.currency, escrow: op.escrow,
      pay: { to: payee, owner: op.recipient.owner, value: net, rho: hex(rhoPay) }, rest: { to: op.payer.did, owner: op.payer.owner, value: rest, rho: hex(rhoRest) },
      ...(sealed ? { tax: { to: treasury?.did ?? this.keys.did, owner: treasury?.owner ?? hex(0n), value: tax, rho: hex(sealed.rho) }, ...(o.mode === 0 ? { tax_terms: terms! } : {}) } : {}) });
    const body = await this.proven(circuit, 'shield.escrow.claim', signer, witness, publicOf, { escrow: op.escrow, line: o.line, inputs, notes, ...(sealed ? { sealed: sealed.seal } : {}), ...audit });
    const r = await client.sendTx(signTx(signer, { chain: client.chain, type: 'shield.escrow.claim', body: body as unknown as Json }));
    this.made(r, [{ owner: op.recipient.owner, value: net, currency: op.currency, rho: rhoPay }, { owner: op.payer.owner, value: rest, currency: op.currency, rho: rhoRest }]);
    return r;
  }

  // ---------- inheritance (spec 12 §Will, ADR 0133) ----------
  /**
   * An heir's share of the notes left under a will: to — our address named in it. Every call goes on from where the last one stopped and takes what
   * the network has and we have not taken yet. Returns from how many notes. Which notes the owner had spent the network says itself.
   */
  async takeShare(l: WillLetter, seen: EstateNotes, to: ShieldedAddress): Promise<number> {
    if (!this.client) throw new Error('the wallet is not connected');
    let took = 0;
    const client = this.client, view = viewPair(fromB64u(l.view)), nk = unhex(l.nk), owner = addressField(nk, unhex(l.auth), unhex(l.will));
    const add = (o: Brief, value: number, currency: string, rho: bigint) => {
      const cm = noteCommitment(BigInt(value), assetField(currency), owner, rho);
      if (value > 0 && cm === unhex(o.cm)) seen.notes.set(o.cm, { value, currency, rho, cm, index: o.index, nf: hex(nullifierOf(nk, cm)), spent: false });
    };
    for await (const page of client.notes(seen.next, await client.poolSize())) for (const o of page) {
      seen.next = o.index + 1;
      const n = o.note ? await decryptNote(o.note, view) : null;
      try { if (n && n.owner === hex(owner)) { seen.currencies.add(n.currency); add(o, n.value, n.currency, unhex(n.rho)); continue; } } catch { continue; }
      // the rest or a refund of a deal the owner paid for: the note may have been made by the other side
      if (o.seen && 'side' in o.seen && o.seen.side === 2) for (let k = 0; k < 5; k++) {
        const blind = hex(lineBlind(nk, unhex(o.seen.escrow), o.seen.payout, k)), value = lineValue(o.seen.v, blind, o.seen.line, 2);
        if (value) for (const c of seen.currencies) add(o, value, c, lineRho(blind, o.seen.line, 2));
      }
    }
    for (;;) {
      await this.queue;
      const left: OwnNote[] = [];
      for (const n of [...seen.notes.values()]) {
        if (n.spent || shareOf(n.value, l.heirs, l.heir) === 0 || (!this.light && this.leaves[n.index] === undefined)) continue;
        if (this.light ? await client.proven(['nullifier', n.nf]) === true : this.spent.has(n.nf)) {
          // spent by the owner (nothing is recorded) or taken by the heirs named in the mask
          const mask = await client.proven(['will_note', n.nf]) as number | null;
          if (mask === null || mask & (1 << l.heir)) { n.spent = true; continue; }
        }
        left.push(n);
      }
      if (!left.length) return took;
      const four = left.filter(n => n.currency === left[0]!.currency).slice(0, 4), r = await this.takeNotes(l, four, owner, to);
      if (r.ok) { took += four.length; continue; }
      if (!/already (spent|taken)/.test(r.error ?? '')) throw new Error(r.error ?? 'the network did not accept it');
      await this.queue;
    }
  }
  private async takeNotes(l: WillLetter, notes: OwnNote[], owner: bigint, to: ShieldedAddress): Promise<TxResult> {
    const currency = notes[0]!.currency, asset = assetField(currency), heirs = padHeirs(l.heirs), nk = unhex(l.nk);
    const ins = [...notes, ...Array.from({ length: 4 - notes.length }, (): OwnNote => { const rho = rand(), cm = noteCommitment(0n, asset, owner, rho); return { value: 0, currency, rho, cm, index: 0, nf: hex(nullifierOf(nk, cm)), spent: false }; })];
    const { root, path: pathOf } = await this.pathsOf(ins), paths = ins.map(pathOf);
    const value = notes.reduce((s, n) => s + shareOf(n.value, l.heirs, l.heir), 0), rho = rand();
    const pub: TakeInputs = { root: hex(root), nf: ins.map(n => n.nf) as TakeInputs['nf'], will: l.will, terms: willTermsCm(l.heirs, l.salt), heir: l.heir, cm: [hex(noteCommitment(BigInt(value), asset, unhex(to.owner), rho))] };
    const signer = this.anonymous ? generateKeyPair() : this.client!.keys;
    const audit = await this.auditOf({ v: 0, kind: 'pool', by: this.keys.did, currency, pub_in: 0, pub_out: 0, outs: [{ to: to.did, owner: to.owner, value, rho: hex(rho) }] });
    const witness = { nk: l.nk, auth: l.auth, asset: hex(asset), in_value: ins.map(n => String(n.value)), in_rho: ins.map(n => hex(n.rho)), in_index: ins.map(n => String(n.index)), in_path: paths.map(p => p.map(hex)),
      heir_owner: heirs.map(h => h.owner), heir_bp: heirs.map(h => String(h.bp)), salt: l.salt, out_rho: hex(rho), root: pub.root, nf: pub.nf, will: pub.will, terms: pub.terms, heir: String(pub.heir), cm: pub.cm[0] };
    const body = await this.proven('inherit', 'will.take', signer, witness, b => takePublic(pub, b), { inputs: pub, notes: [await encryptNote({ value, currency, rho: hex(rho), owner: to.owner }, to)], ...audit });
    const r = this.anonymous ? await this.client!.sendTx(await this.rateLimited('will.take', body, signer)) : await this.client!.send('will.take', body as unknown as Json);
    this.made(r, [{ owner: to.owner, value, currency, rho }]);
    if (r.ok) { for (const n of notes) n.spent = true; if (!this.light) await this.until(() => notes.every(n => this.spent.has(n.nf))); }
    return r;
  }

  /** Wait until the wallet has processed all the notes already received. */
  flush(): Promise<void> { return this.queue; }

  /** Wait for a condition on the wallet (checked after every new note from the network). */
  waitUntil(cond: () => boolean): Promise<void> { return this.until(cond); }

  /** Wait until the shielded account has at least the amount (on network events). */
  waitBalance(currency: string, min: number) { return this.until(() => this.balance(currency) >= min); }
}

export type { HashId };

/** The auditors' tag keys: each auditor gives the key only to the person themselves (did — the envelope's signature), sealed for them. */
export function fetchTagKeys(keys: KeyPair) {
  return (j: Jurisdiction, sets: number[]): Promise<TagKey[]> => Promise.all(j.members.map(async (m, i) => {
    if (!m.url) throw new Error(`the auditor ${m.name} has no address: cannot get the tag key`);
    const res = await request(new HttpChannel(m.url), keys, createEnvelope(keys, { to: m.did, type: MT_AUDIT_TAGKEY, body: { set: sets[i]! } }), MT_AUDIT_TAGKEY);
    const s = (res.body as { sealed?: unknown } | null)?.sealed;
    if (!isSealed(s)) throw new Error('the tag key must be sealed');
    return { key: ((await unseal(s, keys)) as { key: string }).key, set: sets[i]! };
  }));
}
