// A party to a deal on the Accord network: a shielded wallet, one-time deal keys, its own escrow lines,
// facts with hidden amounts. "Claimed by whoever is entitled": as soon as the network has marked a line
// "to be paid out" (we are the recipient) or "to be refunded" (we put it in), the party claims it itself.
// ADR 0009 item 21, ADR 0010.
import type { Brief } from './store.ts';
import { HOLDER_ROLE, shareTag, signShareProxy, votePlan, type VoteProxy } from './ballot.ts';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keyPairFromSeed, keyPairFromHistory, rotateKeys, roleKeySecret, utf8, type RoleKeySecret, type KeyRotation, type KeySetHead, type HashId, generateKeyPair, toB64u, fromB64u, signFact, canonicalString, hashId, reconnectPause, keepTrying, atTime, writeJson, type Did, type Json, type KeyPair, type Fact, type ClosureCert } from 'accord-core';
import { ChainClient, rememberTrust, type ChainTrust, type LightOptions, type TxResult } from './client.ts';
import type { NoteSlip } from './light.ts';
import { Wallet, newEstate, type EstateNotes, commitAmount, type SumOpening, type LineOpening, type LineTo, type ShieldedAddress, type PurseCall } from './wallet.ts';
import { purseAct, signPurseVote, type PurseState, type PurseTerms, type PurseMotion, type PurseMove, type PurseVote } from './purse.ts';
import { decryptFor, encryptFor, type NoteCipher } from './notes.ts';
import { signTx } from './tx.ts';
import { newTicketSecret, signHiddenReview } from './review-hidden.ts';
import type { TaxPaid, TaxTableRow } from './taxreturn.ts';
import { taxCommitment, taxTermsFit, hex, proveGroupSum, randomField, voteCommit, EPOCH_MS } from './zk.ts';
import { heirErrors, letterFits, sealFits, sealLetters, unsealLetters, willTermsCm, type Heir, type WillLetter, type WillState } from './will.ts';
import type { Ballot, LineState, PEscrow, PoolOutput, PlanPublic, TaxRate } from './state.ts';

export interface DealLine { index: number; payout: number; funder: string; cm: string; state: LineState; src_cm: string; opening: LineOpening | null;
  /** The line is not what the agreement says (another currency or payout): it is not a payment under this deal, whatever its amount. */
  wrong?: string | undefined;
  /** The fee for the appeal (ADR 0164). */ appeal?: true;
  /** The line has left by a hidden move (ADR 0095): the leaf in the note tree, its number, deadline, destination (commit). */
  hidden?: { leaf: string; pool_index: number; until: number; commit: string } }
export interface DealView { id: string; plan: PlanPublic; keys: Record<string, Did>; lines: DealLine[]; facts: Fact[]; closed: boolean; closure: Json | null;
  /** The key drawn for the role of plan.draw (ADR 0122). */ drawn?: Did; /** Whose ruling has been appealed (ADR 0164). */ former?: Did;
  /** The ruling waits for an appeal until this time, or the appeal is being judged (by — the role that has appealed): the deal stands still. */ standing?: { until: number; by?: string }; /** The roles' deposits: the lower bound of the amount proven to the network (the amount itself is hidden). */ deposits?: { role: string; min: number }[]; /** The time of the lock (the plan's deadlines are counted from it). */ funded_at?: number }
/** A deal event for the party's application: a change on the network and, if it is about a line, the line itself. */
export interface DealEvent { escrow: string; kind: string; change: Record<string, Json>; line?: DealLine;
  /** For a fact: no such fact (event and role) has been in this deal before. The network accepts any event name from any role, also again. */
  first?: boolean }
/**
 * The fact of this event if it is event by role and the first such in the deal; otherwise null. A party MUST NOT act on the name
 * of a fact alone: any role of the deal can post a fact with any name (spec 05 §Facts), and only the plan checks who stated it.
 */
export function factBy(e: DealEvent, event: string, role: string | readonly string[]): Fact | null {
  const f = e.kind === 'fact' ? e.change.fact as unknown as Fact : null;
  return f && e.first && f.event === event && (typeof role === 'string' ? f.role === role : role.includes(f.role)) ? f : null;
}

/**
 * The ruling of the drawn arbiter once it is in force: at once, or, where a ruling can be appealed (ADR 0164), when the deal no longer stands still. Whoever acts
 * on a ruling beyond the deal itself MUST wait for this and not for the fact alone.
 */
export function rulingInForce(e: DealEvent, d: DealView | undefined): Fact | null {
  const role = d?.plan.draw?.role;
  if (!d || role === undefined) return null;
  if (!d.plan.draw!.appeal) return factBy(e, 'ruling', role);
  return e.kind === 'stands' ? d.facts.filter(f => f.event === 'ruling' && f.role === role).at(-1) ?? null : null;
}

const ZERO = hex(0n);
const isFirst = (facts: Fact[], i: number) => !facts.slice(0, i).some(x => x.event === facts[i]!.event && x.role === facts[i]!.role);
interface Saved { keys: Record<string, string>; bind: Record<string, string>;
  /** The payment terms from the agreement (canonical { plan, keys }): the opening of the deal on the network is checked against them. */
  expect?: Record<string, string>;
  /** The currency of the deal from the agreement: a line in another one is not a payment. */
  currency?: Record<string, string>; openings: Record<string, LineOpening[]>; amounts: Record<string, { value: number; blind: string }>;
  /** Hidden review tickets: deal → secret and the subject (spec 07 §Hidden review). */
  tickets?: Record<string, { secret: string; subject: Did; role: string }>;
  /** Our lines taken out by a hidden move and not moved on yet: at the deadline — back to ourselves (survives a restart). */
  hidden?: Record<string, { escrow: string; opening: LineOpening; pool_index: number; until: number; commit: string }>;
  /** Lines whose leaf is already spent (moved on or taken back). */
  hidden_done?: Record<string, true>;
  /** From which the secrets of the next sets of deal keys are derived. It is not derived from a deal key and is never given to anybody. */
  next_master?: string;
  /** Deal keys that have been replaced (rollKey): the present secret and the history. */
  rolled?: Record<string, { seed: string; next: HashId; inception: KeySetHead; rotations: KeyRotation[]; previous: string[] }>;
  /** Replaced keys the network has not confirmed yet: deals. */
  announce?: Record<string, true>;
  /** The did of a key by its reference: to find a key without deriving all of them. */
  dids?: Record<string, Did>;
  /** Roles we were drawn for (ADR 0122): deal → the seat's secret, its payouts come to a wallet of that secret. */
  seats?: Record<string, string>;
  /** Our hidden votes, to be revealed at the deadline (ADR 0161): ballot → the openings; which of them the network took is seen by the commitment. */
  votes?: Record<string, { nf: string; choice: number; salt: string }[]>;
  /** Securities we have locked to vote with (ADR 0166): ballot → the deals; done — our own vote with them has been cast. */
  shares?: Record<string, { deal: string; min: number; salt: string; done?: boolean }[]>;
  /** Joint purses we are a member of: id → the members' common secret and the reference of our voting key. */
  purses?: Record<string, { secret: string; ref: string }>;
  /** We are a treasury for these currencies: taxes withheld in deals are sealed for our wallet (ADR 0134). */
  taxes?: string[];
  /** Our payouts that were taxed, by line: the amount before the tax and the rate table (by its hash) — for tax back (ADR 0136). */
  taxed?: Record<string, { line: number; amount: number; table: string }>;
  tax_tables?: Record<string, TaxTableRow[]>;
  /** Our will (ADR 0133): what it says, for changing it later. */
  will?: SavedWill;
  /** Wills we inherit under: the letters given to us. */
  estates?: Record<string, WillLetter>;
  /** Our wallets in order, the last one is in use: the key set and the will its address is made of. Without it — one per key set, no will. */
  wallets?: { gen: number; will: string | null }[];
  /** Which key set the wallet's spending key comes from (moveWallet). */
  wallet_gen?: number;
  /** Deals we know to be closed: on startup we do not ask for their outcome. */
  closed?: Record<string, true>;
  /** The network's validators and the height we have already seen proven: after a restart a node cannot show us an earlier state. */
  trust?: ChainTrust }

/** registry — whose record of the death counts; keepers — who keep the key of the heirs' letters; wait — the time to object. */
export interface WillPlan { heirs: Heir[]; registry: Did; keepers: Did[]; wait: number }
export interface WillMove { state: 'due' | 'open' | 'set'; at: number | null }
export interface SavedWill extends WillPlan { id: string; salt: string; withdrawn?: true }

export class Party {
  private saved: Saved = { keys: {}, bind: {}, openings: {}, amounts: {} };
  private deals = new Map<string, DealView>();
  /** The party's deals (escrow id): open ones and those closed since connecting. */
  dealIds(): string[] { return [...this.deals.keys()]; }
  private listeners = new Set<(e: DealEvent) => void>();
  private claiming = new Set<string>();
  /** One party's proofs are built one at a time. */
  private claimQueue: Promise<unknown> = Promise.resolve();
  private queue: Promise<void> = Promise.resolve();

  private constructor(readonly dir: string, readonly keys: KeyPair, readonly client: ChainClient, private current: Wallet) {}
  /** The wallet new money comes to. */
  get wallet(): Wallet { return this.current; }
  /** Wallets of the former key sets: lines of deals opened earlier are bound to their addresses. What they receive goes on to the present one at once. */
  private former: Wallet[] = [];
  /** Whether an address owner is us: the present address or a former one (deals opened before the wallet moved). */
  owns(owner: string | undefined): boolean { return owner !== undefined && !!this.walletOf(owner); }
  private walletOf(owner: string): Wallet | undefined { return [this.current, ...this.former, ...[...this.seats.values()].map(s => s.wallet), ...[...this.purses.values()].map(p => p.wallet)].find(w => w.address.owner === owner); }

  /**
   * Payment from a bank account (spec 12 §Issuer account, ADR 0102): what the wallet lacks for a lock or
   * deposit the party asks to issue from its account at the issuing bank right at the moment of the operation. If not set, we pay from
   * the wallet as it is.
   */
  funding: ((need: number, currency: string) => Promise<void>) | null = null;
  /** Whether the wallet has amount; if not, top up the shortfall from the bank and wait for the note in the wallet. */
  private async ensure(amount: number, currency: string) {
    const have = this.wallet.balance(currency);
    if (have >= amount || !this.funding) return;
    await this.funding(amount - have, currency);
    await this.wallet.waitBalance(currency, amount);
  }

  /** Connect to a network node: a snapshot of the wallet and the open deals, then by subscription. */
  /**
   * prepare — before the snapshot of the deals: record the terms we expect (expectTerms) and bind the keys of deals accepted while offline.
   * Otherwise the snapshot would accept a deal opened on the network with someone else's plan while we were away before we learned the terms.
   */
  static async open(o: { dir: string; keys: KeyPair; url: string; chain: string; of?: Party; prepare?: (p: Party) => void;
    /** A light wallet (spec 12 §Light wallet): for a phone. It hears only of our own deals and purses (in groups with others), and of a payment — from whoever has paid (receive). */
    light?: LightOptions | true }): Promise<Party> {
    mkdirSync(o.dir, { recursive: true });
    const f = join(o.dir, 'party.json');
    const saved = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as Saved : null;
    if (saved?.trust?.chain === o.chain) rememberTrust(saved.trust);
    // a deal is over for us once it is closed: the network closes it only after every line has been claimed
    const over = new Set(Object.keys(saved?.closed ?? {})), known = [...new Set([...Object.keys(saved?.bind ?? {}), ...Object.keys(saved?.expect ?? {}), ...Object.keys(saved?.openings ?? {})])].filter(id => !over.has(id));
    const light = o.light === true ? {} : o.light;
    const client = await ChainClient.connect(o.url, o.keys, o.chain, { dir: o.dir, ...(light ? { light, follow: [...known, ...Object.keys(saved?.purses ?? {})] } : {}) });
    const wallets = saved?.wallets ?? Array.from({ length: (saved?.wallet_gen ?? 0) + 1 }, (_, gen) => ({ gen, will: null })), last = wallets.at(-1)!;
    const wallet = new Wallet(o.keys, o.of?.wallet ?? null, last.gen, null, null, last.will);
    const p = new Party(o.dir, o.keys, client, wallet);
    if (saved) p.saved = saved;
    p.opts = o.light; p.adopt(wallet); if (o.of) { const of = o.of; of.oneTimes.add(p); p.onChange(() => of.changed()); }
    const heard = client.light?.state.heard ?? 0;
    o.prepare?.(p);
    // the terms of a purse have changed: votes from now on are for the new ones
    client.on(e => { if (e.kind === 'purse' && e.change === 'changed' && p.purses.has(e.purse as string)) void p.purseState(e.purse as string).catch(() => {}); });
    client.on(e => { if (e.kind === 'ballot') p.reveal(e.ballot as string); });
    client.on(e => { if (e.kind === 'pescrow' && p.concerns(e.id as string, (e.change as { keys?: unknown }).keys)) p.enqueue(e.id as string, e.change as Record<string, Json>); });
    // open deals of a group we have just begun to follow
    client.on(e => { if (e.kind === 'pescrows') for (const s of e.list as PEscrow[]) if (!p.deals.has(s.id) && p.concerns(s.id, s.keys)) p.load(s); });
    client.on(e => { if (e.kind === 'gap') void p.afterGap(); });
    // after the wallets have put the same event in their queues
    client.on(e => { if (e.kind === 'pool') queueMicrotask(() => p.claimed(e.outputs as PoolOutput[])); });
    await wallet.attach(client);
    // former addresses: lines of deals opened before a move, a payment by an old quote, an interrupted move
    for (const x of wallets.slice(0, -1)) { const w = new Wallet(o.keys, null, x.gen, null, null, x.will); p.adopt(w); await w.attach(client); p.former.push(w); }
    for (const [escrow, secret] of Object.entries(p.saved.seats ?? {})) await p.sit(escrow, fromB64u(secret));
    for (const [id, x] of Object.entries(p.saved.purses ?? {})) await p.attachPurse(id, fromB64u(x.secret));
    for (const s of client.pescrows as PEscrow[]) if (p.concerns(s.id, s.keys)) p.load(s);
    for (const w of [p.current, ...p.former]) if (saved?.taxes) await w.collectTaxes(saved.taxes);
    await p.queue;
    if (client.light) await p.lookBack([...known, ...Object.keys(saved?.purses ?? {})], heard); else p.claimed(client.pool.outputs);
    await p.recoverHidden();
    await p.recoverClosed();
    // someone may have paid to a former address, or the move was interrupted
    for (const w of p.former) void p.passOn(w);
    for (const [escrow, s] of p.seats) if (!p.deals.has(escrow)) void p.passOn(s.wallet).then(() => { if (p.closed) return; delete p.saved.seats?.[escrow]; p.persist(); });
    for (const escrow of Object.keys(p.saved.announce ?? {})) void p.announceKey(escrow);
    client.on(e => { if (e.kind === 'will') p.onWillEvent(e.will as string, e.state as string, e.at as number | null); });
    client.on(e => { if (e.kind === 'pool') for (const id of Object.keys(p.saved.estates ?? {})) void p.collect(id); });
    // a ballot may have reached its deadline while we were away
    for (const id of Object.keys(p.saved.votes ?? {})) p.reveal(id);
    for (const id of client.wills) void p.openedWill(id);
    // our own will may have been set in motion while we were away
    if (p.saved.will) { const id = p.saved.will.id, w = await p.will(id); if (w && w.state !== 'set') p.onWillEvent(id, w.state, w.at); }
    return p;
  }

  private opts: LightOptions | true | undefined;
  private readonly oneTimes = new Set<Party>();
  /** A wallet of ours: notes made for another one of ours are told to it at once. */
  private adopt(w: Wallet) {
    w.given = s => { const to = this.walletOf(s.owner) ?? [...this.oneTimes].map(p => p.walletOf(s.owner)).find(Boolean) ?? null; if (to) to.take(s); for (const fn of this.madeFns) fn(s); };
    w.saving = () => this.changed();
  }
  private madeFns = new Set<(s: NoteSlip) => void>();
  /** We have made a note for an address other than the paying one: whoever keeps a light wallet has to be told. */
  onMade(fn: (s: NoteSlip) => void): () => void { this.madeFns.add(fn); return () => this.madeFns.delete(fn); }
  /** What we keep has changed: for a copy in a storage (WalletCopy). */
  private changeFns = new Set<() => void>();
  onChange(fn: () => void): () => void { this.changeFns.add(fn); return () => this.changeFns.delete(fn); }
  private changed() { for (const fn of this.changeFns) fn(); }
  /**
   * Somebody has paid us and tells us of the note (spec 12 §Light wallet). Whoever says it is not trusted: the note is looked for in the network's tree.
   * false — it is not for us or is not there.
   */
  async receive(s: NoteSlip): Promise<boolean> {
    const w = this.walletOf(s.owner);
    if (!w || !await w.accept(s)) return false;
    if (w !== this.current && !w.purse) void this.passOn(w);
    return true;
  }
  /** The money from the keys alone: the whole history of the network is read once (a light wallet; the others read it anyway). */
  async restore(): Promise<void> { for (const w of this.wallets()) await w.restore(); await this.lookBack(Object.keys(this.saved.openings), 0); }
  /** Whether to listen to events of this deal: a light wallet also hears those of its neighbours in the group. */
  private concerns(escrow: string, keys: unknown): boolean { return !this.client.light || this.deals.has(escrow) || this.ours(escrow, keys); }
  /** A light wallet was away or did not know a deal was ours: what has come out of these deals and purses meanwhile. */
  private async lookBack(ids: string[], from: number): Promise<void> {
    if (!this.client.light) return;
    const all = this.wallets(), batches = await this.client.history(ids, from);
    for (const b of batches) { for (const w of all) if (w.purse) await w.hear(b); this.claimed(b.outputs); }
    for (const w of all) await w.flush();
  }
  /** A deal of ours from now on: a light wallet begins to follow it. */
  private async followDeal(escrow: string): Promise<void> {
    if (!this.client.light || this.closed) return;
    await this.client.follow(escrow);
    if (!this.deals.has(escrow) && this.client.nearby(escrow)) await this.refresh(escrow);
  }
  /** Take a deal as the network has it proven, whatever events we have missed. */
  private refresh(escrow: string): Promise<void> {
    const run = this.queue.then(async () => {
      const e = await this.client.proven(['pescrow', escrow]) as unknown as PEscrow | null, had = this.proofs.get(escrow);
      if (!e || (had && this.deals.has(escrow) && canonicalString(had as unknown as Json) === canonicalString(e as unknown as Json))) return;
      this.deals.delete(escrow); this.proofs.set(escrow, e);
      for (const ch of this.eventsOf(e)) await this.apply(escrow, ch);
      if (e.state === 'closed') await this.apply(escrow, { kind: 'closed', closure: e.closure as Json });
    });
    return this.queue = run.catch(err => { if (!this.closed) console.error(`deal ${escrow.slice(7, 15)}: ${(err as Error).message}`); });
  }
  /** The node no longer had all the events since the connection broke: our open deals are taken anew. */
  private async afterGap(): Promise<void> {
    const open = [...this.deals.values()].filter(d => !d.closed && this.ours(d.id, d.keys)).map(d => d.id);
    for (const id of open) await this.refresh(id);
    if (this.client.light) await this.lookBack([...open, ...this.purses.keys()], 0).catch(e => console.error(`after a disconnection: ${(e as Error).message}`));
    await this.recoverHidden();
  }

  /** Lines of our deals that somebody has claimed: our part is computed from the opening, whatever the claimant has written in the notes. */
  private claimed(outputs: Brief[], ops = Object.values(this.saved.openings).flat()) {
    const taken = outputs.filter(o => o.seen && 'side' in o.seen);
    if (!taken.length || !ops.length) return;
    const by = new Map(ops.map(x => [x.cm, x]));
    for (const o of taken) {
      const { line, side } = o.seen as { line: string; side: 1 | 2 }, op = by.get(line);
      if (op) void this.walletOf(side === 1 ? op.recipient.owner : op.payer.owner)?.learn(o, op);
    }
  }
  /** An open deal as the network has it — as the events that led to it. */
  private load(s: PEscrow) { for (const ch of this.eventsOf(s)) this.enqueue(s.id, ch); }
  private eventsOf(s: PEscrow): Record<string, Json>[] {
    return [{ kind: 'opened', plan: s.plan as never, keys: s.keys, funded_at: s.funded_at, lines: s.lines.map((l, index) => ({ index, payout: l.payout, funder: l.funder, cm: l.cm, opening: l.opening, ...(l.copy ? { copy: l.copy } : {}), ...(l.appeal ? { appeal: true } : {}) })) as never },
      ...(s.appeal ? [{ kind: 'fact', fact: s.appeal.ruling.fact as never, openings: {} }, { kind: 'appealed', key: s.appeal.key, ...(s.standing ? { role: s.standing.by as never, until: s.standing.until } : {}), lines: [] } as unknown as Record<string, Json>] : []),
      ...s.facts.map(f => ({ kind: 'fact', fact: f.fact as never, openings: {} })),
      ...(s.drawn ? [{ kind: 'drawn', role: s.plan.draw!.role, key: s.drawn }] : []),
      ...(s.standing && !s.appeal ? [{ kind: 'standing', until: s.standing.until }] : []),
      ...(s.drawn && s.plan.draw?.appeal && !s.standing && s.facts.some(f => f.fact.event === 'ruling' && f.fact.role === s.plan.draw!.role) ? [{ kind: 'stands', outcome: s.appeal?.outcome ?? null, key: s.drawn }] : []),
      ...s.deposits.map(d => ({ kind: 'deposit', role: d.role, min: d.amount, lines: [] })),
      ...s.lines.flatMap((l, index) => l.state !== 'locked' ? [{ kind: l.state as string, index, cm: l.cm, src_cm: l.src_cm }] : [])];
  }

  // ---------- joint purse (spec 12 §Joint purse, ADR 0127) ----------
  private purses = new Map<string, { keys: KeyPair; wallet: Wallet }>();
  /**
   * Which deals are paid from a purse, and how: asked at a lock or a deposit. null — from our own wallet. The rule and the votes are the
   * business of whoever keeps the purse's agreement (accord-agent).
   */
  purseFor: ((o: { escrow: string; amount: number; currency: string }) => Promise<{ id: string; call: PurseCall } | null>) | null = null;
  /** Our voting key: one per purse, unrelated to our did. */
  purseKey(ref: string): Did { return this.dealKey(`purse:${ref}`).did; }
  /** Open a purse on the network: the members' voting keys and the rules. The opener is not named if the passport is enrolled. */
  async openPurse(terms: PurseTerms): Promise<TxResult & { purse: string }> {
    const body = { ...terms } as unknown as Record<string, unknown>;
    const r = await this.client.sendTx(this.wallet.anonymous ? await this.wallet.rateLimited('purse.open', body) : signTx(this.keys, { chain: this.client.chain, type: 'purse.open', body: body as Json }));
    return { ...r, purse: r.id };
  }
  /** Take part in a purse: secret — the members' common one: it shows the money, but alone moves nothing. */
  async joinPurse(id: string, secret: Uint8Array, ref: string): Promise<void> {
    if (this.purses.has(id)) return;
    (this.saved.purses ??= {})[id] = { secret: toB64u(secret), ref }; this.persist();
    await this.attachPurse(id, secret);
  }
  private async attachPurse(id: string, secret: Uint8Array) {
    const keys = keyPairFromSeed(secret);
    const wallet = new Wallet(keys, this.wallet, 0, null, { id, merge: act => this.purseVote(id, this.purseN.get(id) ?? 0, act) });
    this.adopt(wallet);
    await this.client.follow(id);
    await wallet.attach(this.client);
    this.purses.set(id, { keys, wallet });
    await this.purseState(id).catch(() => null);
  }
  /** How many times the terms have changed, as last proven: a vote is for these terms only. */
  private purseN = new Map<string, number>();
  /** The purse as the network has proven it. */
  async purseState(id: string): Promise<PurseState | null> {
    const s = await this.client.proven(['purse', id]) as unknown as PurseState | null;
    if (s) this.purseN.set(id, s.n);
    return s;
  }
  /** The members' common secret: to hand to a new member. */
  purseSecret(id: string): string { const x = this.saved.purses?.[id]; if (!x) throw new Error('we are not a member of this purse'); return x.secret; }
  purseWallet(id: string): Wallet { const p = this.purses.get(id); if (!p) throw new Error('we are not a member of this purse'); return p.wallet; }
  /** Vote. n — under which terms: the present ones, or those a change voted together with this one brings. */
  purseVote(id: string, n: number, act: Json): PurseVote {
    const ref = this.saved.purses?.[id]?.ref;
    if (ref === undefined) throw new Error('we are not a member of this purse');
    return signPurseVote(this.dealKey(`purse:${ref}`), this.client.chain, id, n, act);
  }
  async changePurse(id: string, terms: PurseTerms, votes: PurseVote[]): Promise<TxResult> {
    const body = { purse: id, ...terms, votes } as unknown as Record<string, unknown>;
    const r = await this.client.sendTx(this.wallet.anonymous ? await this.wallet.rateLimited('purse.change', body) : signTx(this.keys, { chain: this.client.chain, type: 'purse.change', body: body as Json }));
    if (r.ok) await this.purseState(id);
    return r;
  }
  /** Whoever sends it is not named if the passport is enrolled. */
  private async sendAbout(type: 'purse.motion' | 'purse.vote', body: Record<string, unknown>): Promise<TxResult> {
    return this.client.sendTx(this.wallet.anonymous ? await this.wallet.rateLimited(type, body) : signTx(this.keys, { chain: this.client.chain, type, body: body as Json }));
  }
  /** Propose to the members' assembly (ADR 0130): new terms or only a text (note — its hash). Our own vote is for it. */
  async openMotion(id: string, o: { terms: PurseTerms | null; note: string; close_at: number; move?: PurseMove }): Promise<TxResult & { motion: string }> {
    const st = await this.purseState(id);
    if (!st) throw new Error('the network does not know this purse');
    const r = await this.sendAbout('purse.motion', { purse: id, ...o, vote: this.purseVote(id, st.n, purseAct.motion(o)) });
    return { ...r, motion: r.id };
  }
  async voteMotion(motion: string, yes: boolean): Promise<TxResult> {
    const m = await this.motion(motion);
    if (!m) throw new Error('no such motion');
    return this.sendAbout('purse.vote', { motion, yes, vote: this.purseVote(m.purse, m.n, purseAct.vote(motion, yes)) });
  }
  async motion(motion: string): Promise<PurseMotion | null> { return await this.client.proven(['motion', motion]) as unknown as PurseMotion | null; }
  /** What the network makes the address of a purse from: the hash of the members' common secret. */
  static purseBase(secret: Uint8Array): string { return new Wallet(keyPairFromSeed(secret)).base; }
  /** The purse has been replaced by another one of ours: its money goes there. all — move it now; otherwise only recognize what others move. */
  async replacePurse(id: string, by: string, all: boolean): Promise<void> {
    const w = this.purseWallet(id);
    await w.inherit(this.purseWallet(by));
    if (!all) return;
    await this.purseState(id);                                              // a vote is under the present terms
    await w.moveAll();
  }
  static changeAct(terms: PurseTerms): Json { return purseAct.change(terms); }
  private async payingFrom(escrow: string, lines: { cap: number }[], currency: string) {
    const amount = lines.reduce((s, l) => s + l.cap, 0), from = await this.purseFor?.({ escrow, amount, currency }) ?? null;
    return { amount, wallet: from ? this.purseWallet(from.id) : this.wallet, ...(from ? { purse: from.call } : {}) };
  }

  // ---------- a role filled by lot (spec 12 §Drawing a role, ADR 0122) ----------
  private seats = new Map<string, { keys: KeyPair; wallet: Wallet }>();
  private async sit(escrow: string, secret: Uint8Array) {
    const w = new Wallet(this.keys, this.wallet, 0, secret);
    this.adopt(w);
    await w.attach(this.client);
    this.seats.set(escrow, { keys: keyPairFromSeed(secret), wallet: w });
  }
  /** The key drawn for a role: at once if it is known, otherwise when the network draws it (a one-shot limit on waiting). */
  /** want — wait for this key: after an appeal the former one may still be the last we know of. */
  drawn(escrow: string, role: string, ms = 60_000, want?: Did): Promise<Did> {
    const now = () => { const d = this.deals.get(escrow); return d?.plan.draw?.role === role && (want === undefined || d.drawn === want) ? d.drawn : undefined; };
    const got = now();
    if (got) return Promise.resolve(got);
    return new Promise((resolve, reject) => {
      const end = (fn: () => void) => { off(); clearTimeout(t); fn(); };
      const off = this.on(e => { const k = e.escrow === escrow ? now() : undefined; if (k) end(() => resolve(k)); });
      const t = setTimeout(() => end(() => reject(new Error(`the network has not drawn the role ${role}: is there a dispute in this deal?`))), ms);
    });
  }
  /**
   * We are the drawn one: from the agreement we now know the deal, its terms (expectTerms) and our key in it (bindKey) — both called before this.
   * seat — the secret of the role's seat: with it the lines of our payout are read and paid. The deal is taken anew, as the network has it proven.
   */
  async takeSeat(escrow: string, seat: KeyPair): Promise<void> {
    if (this.seats.has(escrow)) return;
    await this.join(escrow, async e => {
      if (!e.drawn || e.drawn !== this.keyFor(escrow).did) throw new Error('the lot has not fallen on us in this deal');
      await this.sit(escrow, seat.secretKey);
      (this.saved.seats ??= {})[escrow] = toB64u(seat.secretKey); this.persist();
    });
  }
  /** Take part in a deal that is already on the network: its terms (expectTerms) and our key in it (bindKey) are given before this. The deal is taken anew, as proven. */
  async join(escrow: string, before?: (e: PEscrow) => Promise<void>): Promise<void> {
    const want = this.saved.expect?.[escrow];
    // in the queue of events: nothing that comes meanwhile is lost
    await this.client.follow(escrow);
    const run = this.queue.then(async () => {
      const e = await this.client.proven(['pescrow', escrow]) as unknown as PEscrow | null;
      if (!e) throw new Error('there is no such deal on the network');
      if (want === undefined || canonicalString({ plan: e.plan, keys: e.keys } as unknown as Json) !== want) throw new Error('the deal on the network is not under this agreement');
      await before?.(e);
      this.deals.delete(escrow); this.proofs.set(escrow, e);
      for (const ch of this.eventsOf(e)) await this.apply(escrow, ch);
    });
    this.queue = run.catch(() => {});
    await run;
  }

  /**
   * Everything a former wallet holds — to the present address. The network admits so many operations a minute; what did not fit goes at the
   * start of the next one, any other failure is repeated after a growing pause: until then the money is within reach of the former secret.
   */
  private passOn(from: Wallet): Promise<void> {
    // one transfer at a time: what has come meanwhile is taken by the next round
    const run = (this.passing.get(from) ?? Promise.resolve()).then(async () => {
      for (let attempt = 0; !this.closed; attempt++) {
        const err = await from.sweep(this.address).then(() => null, e => e as Error);
        if (!err || this.closed) return;
        console.error(`from the former address: ${err.message}`);
        const wait = /limit/.test(err.message) ? EPOCH_MS - Date.now() % EPOCH_MS + 500 : reconnectPause(attempt + 1);
        await this.pause(wait);
      }
    });
    this.passing.set(from, run);
    return run;
  }
  private passing = new Map<Wallet, Promise<void>>();
  private pauses = new Map<() => void, () => void>();
  private pause(ms: number): Promise<void> { return new Promise<void>(r => { this.pauses.set(r, atTime(Date.now() + ms, () => { this.pauses.delete(r); r(); })); }); }
  /**
   * After a key rotation: move the shielded wallet to an address of the current key set, so that the former secrets no longer spend the money
   * (spec 12 §Shielded wallets). The money at hand moves at once. Open deals go on: their lines are bound to the former address, and what comes
   * there is passed on immediately.
   */
  async moveWallet(): Promise<ShieldedAddress> {
    const gen = this.keys.gen, old = this.current;
    if (gen === old.gen) throw new Error('the wallet is already on the current key set: rotate the keys first');
    await this.useWallet(gen, old.will, async next => { if (this.saved.will && !this.saved.will.withdrawn) await this.sendWill('will.change', this.saved.will, next); });
    return this.address;
  }
  /**
   * We are the treasury for these currencies (spec 12 §Tax in deal, ADR 0134): the address and the key for the network's rate table. The wallet opens
   * what is withheld by itself. After moveWallet a new address is given to the tax authority; what is sealed for the former one still comes.
   */
  async treasury(currencies: string[]): Promise<{ did: Did; owner: string; key: string }> {
    this.saved.taxes = [...new Set([...this.saved.taxes ?? [], ...currencies])]; this.persist();
    for (const w of [this.current, ...this.former]) await w.collectTaxes(this.saved.taxes);
    return { did: this.did, owner: this.address.owner, key: this.current.taxKey };
  }
  /** What tax has come to us for the line of a deal (we are the treasury). */
  async withheld(line: string): Promise<{ value: number; currency: string } | null> {
    for (const w of [this.current, ...this.former]) { await w.flush(); const t = w.taxes.get(line); if (t) return t; }
    return null;
  }
  /** Our taxed payout in a deal, to show the treasury; null — there was no tax or the payout is not ours. */
  taxPaid(escrow: string, payout: number): TaxPaid | null {
    const op = (this.saved.openings[escrow] ?? []).find(o => o.index === payout && this.saved.taxed?.[o.cm]), t = op && this.saved.taxed![op.cm]!, table = t && this.saved.tax_tables![t.table];
    return op?.tax && t && table?.some(r => r.currency === op.currency) ? { escrow, line: t.line, amount: t.amount, currency: op.currency, terms: op.tax, table } : null;
  }
  /** The opening of a line we know, also in a deal that is over. */
  openingOf(escrow: string, cm: string): LineOpening | null { return (this.saved.openings[escrow] ?? []).find(o => o.cm === cm) ?? null; }
  /** The opening of our line for this payout. */
  openingAt(escrow: string, payout: number): LineOpening | null { return (this.saved.openings[escrow] ?? []).find(o => o.index === payout) ?? null; }
  /** Go over to another address of ours. before — what must be on the network before the first money comes there. */
  private async useWallet(gen: number, will: string | null, before: (next: Wallet) => Promise<void>): Promise<void> {
    const old = this.current, next = new Wallet(this.keys, null, gen, null, null, will);
    this.adopt(next);
    await next.attach(this.client);
    next.enrolledAs(old);
    if (this.saved.taxes) await next.collectTaxes(this.saved.taxes);
    await before(next);
    this.former.push(old); this.current = next;
    this.saved.wallets = [...this.former, next].map(w => ({ gen: w.gen, will: w.will }));
    this.persist();        // recorded first: an interrupted move is finished on the next opening
    await this.passOn(old);
  }

  // ---------- will (spec 12 §Will, ADR 0133) ----------
  private async sendWill(type: 'will.open' | 'will.change', w: SavedWill, wallet: Wallet): Promise<void> {
    const heirs = w.heirs.map(h => ({ owner: h.to.owner, bp: h.bp }));
    const body = { will: w.id, registry: w.registry, terms: w.withdrawn ? null : willTermsCm(heirs, w.salt), wait: w.wait,
      ...await sealLetters({ will: w.id, ...wallet.estate(), heirs, salt: w.salt }, w.withdrawn ? [] : w.heirs, w.keepers) };
    const r = await this.byWillKey(type, w.id, body);
    if (!r.ok) throw new Error(`the will: ${r.error}`);
  }
  /** Signed by the will's one-time key: whose will it is, the network does not learn. */
  private async byWillKey(type: 'will.open' | 'will.change' | 'will.alive', id: string, body: Record<string, unknown>): Promise<TxResult> {
    const key = this.willKey(id);
    return this.client.sendTx(this.wallet.anonymous ? await this.wallet.rateLimited(type, body, key) : signTx(key, { chain: this.client.chain, type, body: body as Json }));
  }
  /**
   * Make a will or change it. With the first one the money moves to an address made of the will: from then on an heir can take a share as soon
   * as the will opens, and not before. A change needs no move.
   */
  async makeWill(plan: WillPlan): Promise<{ will: string }> {
    const e = heirErrors(plan.heirs);
    if (e.length) throw new Error(e.join('; '));
    if (plan.heirs.some(h => this.owns(h.to.owner) && !this.purseOf(h.to.owner))) throw new Error('we cannot inherit from ourselves');
    const old = this.saved.will, w: SavedWill = { ...plan, id: old?.id ?? hex(randomField()), salt: hex(randomField()) };
    if (old && this.current.will === old.id) { await this.sendWill('will.change', w, this.current); this.saved.will = w; this.persist(); return { will: w.id }; }
    // recorded before it is sent: the key and the id are not lost if we stop here
    this.saved.will = w; this.persist();
    const known = await this.will(w.id);
    await this.useWallet(this.current.gen, w.id, next => this.sendWill(known ? 'will.change' : 'will.open', w, next));
    return { will: w.id };
  }
  private purseOf(owner: string): boolean { return [...this.purses.values()].some(p => p.wallet.address.owner === owner); }
  /** Withdraw our will: nobody can open it. The address stays. */
  async withdrawWill(): Promise<void> { const w = this.saved.will; if (!w) throw new Error('there is no will'); const x: SavedWill = { ...w, withdrawn: true }; await this.sendWill('will.change', x, this.current); this.saved.will = x; this.persist(); }
  /** We are alive: the opening stops. Only a person may say this: an agent that goes on working after its owner MUST NOT do it by itself. */
  async objectWill(): Promise<TxResult> { const w = this.saved.will; if (!w) throw new Error('there is no will'); return this.byWillKey('will.alive', w.id, { will: w.id }); }
  myWill(): SavedWill | null { return this.saved.will ?? null; }
  /** A will as the network has it proven. */
  async will(id: string): Promise<WillState | null> { return await this.client.proven(['will', id]) as unknown as WillState | null; }
  /** For a registry: the owner of this will has died, or that was a mistake. */
  recordDeath(id: string): Promise<TxResult> { return this.client.send('will.due', { will: id }); }
  correctDeath(id: string): Promise<TxResult> { return this.client.send('will.alive', { will: id }); }
  willKey(id: string): KeyPair { return this.dealKey(`will:${id}`); }
  private willWatch = new Set<(e: WillMove) => void>();
  private heirWatch = new Set<(will: string) => void>();
  private willNow: WillMove | null = null;
  /** Our own will is being opened (due: until at we can object), is open, or was stopped. What is already going on is told at once. */
  onWill(fn: (e: WillMove) => void): () => void { this.willWatch.add(fn); if (this.willNow && this.willNow.state !== 'set') fn(this.willNow); return () => this.willWatch.delete(fn); }
  /** We have received a share. */
  onInherited(fn: (will: string) => void): () => void { this.heirWatch.add(fn); return () => this.heirWatch.delete(fn); }
  private onWillEvent(id: string, state: string, at: number | null) {
    if (id === this.saved.will?.id && state !== 'handed') { const e = this.willNow = { state: state as WillMove['state'], at }; for (const fn of this.willWatch) try { fn(e); } catch (x) { console.error('will:', (x as Error).message); } }
    if (state === 'open' || state === 'handed') void this.openedWill(id);
    if (state === 'set' && this.saved.estates?.[id]) { delete this.saved.estates[id]; this.persist(); }
  }
  /** An open will: if we keep the key of its letters, we give it; if the letters are given and one of them is for us, we take our share. */
  private async openedWill(id: string): Promise<void> {
    try {
      const w = await this.will(id);
      if (!w || w.state !== 'open') return;
      if (w.handed === null) {
        for (const c of w.keys) {
          const x = await decryptFor<{ key: string }>(c, this.keys);
          if (!x || !sealFits(w.seal, x.key)) continue;
          const r = await this.client.send('will.hand', { will: id, key: x.key });
          if (!r.ok && !/already been handed/.test(r.error ?? '')) console.error(`will ${id.slice(2, 10)}: ${r.error}`);
          return;
        }
        return;
      }
      if (!this.saved.estates?.[id]) for (const c of await unsealLetters(w.letters, w.handed)) for (const wallet of this.wallets()) {
        const l = wallet.view && await decryptFor<WillLetter>(c, wallet.view);
        if (!l || !letterFits(l, id, w.terms) || l.heirs[l.heir]!.owner !== wallet.address.owner) continue;
        (this.saved.estates ??= {})[id] = l; this.persist();
      }
      await this.collect(id);
    } catch (e) { if (!this.closed) console.error(`will ${id.slice(2, 10)}: ${(e as Error).message}`); }
  }
  private wallets(): Wallet[] { return [this.current, ...this.former, ...[...this.purses.values()].map(p => p.wallet)]; }
  private estateSeen = new Map<string, EstateNotes>();
  private collecting = new Map<string, Promise<void>>();
  /** Take what there is for us under an open will. Money that comes to the address of the one who died later is taken on its event. */
  private collect(id: string): Promise<void> {
    const run = (this.collecting.get(id) ?? Promise.resolve()).then(async () => {
      const l = this.saved.estates?.[id];
      if (!l) return;
      const mine = l.heirs[l.heir]!.owner, to = this.walletOf(mine)?.address;
      if (!to) return;
      let seen = this.estateSeen.get(id);
      if (!seen) this.estateSeen.set(id, seen = newEstate());
      for (let attempt = 0; !this.closed && this.saved.estates?.[id]; attempt++) {
        const err = await this.wallet.takeShare(l, seen, to).then(n => n, e => e as Error);
        if (typeof err === 'number') { if (err) for (const fn of this.heirWatch) try { fn(id); } catch { /* a subscriber's mistake is its own */ } return; }
        if (this.closed || /not open/.test(err.message)) return;
        console.error(`will ${id.slice(2, 10)}: ${err.message}`);
        await this.pause(/limit/.test(err.message) ? EPOCH_MS - Date.now() % EPOCH_MS + 500 : reconnectPause(attempt + 1));
      }
    });
    this.collecting.set(id, run);
    return run;
  }

  get did(): Did { return this.keys.did; }
  get address(): ShieldedAddress { return this.wallet.address; }
  on(fn: (e: DealEvent) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  /**
   * The snapshot of open deals comes as the same events that the subscription would deliver: opening, our lines, facts, line states.
   * To the subscriber after connecting (a restart) — what happened while it was away; it MUST tolerate a repeat.
   */
  replay(fn: (e: DealEvent) => void) {
    for (const d of this.deals.values()) {
      if (d.closed) continue;
      const ev = (kind: string, change: Record<string, Json>, line?: DealLine) => { try { fn({ escrow: d.id, kind, change, ...(line ? { line } : {}) } as DealEvent); } catch { /* */ } };
      ev('opened', { kind: 'opened', plan: d.plan as unknown as Json, keys: d.keys as unknown as Json });
      for (const l of d.lines) if (l?.opening && !l.wrong) ev('line', { kind: 'line' }, l);
      if (d.drawn) ev('drawn', { kind: 'drawn', role: d.plan.draw!.role, key: d.drawn });
      d.facts.forEach((f, i) => { try { fn({ escrow: d.id, kind: 'fact', change: { kind: 'fact', fact: f as unknown as Json }, first: isFirst(d.facts, i) }); } catch { /* */ } });
      if (d.standing) ev('standing', { kind: 'standing', until: d.standing.until, ...(d.standing.by ? { by: d.standing.by } : {}) });
      else if (d.plan.draw?.appeal && d.drawn && d.facts.some(f => f.event === 'ruling' && f.role === d.plan.draw!.role)) ev('stands', { kind: 'stands', key: d.drawn });
      for (const x of d.deposits ?? []) ev('deposit', { kind: 'deposit', role: x.role, min: x.min, lines: [] });
      for (const l of d.lines) if (l && l.state !== 'locked') ev(l.state, { kind: l.state, index: l.index, cm: l.cm, src_cm: l.src_cm }, l);
    }
    // closed while we were away: only the outcome
    for (const [escrow, closure] of this.missed) { try { fn({ escrow, kind: 'closed', change: { kind: 'closed', closure } } as DealEvent); } catch { /* */ } }
  }
  deal(escrow: string): DealView | undefined { return this.deals.get(escrow); }
  /** Our lines in a deal: those where we are the recipient or that we put in. */
  myLines(escrow: string): DealLine[] { return this.deals.get(escrow)?.lines.filter(l => l.opening && !l.wrong) ?? []; }
  /** The opening of a hidden amount, if we know it. */
  amount(cm: string) { return this.saved.amounts[cm] ?? null; }

  private persist() { this.saved.trust = this.client.trust; writeJson(join(this.dir, 'party.json'), this.saved); this.changed(); }

  // ---------- one-time deal keys ----------
  /** A deal key by reference (for example, a quote id): a new one or the one already given out. */
  dealKey(ref: string): KeyPair {
    let k = this.dealKeys.get(ref);
    if (k) return k;
    const s = this.saved.keys[ref], r = this.saved.rolled?.[ref];
    if (!s) this.saved.keys[ref] = toB64u(crypto.getRandomValues(new Uint8Array(32)));
    k = r ? keyPairFromHistory({ seed: fromB64u(r.seed), next: r.next, inception: r.inception, rotations: r.rotations, previous: r.previous.map(fromB64u) })
      : keyPairFromSeed(fromB64u(this.saved.keys[ref]!), { next: this.nextSecret(ref, 1) });
    this.dealKeys.set(ref, k);
    if (this.saved.dids?.[ref] !== k.did) { (this.saved.dids ??= {})[ref] = k.did; this.persist(); }
    return k;
  }
  private dealKeys = new Map<string, KeyPair>();
  private nextSecret(ref: string, n: number): Uint8Array {
    this.saved.next_master ??= toB64u(crypto.getRandomValues(new Uint8Array(32)));
    return hmac(sha256, fromB64u(this.saved.next_master), utf8(`accord/deal-next/v0\n${n}\n${ref}`));
  }
  /**
   * Replace our role key in an open deal: the did stays, whoever was given the former secret (a staff member's device) can sign nothing more as soon
   * as the network has a block with it. Locally the new key is in use at once. Resolves when the network has confirmed.
   */
  async rollKey(escrow: string, o: { leaked?: boolean } = {}): Promise<void> {
    const ref = this.saved.bind[escrow];
    if (!ref) throw new Error('we have no key for this deal');
    if (ref.startsWith('given:')) throw new Error('the key of this deal is replaced by the representative who made it');
    const k = this.dealKey(ref);
    rotateKeys(k, this.nextSecret(ref, k.gen + 1), { after: this.nextSecret(ref, k.gen + 2), leaked: !!o.leaked });
    // recorded before anything signed by it leaves: a one-time key signs a rotation only once
    (this.saved.rolled ??= {})[ref] = { seed: toB64u(k.secretKey), next: k.keyset.next, inception: k.inception, rotations: k.rotations.slice(), previous: k.previous.map(toB64u) };
    (this.saved.announce ??= {})[escrow] = true;
    this.persist();
    await this.announceKey(escrow);
  }
  /** Tell the network about a replaced key; if the node does not answer — again after a growing pause and after a restart. */
  private async announceKey(escrow: string): Promise<void> {
    for (let attempt = 0; !this.closed; attempt++) {
      const d = this.deals.get(escrow);
      const r = !d || d.closed ? null : await this.client.sendTx(signTx(this.keyFor(escrow), { chain: this.client.chain, type: 'keys.rotate', body: { escrow } })).catch(e => ({ ok: false, error: (e as Error).message }));
      if (r === null || r.ok) { delete this.saved.announce?.[escrow]; this.persist(); return; }
      console.error(`replacing the key of deal ${escrow.slice(7, 15)}: ${r.error}`);
      await this.pause(reconnectPause(attempt + 1));
    }
  }
  /** A quote has become a deal: the key for the reference is now this deal's key. */
  bind(ref: string, escrow: string) { this.saved.bind[escrow] = ref; this.persist(); void this.followDeal(escrow); }
  /** Bind to a deal a key we gave out earlier (by the key's did). false — the key is not ours. */
  bindKey(did: Did, escrow: string): boolean {
    for (const ref of Object.keys(this.saved.keys)) if ((this.saved.dids?.[ref] ?? this.dealKey(ref).did) === did) { this.bind(ref, escrow); return true; }
    return false;
  }
  /** The key of a role held in our name, given to us by our representative (ADR 0152): we sign with it, but cannot replace it — its next secret is theirs. */
  useKey(escrow: string, s: RoleKeySecret): void {
    const ref = `given:${escrow}`;
    if (this.saved.bind[escrow]) return;
    this.saved.keys[ref] = s.seed;
    (this.saved.rolled ??= {})[ref] = { seed: s.seed, next: s.next, inception: s.inception, rotations: s.rotations, previous: [] };
    this.bind(ref, escrow);
  }
  /** The payment terms from the agreement: a deal opened on the network with a different plan or keys is not recognized by the party (spec 05 §Network). */
  expectTerms(escrow: string, payment: { plan: Json; keys: Record<string, Did>; currency?: string }) {
    const want = canonicalString({ plan: payment.plan, keys: payment.keys });
    (this.saved.expect ??= {})[escrow] = want;
    if (payment.currency !== undefined) (this.saved.currency ??= {})[escrow] = payment.currency;
    this.persist();
    void this.followDeal(escrow);
    // the deal has already arrived from the network, and we have learned the terms only now: not under the agreement — forget it
    const d = this.deals.get(escrow);
    if (d && canonicalString({ plan: d.plan as unknown as Json, keys: d.keys as unknown as Json }) !== want) {
      this.deals.delete(escrow);
      this.emit({ escrow, kind: 'mismatch', change: { kind: 'opened', plan: d.plan as unknown as Json, keys: d.keys as unknown as Json } });
    }
  }
  /** The hash hides the currency from the network, so the payer could lock the right number in another one: the party checks it (spec 05 §Network). */
  private lineWrong(escrow: string, op: LineOpening): string | undefined {
    const want = this.saved.currency?.[escrow];
    return want !== undefined && op.currency !== want ? `the line is in ${op.currency}, and the deal is in ${want}` : undefined;
  }
  /** A taxable payout can be claimed only with the terms of tax (ADR 0135): an opening without them is not a payment. */
  private taxWrong(d: DealView, op: LineOpening): string | undefined {
    const want = d.plan.payouts[op.index]?.tax;
    return want !== undefined && !taxTermsFit(op.tax, want) ? 'the terms of tax in the opening are not those of the plan' : undefined;
  }
  /** The role key of a deal for a staff member's device (spec 01 §Organization staff): without the secret that replaces it. */
  dealSecret(escrow: string): RoleKeySecret { return roleKeySecret(this.keyFor(escrow)); }
  keyFor(escrow: string): KeyPair {
    const ref = this.saved.bind[escrow];
    if (!ref) throw new Error('we have no key for this deal');
    return this.dealKey(ref);
  }

  // ---------- money into the deal ----------
  /** The payer locks its payouts (lines to the recipients). The openings travel to the recipients in the operation itself. */
  /** cond — the hidden lock condition (the amount is at least, currency, salt): the deal's weight in a group by amount (spec 12 §Groups). */
  async lock(escrow: string, o: { plan: PlanPublic; keys: Record<string, Did>; currency: string; lines: LineTo[]; cond?: { min: number; salt: string }; seal?: boolean }): Promise<TxResult> {
    const from = await this.payingFrom(escrow, o.lines, o.currency);
    if (!from.purse) await this.ensure(from.amount, o.currency);
    const r = await from.wallet.lockEscrow(this.keyFor(escrow), { escrow, ...o, ...(from.purse ? { purse: from.purse } : {}) });
    if (r.ok) this.keepOpenings(escrow, r.openings);
    await this.caughtUp();
    return r;
  }
  /** The opening of our line (to pass to the recipient later, for example, when a bid is revealed). */
  opening(escrow: string, line: number): LineOpening | null { return this.deals.get(escrow)?.lines[line]?.opening ?? null; }
  /**
   * A line opening given to us later (not in the lock operation): check it against the line on the network and save it. A line
   * that the network has already marked to be paid out is claimed. The amount and the currency are for the caller to check: a line may be in
   * something other than the deal's currency (securities against money).
   */
  learnOpening(escrow: string, op: LineOpening): boolean {
    const d = this.deals.get(escrow), l = d?.lines.find(x => x?.cm === op.cm);
    if (!d || !l || op.escrow !== escrow || !Wallet.checkOpening(op, l.cm)) return false;
    if (op.index !== l.payout || (!this.owns(op.payer.owner) && this.taxWrong(d, op))) return false;
    if (!l.opening) { l.opening = op; (this.saved.openings[escrow] ??= []).push(op); this.persist(); if (l.state !== 'locked' && l.state !== 'claimed') void this.autoClaim(d, l); }
    return true;
  }
  /** A role's deposit: lines for the payouts it backs. */
  /** cond — the hidden deposit condition from the plan (ADR 0087): the amount is at least min, the deposit currency, the salt from the agreement. */
  async deposit(escrow: string, role: string, currency: string, lines: (LineTo & { payout: number })[], cond?: { min: number; salt: string }, appeal = false): Promise<TxResult> {
    const from = await this.payingFrom(escrow, lines, currency);
    if (!from.purse) await this.ensure(from.amount, currency);
    const r = await from.wallet.depositEscrow(this.keyFor(escrow), { escrow, role, currency, lines, ...(cond ? { cond } : {}), ...(appeal ? { appeal } : {}), ...(from.purse ? { purse: from.purse } : {}) });
    if (r.ok) this.keepOpenings(escrow, r.openings);
    await this.caughtUp();
    return r;
  }
  /**
   * Move our line of the source deal into the destination deal (ADR 0094): open it (plan, keys) or make a role's deposit.
   * Signed with our role key in the destination deal (bind before the call).
   */
  async move(from: { escrow: string; line: number }, to: { escrow: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string }, lines: (LineTo & { payout: number })[], cond?: { min: number; salt: string }): Promise<TxResult> {
    const d = this.deals.get(from.escrow), l = d?.lines[from.line];
    if (!l?.opening) throw new Error('we do not have the opening of this line');
    const r = await (this.walletOf(l.opening.payer.owner) ?? this.wallet).moveLine(this.keyFor(to.escrow), { from: { ...from, opening: l.opening }, to, lines, ...(cond ? { cond } : {}) });
    if (r.ok) { this.keepOpenings(to.escrow, r.openings); this.keepOpenings(from.escrow, [r.rem]); }
    await this.caughtUp();
    return r;
  }
  /**
   * Spending by power of attorney (ADR 0097): we are the recipient of a line whose payout allows spending by the recipient; we move it into
   * the destination deal named by the fact. Signed with our key in the destination deal (bind before the call). The money stays
   * the payer's: a refund on the destination lines and the remainder comes to them.
   */
  async spend(from: { escrow: string; line: number }, to: { escrow: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string }, lines: (LineTo & { payout: number })[], cond?: { min: number; salt: string }): Promise<TxResult> {
    const l = this.deals.get(from.escrow)?.lines[from.line];
    if (!l?.opening) throw new Error('we do not have the opening of this line');
    const r = await (this.walletOf(l.opening.recipient.owner) ?? this.wallet).spendLine(this.keyFor(to.escrow), { from: { ...from, opening: l.opening }, to, lines, ...(cond ? { cond } : {}) });
    if (r.ok) { this.keepOpenings(to.escrow, r.openings); this.keepOpenings(from.escrow, [r.rem]); }
    await this.caughtUp();
    return r;
  }
  /**
   * A hidden move of our line (ADR 0095): a fact of the source deal has taken it into the note tree; we move it into the destination
   * deal, which we know from the party (escrow, terms, salt — their hash was named by the fact). back — after the deadline: everything to ourselves
   * (to = null: the destination need not be known).
   * Signed with our key in the destination deal (bind before the call); back — with a one-time key.
   */
  async moveHidden(from: { escrow: string; line: number }, to: { escrow: string; terms: string; salt: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string } | null,
    lines: (LineTo & { payout: number })[], o: { cond?: { min: number; salt: string }; back?: boolean } = {}): Promise<TxResult> {
    const l = this.deals.get(from.escrow)?.lines[from.line];
    if (!l?.opening) throw new Error('we do not have the opening of this line');
    if (!l.hidden) throw new Error('the line was not taken out by a hidden move');
    const signer = o.back || !to ? generateKeyPair() : this.keyFor(to.escrow);
    const r = await (this.walletOf(l.opening.payer.owner) ?? this.wallet).moveHidden(signer, { opening: l.opening, leaf: { index: l.hidden.pool_index, until: l.hidden.until, commit: l.hidden.commit }, to, lines, ...(o.cond ? { cond: o.cond } : {}), ...(o.back ? { back: true } : {}) });
    if (r.ok && to && r.openings.length) this.keepOpenings(to.escrow, r.openings);
    if (r.ok || /already spent/.test(r.error ?? '')) this.hiddenDone(l.opening.cm);
    return r;
  }
  // ---------- hidden move: taking back at the deadline (ADR 0095) ----------
  private backTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Our line has gone into the tree: remember it and set a one-shot trigger for the deadline — if not moved on, it comes back to us. */
  private keepHidden(escrow: string, op: LineOpening, h: { pool_index: number; until: number; commit: string }) {
    if (!this.owns(op.payer.owner) || this.saved.hidden_done?.[op.cm]) return;
    (this.saved.hidden ??= {})[op.cm] = { escrow, opening: op, ...h };
    this.persist();
    this.armBack(op.cm);
  }
  private armBack(cm: string, delay?: number) {
    const h = this.saved.hidden?.[cm];
    if (!h || this.closed) return;
    clearTimeout(this.backTimers.get(cm));
    this.backTimers.set(cm, setTimeout(() => void this.takeBack(cm), delay ?? Math.max(0, h.until - Date.now()) + 1500));
  }
  private hiddenDone(cm: string) {
    clearTimeout(this.backTimers.get(cm)); this.backTimers.delete(cm);
    delete this.saved.hidden?.[cm]; (this.saved.hidden_done ??= {})[cm] = true; this.persist();
  }
  private backTries = new Map<string, number>();
  private async takeBack(cm: string) {
    const h = this.saved.hidden?.[cm];
    if (!h) return;
    const r = await (this.walletOf(h.opening.payer.owner) ?? this.wallet).moveHidden(generateKeyPair(), { opening: h.opening, leaf: { index: h.pool_index, until: h.until, commit: h.commit }, to: null, lines: [], back: true })
      .catch(e => ({ ok: false, error: (e as Error).message }));
    if (r.ok || /already spent/.test(r.error ?? '')) { this.hiddenDone(cm); if (r.ok) this.emit({ escrow: h.escrow, kind: 'taken_back', change: { cm } }); return; }
    // the network clock is slightly behind ours: the deadline has not come yet by its time — once more, a little later (at most five times)
    const n = (this.backTries.get(cm) ?? 0) + 1;
    this.backTries.set(cm, n);
    if (n < 5 && /after the deadline/.test(r.error ?? '')) this.armBack(cm, 2000 * n);
  }
  /**
   * After startup: lines taken out while we were away (the deal is already closed — there will be no event) are found by the hashes of our
   * lines with one request to the network; those already known get their deadline trigger again.
   */
  /** Closed while we were away: deal → closure (replay delivers the "closed" event). */
  private missed = new Map<string, Json>();
  /**
   * After startup: for our deals that are not among the open ones and that we do not know to be closed, their outcome is fetched with one request
   * to the network (in batches of 100). Deals closed without us reach the subscriber as the "closed" event in replay.
   */
  private async recoverClosed() {
    const ids = [...new Set([...Object.keys(this.saved.bind), ...Object.keys(this.saved.openings)])].filter(id => !this.deals.has(id) && !this.saved.closed?.[id]);
    if (this.client.light) {
      // one by one, each among others: a list of ids would be a list of our deals
      for (const id of ids) { const e = await this.client.proven(['pescrow', id]).catch(() => null) as unknown as PEscrow | null; if (e?.state === 'closed') { this.missed.set(id, e.closure as Json); (this.saved.closed ??= {})[id] = true; this.client.unfollow(id); } }
      this.persist();
      return;
    }
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100);
      const u = new URL('/closed', this.client.url); u.searchParams.set('ids', part.join(','));
      const got = await fetch(u).then(r => r.json() as Promise<Record<string, Json | null>>).catch(() => ({} as Record<string, Json | null>));
      for (const id of part) { const c = got[id]; if (c) { this.missed.set(id, c); (this.saved.closed ??= {})[id] = true; } }
    }
    this.persist();
  }
  /** The outcome of a deal that closed while we were away (null — we do not know). */
  missedClosure(escrow: string): Json | null { return this.missed.get(escrow) ?? null; }

  private async recoverHidden() {
    const mine = Object.entries(this.saved.openings).flatMap(([escrow, ops]) => ops.filter(o => this.owns(o.payer.owner) && !this.saved.hidden?.[o.cm] && !this.saved.hidden_done?.[o.cm]).map(o => ({ escrow, o })));
    for (let i = 0; i < mine.length; i += 100) {
      const part = mine.slice(i, i + 100);
      const u = new URL('/hidden', this.client.url); u.searchParams.set('cm', part.map(x => x.o.cm).join(','));
      type Hidden = Record<string, { commit: string; until: number; pool_index: number } | null>;
      const got: Hidden = await (this.client.light ? this.client.hiddenOf(part.map(x => x.o.cm)) : fetch(u).then(r => r.json() as Promise<Hidden>)).catch(() => ({}));
      for (const x of part) { const h = got[x.o.cm]; if (h) (this.saved.hidden ??= {})[x.o.cm] = { escrow: x.escrow, opening: x.o, ...h }; }
    }
    this.persist();
    for (const cm of Object.keys(this.saved.hidden ?? {})) this.armBack(cm);
  }

  /** How much of our money is (or was) in this deal; null — none that we know of. */
  putIn(escrow: string): { amount: number; currency: string } | null {
    const ours = (this.saved.openings[escrow] ?? []).filter(o => this.owns(o.payer.owner));
    return ours.length ? { amount: ours.reduce((s, o) => s + o.cap, 0), currency: ours[0]!.currency } : null;
  }
  /** The openings of lines a purse of ours has put in, from the member who did it: any member can then claim the refund. */
  knowOpenings(escrow: string, ops: LineOpening[]) {
    const known = new Set((this.saved.openings[escrow] ?? []).map(o => o.cm));
    const mine = ops.filter(o => o?.escrow === escrow && !known.has(o.cm) && this.owns(o.payer?.owner) && Wallet.checkOpening(o, o.cm));
    if (mine.length) this.keepOpenings(escrow, mine);
  }
  /** Send from our wallet, topping it up from the bank account if it is connected. */
  async transfer(to: ShieldedAddress, amount: number, currency: string) { await this.ensure(amount, currency); return this.wallet.send(to, amount, currency); }

  /** These lines may have been claimed before we knew their openings. */
  private taken(escrow: string, ops: LineOpening[]) {
    if (!this.client.light) this.claimed(this.client.pool.outputs, ops);
    else if (this.deals.get(escrow)?.lines.some(l => l?.state === 'claimed' && ops.some(o => o.cm === l.cm))) void this.lookBack([escrow], 0).catch(e => console.error((e as Error).message));
  }
  private keepOpenings(escrow: string, ops: LineOpening[]) {
    (this.saved.openings[escrow] ??= []).push(...ops);
    this.persist();
    void this.followDeal(escrow);
    this.taken(escrow, ops);
    const d = this.deals.get(escrow);
    // the network may have already marked the line "to be paid out" or "to be refunded" while we were waiting for our operation's result
    if (d) for (const l of d.lines) if (l && !l.opening) { l.opening = ops.find(o => o.cm === l.cm) ?? null; if (l.opening && l.state !== 'locked' && l.state !== 'claimed') void this.autoClaim(d, l); }
  }

  /**
   * A deal fact signed with the role key. amounts — hidden amounts: the hash goes into the data, the opening
   * is encrypted for those who need the amount (the recipient and the payer). commit — a hash already shown to the other party in an act.
   */
  async fact(escrow: string, role: string, event: string, data: Record<string, Json> = {}, amounts: Record<string, { value: number; to: Did[]; commit?: SumOpening }> = {}): Promise<TxResult> {
    const key = this.keyFor(escrow);
    const openings: Record<string, NoteCipher[]> = {};
    const d = { ...data };
    for (const [field, a] of Object.entries(amounts)) {
      const c = a.commit ?? commitAmount(a.value);
      if (c.value !== a.value) throw new Error(`${field}: the hash is of another amount`);
      d[field] = c.cm;
      this.saved.amounts[c.cm] = { value: c.value, blind: c.blind };
      openings[field] = await Promise.all([...new Set(a.to)].map(to => encryptFor({ cm: c.cm, value: c.value, blind: c.blind }, to)));
    }
    this.persist();
    const fact = signFact(key, { agreement: escrow as never, role, event, data: d as Json });
    const r = await this.client.sendTx(signTx(key, { chain: this.client.chain, type: 'shield.escrow.fact', body: { fact, openings } as unknown as Json }));
    await this.caughtUp();
    return r;
  }

  // ---------- common facts (spec 12 §Common facts, ADR 0112) ----------
  /** Post a common fact under our own did: every deal whose plan refers to it is settled at once. Once per topic. */
  post(topic: string, values: Record<string, number>): Promise<TxResult> {
    return this.client.send('fact.post', { topic, values });
  }

  // ---------- threshold groups (spec 12 §Groups, ADR 0088) ----------

  /**
   * Open a group with our own key (the organizer is an organization with a passport: the network sees whose group it is and how many deals it has,
   * but neither the participants nor the amounts). id comes from our key and ref: a repeat with the same ref is the same group. At decide_at
   * the network decides the outcome.
   */
  async openGroup(ref: string, o: { min: number; max: number; decide_at: number; target?: number; currency?: string }): Promise<TxResult & { group: string }> {
    const group = Party.groupId(this.did, ref);
    const r = await this.client.sendTx(signTx(this.keys, { chain: this.client.chain, type: 'group.open', body: { group, ...o } as unknown as Json }));
    return { ...r, group };
  }
  static groupId(owner: Did, ref: string): string { return hashId({ group: ref, owner }); }
  /** Admit a deal to the group (organizer only): after checking the payment. The operation is from this deal's allowance. */
  joinGroup(group: string, escrow: string): Promise<TxResult> {
    return this.client.sendTx(signTx(this.keys, { chain: this.client.chain, type: 'group.join', body: { group, escrow } as unknown as Json }));
  }
  /**
   * Prove the amount of a group's batch (a group by amount): the contributions are deals of the group with the minimum amount and salt of the hidden condition
   * of their lock (up to GROUP_N); the sum is not below the batch threshold floor. The network sees only the hashes of the conditions and the threshold.
   */
  async proveGroupSum(group: string, items: { escrow: string; min: number; salt: string }[], currency: string, floor: number, batch = 0): Promise<TxResult> {
    const { proof, inputs } = await proveGroupSum(items, currency, floor);
    return this.client.sendTx(signTx(this.keys, { chain: this.client.chain, type: 'group.sum', body: { group, batch, members: items.map(i => i.escrow), proof, inputs } as unknown as Json }));
  }

  // ---------- hidden review (spec 07 §Hidden review, ADR 0064) ----------

  /**
   * Add a ticket for a closed deal: a leaf in the tree of the subject of the future review. This SHOULD be done at closing, and the review
   * written later: the more tickets in the tree by the time of the review, the less it reveals about the author.
   * link — that party's deal key link (a quote with deal_key_proof or a DealKeyBinding).
   */
  async ticket(escrow: string, o: { role: string; subjectRole: string; subject: Did; link: Json }): Promise<TxResult> {
    if (this.saved.tickets?.[escrow]) return { id: '' as never, ok: true, error: null, height: 0 };
    const key = this.keyFor(escrow), t = newTicketSecret();
    const r = await this.client.sendTx(signTx(key, { chain: this.client.chain, type: 'review.ticket', body: { escrow, role: o.role, subject_role: o.subjectRole, subject: o.subject, link: o.link, secret_hash: t.secret_hash } as unknown as Json }));
    if (r.ok) { (this.saved.tickets ??= {})[escrow] = { secret: t.secret, subject: o.subject, role: o.subjectRole }; this.persist(); }
    return r;
  }
  hasTicket(escrow: string): boolean { return !!this.saved.tickets?.[escrow]; }
  /** A hidden review by a deal's ticket: signed with a fresh key, the proof does not name the deal. */
  async hiddenReview(escrow: string, o: { rating: number; text: string; key: KeyPair; minSet?: number }) {
    const t = this.saved.tickets?.[escrow];
    if (!t) throw new Error('there is no ticket for this deal: call ticket() first');
    return signHiddenReview(this.client.url, { secret: t.secret, subject: t.subject, rating: o.rating, text: o.text, key: o.key, ...(o.minSet !== undefined ? { minSet: o.minSet } : {}) });
  }

  // ---------- network events ----------
  /** Everything the network has told us so far is proven and in our view: after our own operation the deal is already as the network has it. */
  caughtUp(): Promise<void> { return this.queue; }
  private enqueue(escrow: string, ch: Record<string, Json>) {
    this.queue = this.queue.then(() => this.apply(escrow, ch)).catch(() => { /* a corrupted event does not break the party */ });
  }

  private emit(e: DealEvent) { for (const fn of this.listeners) { try { fn(e); } catch { /* */ } } this.wallet.wake(); }   // whoever waits for a deal's state is told after it has been proven

  /** What the network has proven about a deal: refreshed when an event says more than it does. */
  private proofs = new Map<string, PEscrow>();
  /** The node is not trusted: what it says about our deal MUST be in the state signed by the validators. */
  private async proveChange(escrow: string, ch: Record<string, Json>) {
    const rank: Record<LineState, number> = { locked: 0, released: 1, refundable: 1, claimed: 2 };
    const same = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);
    const holds = (e: PEscrow): boolean => {
      const lines = (Array.isArray(ch.lines) ? ch.lines : []) as unknown as { index: number; payout?: number; funder?: string; cm?: string }[];
      if (!lines.every(l => { const x = e.lines[l.index]; return !!x && (l.cm === undefined || x.cm === l.cm) && (l.payout === undefined || x.payout === l.payout) && (l.funder === undefined || x.funder === l.funder); })) return false;
      switch (ch.kind) {
        case 'opened': return same(e.plan, ch.plan) && same(e.keys, ch.keys) && (ch.funded_at === undefined || ch.funded_at === e.funded_at);
        case 'drawn': return e.drawn === ch.key;
        case 'fact': return [...e.facts, ...(e.appeal ? [e.appeal.ruling] : [])].some(x => same(x.fact, ch.fact));
        case 'standing': return !!e.appeal || (e.standing ? e.standing.until === ch.until : e.facts.some(x => x.fact.event === 'ruling'));
        case 'appealed': return e.appeal?.key === ch.key;
        case 'stands': return !e.standing && e.drawn === ch.key && (e.appeal?.outcome ?? null) === ch.outcome;
        case 'deposit': return e.deposits.some(x => x.role === ch.role && x.amount === ch.min && (ch.cond === undefined || x.cond === ch.cond));
        case 'released': case 'refundable': case 'claimed': {
          const l = e.lines[ch.index as number];
          return !!l && rank[l.state] >= rank[ch.kind] && (l.state !== ch.kind || ch.src_cm === undefined || l.src_cm === ch.src_cm);
        }
        case 'moved': return e.lines[ch.index as number]?.state === 'claimed';
        case 'closed': return e.state === 'closed' && same(e.closure, ch.closure ?? null);
        default: return true;
      }
    };
    const had = this.proofs.get(escrow);
    if (had && holds(had)) return;
    for (let attempt = 0; ; attempt++) {
      try {
        const e = await this.client.proven(['pescrow', escrow]) as unknown as PEscrow | null;
        if (e) { this.proofs.set(escrow, e); if (holds(e)) return; }
        throw new Error(`the network state does not confirm the event ${String(ch.kind)} of the deal ${escrow}`);
      } catch (e) {
        if (attempt >= 2) { console.error((e as Error).message); this.emit({ escrow, kind: 'unproven', change: ch }); throw e; }
        await new Promise(r => setTimeout(r, reconnectPause(attempt)));
      }
    }
  }
  /** Whether we are in this deal: only such deals are worth asking for a proof. */
  private ours(escrow: string, keys: unknown): boolean {
    return this.saved.bind[escrow] !== undefined || this.saved.expect?.[escrow] !== undefined || !!this.saved.openings[escrow]?.length || Object.values((keys ?? {}) as Record<string, Did>).includes(this.keys.did);
  }

  /** What is encrypted for us or for a purse of ours. */
  private async decrypt<T>(c: NoteCipher): Promise<T | null> {
    for (const k of [this.keys, ...[...this.purses.values()].map(p => p.keys)]) { const x = await decryptFor<T>(c, k); if (x) return x; }
    return null;
  }

  private async apply(escrow: string, ch: Record<string, Json>) {
    let d = this.deals.get(escrow);
    const kind = ch.kind as string;
    let proven = this.ours(escrow, d?.keys ?? ch.keys);
    if (proven) await this.proveChange(escrow, ch);
    const addLines = async (raw: { index: number; payout: number; funder: string; cm: string; opening: NoteCipher | null; copy?: NoteCipher | null; appeal?: true }[]) => {
      for (const l of raw) {
        if (!d || d.lines[l.index]) continue;
        let op = (this.saved.openings[escrow] ?? []).find(o => o.cm === l.cm) ?? null;
        // the opening goes to the recipient; its copy — to the payer when the line was not created by them (ADR 0097), to whoever arranged the deal for another (ADR 0147)
        for (const c of [l.opening, l.copy]) {
          if (op || !c) continue;
          const seat = this.seats.get(escrow);
          const x = await this.decrypt<LineOpening>(c) ?? (seat ? await decryptFor<LineOpening>(c, seat.keys) : null);
          if (x && x.cm === l.cm && x.index === l.payout && Wallet.checkOpening(x, l.cm)) { op = x; (this.saved.openings[escrow] ??= []).push(x); this.persist(); this.taken(escrow, [x]); }
        }
        // while we were waiting for the decryption, the result of our own operation may have saved this line's opening
        op ??= (this.saved.openings[escrow] ?? []).find(o => o.cm === l.cm) ?? null;
        if (op && !proven) { await this.proveChange(escrow, ch); proven = true; }
        d.lines[l.index] = { index: l.index, payout: l.payout, funder: l.funder, cm: l.cm, state: 'locked', src_cm: ZERO, opening: op, ...(l.appeal ? { appeal: true as const } : {}) };
        // a hidden condition named in the plan is proven to the network, currency included (ADR 0087); one that is not in the plan proves nothing
        // what we put in ourselves we know (a cover in securities); a remainder of a moved line is in the currency of that line: the circuit keeps it
        const wrong = (op && !this.owns(op.payer.owner) && this.taxWrong(d, op)) || (op && kind !== 'moved' && !this.owns(op.payer.owner) && !(typeof ch.cond === 'string' && canonicalString(d.plan as unknown as Json).includes(ch.cond)) ? this.lineWrong(escrow, op) : undefined);
        if (wrong) { d.lines[l.index]!.wrong = wrong; this.emit({ escrow, kind: 'mismatch', change: ch, line: d.lines[l.index]! }); continue; }
        if (op) this.emit({ escrow, kind: 'line', change: ch, line: d.lines[l.index]! });
      }
    };
    if (kind === 'opened') {
      if (d) return;
      // opened not under the agreement (one's own key in the arbiter role, a different plan) — this is not our deal: we do not fulfill it
      const want = this.saved.expect?.[escrow];
      if (want !== undefined && canonicalString({ plan: ch.plan, keys: ch.keys }) !== want) { this.emit({ escrow, kind: 'mismatch', change: ch }); return; }
      d = { id: escrow, plan: ch.plan as unknown as PlanPublic, keys: ch.keys as Record<string, Did>, lines: [], facts: [], closed: false, closure: null, ...(typeof ch.funded_at === 'number' ? { funded_at: ch.funded_at } : {}) };
      this.deals.set(escrow, d);
      await addLines(ch.lines as never);
    } else if (!d) return;
    else if (kind === 'moved') {
      const l = d.lines[ch.index as number];
      if (l) l.state = 'claimed';
      await addLines(ch.lines as never);
    }
    else if (kind === 'hidden') {
      for (const x of (ch.lines ?? []) as unknown as { index: number; leaf: string; pool_index: number }[]) {
        const l = d.lines[x.index];
        if (!l) continue;
        l.state = 'claimed'; l.hidden = { leaf: x.leaf, pool_index: x.pool_index, until: Number(ch.until), commit: String(ch.commit) };
        if (l.opening) this.keepHidden(escrow, l.opening, l.hidden);
        this.emit({ escrow, kind, change: ch, line: l });
      }
      return;
    }
    else if (kind === 'drawn') d.drawn = ch.key as Did;
    else if (kind === 'standing') d.standing = { until: Number(ch.until) };
    else if (kind === 'appealed') {
      d.former = ch.key as Did; delete d.drawn; delete d.standing;
      if (typeof ch.until === 'number') d.standing = { until: ch.until, by: String(ch.role) };
      await addLines(ch.lines as never);
    } else if (kind === 'stands') { delete d.standing; d.drawn = ch.key as Did; }
    else if (kind === 'deposit') { await addLines(ch.lines as never); (d.deposits ??= []).push({ role: String(ch.role), min: Number(ch.min ?? 0) }); }
    else if (kind === 'fact') {
      const f = ch.fact as unknown as Fact;
      // the ruling on an appeal takes the place of the first one
      if (d.former && f.event === 'ruling' && f.role === d.plan.draw?.role) d.facts = d.facts.filter(x => x.sig === f.sig || x.event !== 'ruling' || x.role !== f.role);
      if (!d.facts.some(x => x.sig === f.sig)) d.facts.push(f);
      for (const list of Object.values((ch.openings ?? {}) as unknown as Record<string, NoteCipher[]>)) for (const c of list) {
        const x = await this.decrypt<{ cm: string; value: number; blind: string }>(c);
        if (x && typeof x.cm === 'string') { this.saved.amounts[x.cm] = { value: x.value, blind: x.blind }; this.persist(); }
      }
      // the hidden amount may have been needed to claim a line that is already released
      for (const l of d.lines) if (l?.state === 'released') void this.autoClaim(d, l);
    } else if (kind === 'released' || kind === 'refundable' || kind === 'claimed') {
      const l = d.lines[ch.index as number];
      if (l) { l.state = kind as LineState; if (typeof ch.src_cm === 'string') l.src_cm = ch.src_cm; }
      if (l && kind !== 'claimed') void this.autoClaim(d, l);
    } else if (kind === 'closed') { d.closed = true; d.closure = (ch.closure ?? null) as Json; (this.saved.closed ??= {})[escrow] = true; this.persist(); this.client.unfollow(escrow); }
    const at = kind === 'fact' ? d.facts.findIndex(x => x.sig === (ch.fact as unknown as Fact).sig) : -1;
    this.emit({ escrow, kind, change: ch, ...(at >= 0 ? { first: isFirst(d.facts, at) } : {}), ...(typeof ch.index === 'number' && d.lines[ch.index] ? { line: d.lines[ch.index]! } : {}) });
  }

  /**
   * Secret ballot (ADR 0100): a vote from a one-time key with the person's tag — one person, one vote. The person
   * must be on the network's roll (enroll with a passport that says which person it is about, ADR 0163) when the ballot is opened. The result comes as a network event at the deadline or from the ballot itself.
   * Hidden votes (ADR 0161) are revealed by the party itself at the deadline: it must be on the network at some moment of the time given for that.
   */
  async vote(ballot: string, choice: number): Promise<TxResult> {
    const b = await this.ballot(ballot);
    if (!b) throw new Error('no such ballot');
    if (!Number.isInteger(choice) || choice < 0 || choice >= b.options.length) throw new Error('choice: option number');
    const circle = b.circle ? await this.client.proven(['circle', ballot]) as string[] | null : undefined;
    if (circle === null) throw new Error('the ballot is closed');
    if (b.asset !== undefined) throw new Error('securities vote in this ballot: voteShares');
    if (!b.hidden) return this.client.sendTx(await this.wallet.voteTx(ballot, choice, circle ? { circle } : {}));
    const salt = hex(randomField());
    const tx = await this.wallet.voteTx(ballot, choice, { salt, ...(circle ? { circle } : {}) });
    // written down before it is sent: a vote whose opening is lost cannot be counted
    ((this.saved.votes ??= {})[ballot] ??= []).push({ nf: (tx.body as unknown as { inputs: { nf: string } }).inputs.nf, choice, salt }); this.persist();
    return this.client.sendTx(tx);
  }
  // ---------- votes given to somebody else, votes by securities (spec 12 §Secret ballot, ADR 0166) ----------
  /** Our one-time key for a vote somebody wants to give us: one per person who gives it (from — any name we know them by), so that nobody sees two votes together. */
  voteKey(ballot: string, from: string): Did { return this.dealKey(`vote:${ballot}:${from}`).did; }
  /** Give our own vote to the holder of this key: they choose. We may still vote ourselves, and then only our vote counts. */
  async giveVote(ballot: string, to: Did): Promise<VoteProxy> {
    const b = await this.openFor(ballot);
    if (b.asset !== undefined) throw new Error('securities vote in this ballot: giveShares');
    return this.wallet.voteProxy(ballot, to, b.circle ? await this.client.proven(['circle', ballot]) as string[] : undefined);
  }
  /** Vote for whoever has given us the vote; from — the name voteKey was called with. */
  async voteFor(from: string, p: VoteProxy, choice: number): Promise<TxResult> {
    const key = this.dealKey(`vote:${p.ballot}:${from}`), b = await this.openFor(p.ballot, choice);
    if (p.v !== 0 || p.to !== key.did) throw new Error('the vote was not given to our key');
    const right = 'deal' in p ? { deal: p.deal, min: p.min, salt: p.salt, proxy: p.sig } : { proof: p.proof, inputs: p.inputs, proxy: true };
    return this.cast(key, p.ballot, b, choice, 'deal' in p ? shareTag(p.deal) : p.inputs.nf, right);
  }
  /**
   * Vote with securities: units of them stand still in a deal with ourselves until the end of the ballot, one unit — one vote. How many units voted for what is visible, whose they
   * are is not. The same units already locked (an interrupted vote, a vote given to somebody) are used again.
   */
  async voteShares(ballot: string, choice: number, units: number): Promise<TxResult> {
    const b = await this.openFor(ballot, choice), s = await this.lockShares(ballot, b, units);
    const r = await this.cast(this.keyFor(s.deal), ballot, b, choice, shareTag(s.deal), { deal: s.deal, min: s.min, salt: s.salt });
    if (r.ok) { s.done = true; this.persist(); }
    return r;
  }
  /** Give the votes of our securities to the holder of this key. */
  async giveShares(ballot: string, to: Did, units: number): Promise<VoteProxy> {
    const s = await this.lockShares(ballot, await this.openFor(ballot), units);
    return { v: 0, ballot, to, deal: s.deal, min: s.min, salt: s.salt, sig: signShareProxy(this.keyFor(s.deal), ballot, to) };
  }
  private async openFor(ballot: string, choice?: number): Promise<Ballot> {
    const b = await this.ballot(ballot);
    if (!b) throw new Error('no such ballot');
    if (b.closed) throw new Error('the ballot is closed');
    if (choice !== undefined && (!Number.isInteger(choice) || choice < 0 || choice >= b.options.length)) throw new Error('choice: option number');
    return b;
  }
  private async lockShares(ballot: string, b: Ballot, units: number) {
    if (b.asset === undefined) throw new Error('people vote in this ballot, not securities');
    const mine = (this.saved.shares ??= {})[ballot] ??= [], held = mine.find(s => s.min === units && !s.done && this.deal(s.deal));
    if (held) return held;
    const deal = hashId({ vote: crypto.randomUUID() } as unknown as Json), s: { deal: string; min: number; salt: string; done?: boolean } = { deal, min: units, salt: hex(randomField()) }, ref = `shares:${deal}`;
    this.bind(ref, deal);
    mine.push(s); this.persist();
    const r = await this.lock(deal, { plan: votePlan(b.close_at), keys: { [HOLDER_ROLE]: this.dealKey(ref).did }, currency: b.asset, lines: [{ cap: units, to: this.wallet.address }], cond: { min: units, salt: s.salt } });
    if (!r.ok) throw new Error(`the securities were not locked: ${r.error}`);
    return s;
  }
  private cast(key: KeyPair, ballot: string, b: Ballot, choice: number, nf: string, right: Record<string, unknown>): Promise<TxResult> {
    let vote: Record<string, unknown> = { choice };
    if (b.hidden) {
      const salt = hex(randomField());
      vote = { commit: voteCommit(ballot, choice, salt) };
      ((this.saved.votes ??= {})[ballot] ??= []).push({ nf, choice, salt }); this.persist();
    }
    return this.client.sendTx(signTx(key, { chain: this.client.chain, type: 'vote.cast', body: { ballot, ...vote, ...right } as unknown as Json }));
  }
  /** The ballot as the network has it, with a proof. */
  async ballot(ballot: string): Promise<Ballot | null> { return await this.client.proven(['ballot', ballot]) as Ballot | null; }
  private revealing = new Map<string, { stop(): void }>();
  /** Reveal our hidden vote if the time has come; what has been counted or can no longer be is forgotten. */
  private reveal(ballot: string) {
    if (!this.saved.votes?.[ballot]) return;
    this.revealing.get(ballot)?.stop();          // it may be looking at the state before this event
    const done = () => { this.revealing.delete(ballot); if (this.closed) return; delete this.saved.votes?.[ballot]; this.persist(); };
    this.revealing.set(ballot, keepTrying(async () => {
      if (this.closed) return;
      const b = await this.ballot(ballot);
      if (!b || b.closed) return done();
      if (!b.hidden || b.hidden.reveal_until === null) { this.revealing.delete(ballot); return; }       // the network will tell when
      const sealed = b.hidden.sealed, ours = (this.saved.votes?.[ballot] ?? []).filter(v => sealed[v.nf] === voteCommit(ballot, v.choice, v.salt));
      // there may be several: our own, those given to us, those of our securities
      for (const own of ours) {
      const r = await this.client.sendTx(signTx(generateKeyPair(), { chain: this.client.chain, type: 'vote.reveal', body: { ballot, nf: own.nf, choice: own.choice, salt: own.salt } }));
      if (!r.ok) throw new Error(r.error ?? 'the vote was not revealed');          // looked at anew next time
      }
      done();
    }));
  }

  /** Claim our line: a payout if we are the recipient, a refund if we put it in. */
  private async autoClaim(d: DealView, l: DealLine) {
    const op = l.opening;
    if (!op || this.claiming.has(l.cm)) return;
    let mode: 0 | 1 | null = null;
    if (l.state === 'released' && this.owns(op.recipient.owner)) mode = 0;
    if (l.state === 'refundable' && this.owns(op.payer.owner)) mode = 1;
    if (mode === null) return;
    // the fee of a drawn role is only for the one it is due to: all the parties read the line
    if (mode === 0 && d.plan.draw?.role === d.plan.payouts[l.payout]?.to) { const due = l.appeal ? d.drawn : d.former ?? d.drawn; let me: Did | null = null; try { me = this.keyFor(d.id).did; } catch { /* not a side */ } if (due !== undefined && me !== due) return; }
    let src: { value: number; blind: string } | undefined;
    if (mode === 0 && l.src_cm !== ZERO) { const a = this.saved.amounts[l.src_cm]; if (!a) return; src = a; }   // waiting for the amount's opening
    this.claiming.add(l.cm);
    const w = () => this.walletOf(mode === 0 ? op.recipient.owner : op.payer.owner)!;
    let key: KeyPair;
    try { key = this.keyFor(d.id); } catch { key = w().purse ? generateKeyPair() : this.keys; }   // a refund to a purse: any member claims it, none is named
    // a taxable payout (ADR 0099): the rate table comes from a one-time request to the network at the moment of the claim
    const taxed = !!d.plan.payouts[l.payout]?.tax;
    const run = async () => {
      const tax = taxed ? (await this.client.proven(['tax']) ?? []) as unknown as TaxRate[] : undefined;
      if (tax && mode === 0) {
        const table = hex(taxCommitment(tax));
        (this.saved.tax_tables ??= {})[table] ??= tax.map(r => ({ currency: r.currency, rates: r.rates, owner: r.owner, key_cm: r.key_cm, treasury: r.treasury, ...(r.url ? { url: r.url } : {}) }));
        (this.saved.taxed ??= {})[l.cm] = { line: d.lines.findIndex(x => x?.cm === l.cm), amount: src ? Math.min(op.cap, src.value) : op.cap, table }; this.persist();
      }
      return w().claimLine(key, { opening: op, line: l.index, mode: mode!, drawn: mode === 0 && d.plan.draw?.role === d.plan.payouts[l.payout]!.to, ...(src ? { src } : {}), ...(tax ? { tax, tax_terms: d.plan.payouts[l.payout]!.tax! } : {}) });
    };

    this.inFlight++;
    const job = this.claimQueue.then(async () => {
      const safe = () => run().catch(e => ({ ok: false, error: (e as Error).message }) as TxResult);
      let r = await safe();
      if (!r.ok && !/already claimed/.test(r.error ?? '')) r = await safe();      // one retry: a network or node failure
      if (!r.ok && !/already claimed/.test(r.error ?? '')) { this.claiming.delete(l.cm); console.error(`line ${l.index} of deal ${d.id.slice(7, 15)}: ${r.error}`); }
      // it came to a former address: on to the present one, before whoever may hold the former secret
      const from = w();
      if (r.ok && from !== this.current && !from.purse) { await from.flush(); void this.passOn(from); }
    });
    this.claimQueue = job.catch(() => {});
    await job.catch(() => {});
    this.inFlight--;
    for (const c of this.idleChecks) c();
  }

  /** The network as our node sees it: the network's did and the current validators (to check certificates, spec 07). */
  async trustedChain(): Promise<{ chain: Did; validators: Did[] }> {
    const s = await (await fetch(new URL('/status', this.client.url))).json() as { ledger: Did; validators: Did[] };
    return { chain: s.ledger, validators: s.validators };
  }

  /** A deal's closure certificate — the closure signed by the network's validators (for reviews, spec 07). */
  async closureCert(escrow: string): Promise<ClosureCert> {
    const res = await fetch(new URL(`/closure?id=${encodeURIComponent(escrow)}`, this.client.url));
    if (!res.ok) throw new Error('the deal is not closed yet');
    return await res.json() as ClosureCert;
  }

  /** How many lines we are still entitled to claim (released but not claimed) and how many we are claiming now. */
  pending(): number {
    let n = this.inFlight;
    for (const d of this.deals.values()) for (const l of d.lines) {
      if (!l?.opening || this.claiming.has(l.cm)) continue;
      if ((l.state === 'released' && this.owns(l.opening.recipient.owner) && (l.src_cm === ZERO || this.saved.amounts[l.src_cm])) || (l.state === 'refundable' && this.owns(l.opening.payer.owner))) n++;
    }
    return n;
  }
  /** Wait until all the lines due to us are claimed and the wallet has seen their notes (by events, without polling). */
  idle(): Promise<void> {
    const done = async () => { await this.queue; await this.claimQueue; await this.wallet.flush(); return this.pending() === 0; };
    return new Promise(res => {
      const check = () => { void done().then(ok => { if (ok) { off(); res(); } }); };
      const off = this.on(check);
      this.idleChecks.add(check);
      const offAll = () => this.idleChecks.delete(check);
      void done().then(ok => { if (ok) { off(); offAll(); res(); } });
    });
  }
  private idleChecks = new Set<() => void>();
  private inFlight = 0;

  private closed = false;
  close() { this.closed = true; this.oneTimes.clear(); for (const [wake, cancel] of this.pauses) { cancel(); wake(); } this.pauses.clear(); for (const t of this.backTimers.values()) clearTimeout(t); this.backTimers.clear(); for (const r of this.revealing.values()) r.stop(); this.client.close(); }

  // ---------- one-time wallet (spec 12 §Shielded wallets, ADR 0066) ----------
  /**
   * A one-time wallet on the key keys: a deal with it names neither the owner's did nor their address — in the escrow lines
   * the payer is this wallet. The operation limit and audit copies are the owner's. Money comes into it by a shielded transfer.
   */
  oneTime(keys: KeyPair, ref: string): Promise<Party> {
    return Party.open({ dir: join(this.dir, 'one-time', ref.replace(/[^\w.-]/g, '_')), keys, url: this.client.url, chain: this.client.chain, of: this, ...(this.opts ? { light: this.opts } : {}) });
  }
  /** Transfer everything in this wallet to an address (for example, the remainder of a one-time wallet to the owner). */
  async sweep(to: ShieldedAddress): Promise<void> {
    await this.idle();
    for (const [cur, v] of Object.entries(this.wallet.balances())) if (v > 0) {
      const r = await this.wallet.send(to, v, cur);
      if (!r.ok) throw new Error(`transfer of the remainder: ${r.error}`);
    }
  }
}

/**
 * A fact by a role key, without hidden amounts: this is how a staff member's device that got the role key from the organization's
 * node submits a fact (spec 01 §Organization staff, ADR 0063). client — a network connection with the device's own key.
 */
export function sendFact(client: ChainClient, key: KeyPair, f: { escrow: string; role: string; event: string; data?: Record<string, Json> }): Promise<TxResult> {
  const fact = signFact(key, { agreement: f.escrow as never, role: f.role, event: f.event, data: (f.data ?? {}) as Json });
  return client.sendTx(signTx(key, { chain: client.chain, type: 'shield.escrow.fact', body: { fact, openings: {} } as unknown as Json }));
}
