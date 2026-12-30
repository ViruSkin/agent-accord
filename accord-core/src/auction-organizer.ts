// Auction organizer (ADR 0084, profile auction/v0) — shared by nodes and agents: lot, quote to a bidder, acceptance of
// the bidder's deal (deposit and bid commitment, before closing), reveals from network facts, result — by a one-shot
// trigger when the reveal period has ended for all bidders. What is sold and how is up to the sphere: it plugs the
// auction into its behavior. The owner (an organization's node or a person's agent) provides only the keys, the folder,
// its deals and facts in the network.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError } from './http.ts';
import { canonicalBytes, type Json, type HashId } from './canonical.ts';
import { toB64u } from './bytes.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Envelope } from './envelope.ts';
import type { Offer } from './agreement.ts';
import type { Quote } from './quote.ts';
import type { StoredDeal } from './provider.ts';
import { offerSeat, verifySeat, withoutSeat } from './arbitration.ts';
import { AUCTION_PROFILE, BID_PAYOUT, bidPlan, signAuctionResult, ruleOf, ruleErrors, revealAt, judgementOk, type Judgement, type BidValues, auctionOrder, expectedMark, type AuctionLot, type AuctionResult, type AuctionBid } from './auction.ts';

/** Deal event in the network — what the organizer needs. */
export interface AuctionDealEvent { escrow: string; kind: string; change: Record<string, Json>; line?: { payout: number; opening?: { cap: number; recipient: { owner: string } } | null } }
/** Auction owner: a node or an agent. */
export interface AuctionHost {
  did: Did; keys: KeyPair; dir: string;
  dealKey(ref: string): Did;
  payTo(): { owner: string } & Record<string, unknown>;
  /** The shielded address of the arbiter's seat. */
  seatAddress(seat: KeyPair): Json;
  /** Our deal by id (the stored agreement). */
  deal(id: string): StoredDeal | null | undefined;
  /** Time the deal was locked in the network. */
  fundedAt(id: string): number | undefined;
  fact(id: string, event: string, data: Record<string, Json>, role: string): Promise<{ ok: boolean; error?: string | null }>;
  /** Deposit in the deal (guarantee of the arbiter fee in a dispute). */
  deposit(id: string, role: string, currency: string, lines: { payout: number; cap: number; to: Json }[]): Promise<{ ok: boolean; error?: string | null }>;
  /** All our deals (after a restart — to find the bids for a lot). */
  deals(): StoredDeal[];
  /** The deal in the network as our side sees it (snapshot on connection): lines and facts. */
  view(id: string): DealSnapshot | undefined;
}
/** Snapshot of the deal in the network: lines (with the opening if we are the recipient or paid in) and facts. */
export interface DealSnapshot { lines: (AuctionDealEvent['line'] | undefined)[]; facts: Record<string, unknown>[] }

export interface AuctionOptions {
  chains: Did[];
  /** Arbiters the organizer trusts (live list). */
  arbiters: Did[];
  /** Allowed clock difference between bidder and organizer when computing the reveal period. */
  tolerance_ms?: number;
  /** Whether the bidder may take part (ADR 0167): null — yes, otherwise the reason. Asked when the bid is accepted; evidence — terms.evidence of the bid. */
  admit?(lot: AuctionLot, offer: Offer): Promise<string | null>;
  /** Which bids have a common owner (ADR 0168), asked once before the result: deal → mark, the same for related ones. */
  groups?(lot: AuctionLot, deals: string[]): Record<string, string>;
  log?: (s: string) => void;
}
/** Quote to a bidder: lot, organizer, arbiters, key and address. */
export interface LotQuoteTerms { lot: AuctionLot; arbiters: Did[]; deal_key: Did; pay_to: Json }
/** The bidder's deal: lot, bid commitment, reveal period counted from locking, payment (the bidPlan plan). */
export interface BidTerms { lot: string; commit: string; reveal_ms: number; /** What the bidder shows to be admitted, sealed for the organizer. */ evidence?: Json; payment: { chain: Did; currency: string; plan: Json; keys: Record<string, Did>; pay_to: Record<string, Json> } }
interface Bid { commit: string; reveal_ms: number; funded_at?: number; amount?: number; salt?: string; values?: BidValues; refused?: string; judged?: Judgement[] }
/**
 * A winner's place: whose it is now (rank — in the order of the result, turn — how many had it before), how the purchase goes.
 * done — the deal is concluded and the deposit has gone back: nothing more is to be bought for this place.
 */
export interface Slot { deal: string; rank: number; turn: number; price: number; settled?: boolean; bought?: boolean; credited?: boolean; done?: boolean }
interface LotState { lot: AuctionLot; bids: Record<string, Bid>; /** The judgements are in the network: no more are taken. */ judged?: true; result?: AuctionResult; slots?: Slot[]; disputes?: string[]; /** Disputes that are over: whether the organizer has lost. */ ruled?: Record<string, boolean> }

const same = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

export class Auctioneer {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly resultFns: ((r: AuctionResult) => void)[] = [];
  constructor(readonly host: AuctionHost, readonly opts: AuctionOptions) { mkdirSync(this.dir, { recursive: true }); }
  private get dir() { return join(this.host.dir, 'auctions'); }
  private file(lot: string) { return join(this.dir, `${toB64u(new TextEncoder().encode(lot))}.json`); }
  state(lot: string): LotState | null { return existsSync(this.file(lot)) ? JSON.parse(readFileSync(this.file(lot), 'utf8')) as LotState : null; }
  private save(s: LotState) { writeFileSync(this.file(s.lot.lot), JSON.stringify(s, null, 2)); }
  /** The auction result is signed and sent out with won / lost facts. */
  onResult(fn: (r: AuctionResult) => void) { this.resultFns.push(fn); }
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
  /**
   * After a restart: events missed while we were away — from the snapshot of deals in the network (deposits, reveals,
   * disputes), and again the one-shot triggers for the result and the purchase deadline. A repeated event changes
   * nothing.
   */
  async resume() {
    for (const f of readdirSync(this.dir).filter(x => x.endsWith('.json'))) {
      const s = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as LotState, lot = s.lot.lot;
      if (s.slots?.length && s.slots.every(x => x.credited || x.done)) continue;
      for (const d of this.host.deals()) {
        if (d.agreement.offer.profile !== AUCTION_PROFILE || (d.agreement.offer.terms as unknown as BidTerms)?.lot !== lot) continue;
        const v = this.host.view(d.id);
        if (!v) continue;
        for (const line of v.lines) if (line) await this.escrow({ escrow: d.id, kind: 'line', change: {}, line });
        for (const fact of v.facts) await this.escrow({ escrow: d.id, kind: 'fact', change: { fact: fact as Json } });
      }
      // stopped between choosing the reserve bidder and telling them
      const n = this.state(lot)!;
      if (!n.result) { this.arm(lot); continue; }
      for (const [i, x] of (n.slots ?? []).entries()) {
        if (x.turn > 0 && !this.host.view(x.deal)?.facts.some(y => y.event === 'won')) { const f = await this.offerTo(n.result, x, i); if (!f.ok) this.opts.log?.(`auction ${lot}: offer to reserve ${x.deal}: ${f.error}`); }
        this.armLapse(lot, i);
      }
    }
  }

  /** Open a lot. */
  open(lot: AuctionLot) {
    if (this.state(lot.lot)) throw new Error('this lot already exists');
    if (!(Date.parse(lot.closes_at) > Date.now()) || lot.min_price <= 0 || lot.deposit <= 0 || lot.reveal_ms <= 0 || lot.pay_ms <= 0) throw new Error('lot: closing must be in the future, amounts and periods greater than zero');
    const bad = ruleErrors(lot);
    if (bad.length) throw new Error(`lot: ${bad.join('; ')}`);
    if (lot.reserve !== undefined && !(Number.isSafeInteger(lot.reserve) && lot.reserve > 0)) throw new Error('lot: reserve is an integer greater than zero');
    this.save({ lot, bids: {} });
  }
  /** Deal of the bidder being sold to (after the result): the winner of this place, or a reserve bidder offered it after a failed purchase. */
  winner(lot: string, slot = 0): { deal: HashId; bidder: Did; price: number; values?: BidValues } | null {
    const s = this.state(lot), cur = s?.slots?.[slot], d = cur && this.host.deal(cur.deal as HashId), v = cur && s!.result!.bids.find(b => b.deal === cur.deal)?.values;
    return cur && d ? { deal: cur.deal as HashId, bidder: d.agreement.offer.roles.bidder!, price: cur.price, ...(v ? { values: v } : {}) } : null;
  }
  /** How much the winner pays on purchase: the price minus the deposit — the deposit is credited (ADR 0084). */
  due(lot: string, slot = 0): { price: number; credit: number } | null {
    const s = this.state(lot), w = this.winner(lot, slot);
    return s && w ? { price: w.price - s.lot.deposit, credit: s.lot.deposit } : null;
  }
  private put(lot: string, slot: number, x: Partial<Slot>) { const s = this.state(lot)!; s.slots![slot] = { ...s.slots![slot]!, ...x }; this.save(s); }
  private async mark(lot: string, event: 'settled' | 'bought' | 'credited', slot: number, done = false) {
    const x = this.state(lot)?.slots?.[slot];
    if (!x || x.settled || x.credited || x[event]) return;
    const f = await this.host.fact(x.deal, event, {}, 'organizer');
    if (f.ok) this.put(lot, slot, { [event]: true, ...(done ? { done } : {}) });
    this.opts.log?.(`auction ${lot}: ${event} ${f.ok ? 'marked' : `not marked: ${f.error}`}`);
    if (f.ok && (done || event === 'credited')) await this.release(lot);
  }
  /** Place in the result order of the next bid in the reserve. */
  private nextRank(s: LotState) { return Math.max(s.result!.winners ?? 1, ...s.slots!.map(x => x.rank + 1)); }
  /** All purchases are complete — the reserve is no longer needed: deposits go back at once, not at the last deadline. */
  private async release(lot: string) {
    const s = this.state(lot)!, r = s.result!;
    if (!r.reserve || !s.slots!.every(x => x.credited || x.done)) return;
    for (const b of auctionOrder(r.bids, ruleOf(r)).slice(this.nextRank(s), (r.winners ?? 1) + r.reserve)) {
      const f = await this.host.fact(b.deal, 'lost', { result: r as unknown as Json }, 'organizer');
      if (!f.ok) this.opts.log?.(`auction ${lot}: reserve ${b.deal} not released: ${f.error}`);
    }
  }
  /**
   * Offer the place to the next in the reserve: the purchase failed (deadline passed or settled). A won fact in its deal
   * — with the result and the list of those ahead of it (the agent checks the order). The price is its bid, the deposit
   * is credited the same way. No reserve — null.
   */
  async next(lot: string, slot = 0): Promise<HashId | null> {
    const s = this.state(lot), cur = s?.slots?.[slot];
    if (!s?.result || !cur || cur.credited || cur.done || (cur.bought && !cur.settled)) return null;
    const rank = this.nextRank(s), b = auctionOrder(s.result.bids, ruleOf(s.result))[rank];
    if (!b || rank >= (s.result.winners ?? 1) + (s.result.reserve ?? 0)) { this.opts.log?.(`auction ${lot}: purchase failed, no reserve left`); return null; }
    // the buyer changes before the bidder learns of it: they may come for the quote at that very moment
    const x: Slot = { deal: b.deal, rank, turn: cur.turn + 1, price: b.amount! };
    s.slots![slot] = x; this.save(s);
    const f = await this.offerTo(s.result, x, slot);
    if (!f.ok) { const n = this.state(lot)!; n.slots![slot] = cur; this.save(n); this.opts.log?.(`auction ${lot}: offer to reserve ${b.deal}: ${f.error}`); return null; }
    this.opts.log?.(`auction ${lot}: purchase failed, lot offered to #${rank + 1} in order at ${b.amount}`);
    this.armLapse(lot, slot);
    return b.deal as HashId;
  }
  private offerTo(result: AuctionResult, x: Slot, slot: number) {
    return this.host.fact(x.deal, 'won', { result: result as unknown as Json, after: auctionOrder(result.bids, ruleOf(result)).slice(0, x.rank).map(b => b.deal), ...((result.winners ?? 1) > 1 ? { slot } : {}) }, 'organizer');
  }
  /** One-shot trigger for the current buyer's purchase deadline: purchase not started — the place goes to the next in the reserve. */
  private armLapse(lot: string, slot: number) {
    const s = this.state(lot), cur = s?.slots?.[slot], b = cur && s!.bids[cur.deal];
    if (!s?.result?.reserve || !cur || !b) return;
    const end = (this.host.fundedAt(cur.deal) ?? b.funded_at ?? Date.now()) + b.reveal_ms + (cur.turn + 1) * s.lot.pay_ms;
    const key = `lapse:${slot}:${lot}`;
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      const n = this.state(lot)?.slots?.[slot];
      if (n && n.deal === cur.deal && !n.bought && !n.credited && !n.settled) void this.next(lot, slot).catch(err => this.opts.log?.(`auction ${lot}: ${(err as Error).message}`));
    }, Math.max(0, end - Date.now() + 500)));
  }
  /** The winner locked the price minus the deposit: the deposit waits for the outcome of the purchase, not for the deadline. */
  bought(lot: string, slot = 0) { return this.mark(lot, 'bought', slot); }
  /** The purchase is complete: the deposit is credited to the price — to the organizer. */
  credit(lot: string, slot = 0) { return this.mark(lot, 'credited', slot); }
  /** The purchase failed through no fault of the winner: the deposit goes back to it. */
  settle(lot: string, slot = 0) { return this.mark(lot, 'settled', slot); }
  /** The winner has concluded the deal it was chosen for: the deposit goes back to it, the place is filled. */
  fulfil(lot: string, slot = 0) { return this.mark(lot, 'settled', slot, true); }

  // ---------- behavior: plugged in by the sphere ----------

  isQuote(req: Envelope) { return typeof (req.body as { auction?: unknown } | null)?.auction === 'string'; }
  async quote(req: Envelope) {
    const s = this.state(String((req.body as { auction: string }).auction));
    if (!s || s.result || Date.parse(s.lot.closes_at) <= Date.now()) throw new AccordError('not_found', 'no such open auction');
    const terms: LotQuoteTerms = { lot: s.lot, arbiters: [...this.opts.arbiters], deal_key: this.host.dealKey(`quote:${req.id}`), pay_to: this.host.payTo() as unknown as Json };
    return { profile: AUCTION_PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  async accept(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }) {
    if (ctx.roles.length !== 1 || ctx.roles[0] !== 'organizer') throw new AccordError('forbidden', 'we are the organizer in an auction');
    if (Object.keys(offer.roles).sort().join(',') !== 'bidder,organizer') throw new AccordError('forbidden', 'roles: bidder and organizer');
    try {
      // whoever the lot falls on, it is one of ours
      const seat = offerSeat(offer, k => this.host.seatAddress(k));
      if (!seat || !verifySeat(offer, seat.candidates.map(c => c.did).filter(d => this.opts.arbiters.includes(d)), k => this.host.seatAddress(k))) throw new Error('no arbiter');
    } catch (e) { throw new AccordError('forbidden', `the arbiter: ${(e as Error).message}`); }
    const q = ctx.myQuotes[0];
    if (!q) throw new AccordError('forbidden', 'our quote is missing');
    const lq = q.terms as unknown as LotQuoteTerms, t = offer.terms as unknown as BidTerms;
    const s = this.state(lq.lot.lot);
    if (!s || t.lot !== s.lot.lot || typeof t.commit !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(t.commit)) throw new AccordError('forbidden', 'the bid must be for our lot and carry a commitment');
    const left = Date.parse(s.lot.closes_at) - Date.now(), judging = s.lot.judges?.ms ?? 0;
    if (left <= 0 || s.result) throw new AccordError('conflict', 'bidding is closed');
    // reveal period from locking — closing plus the reveal window (with clock tolerance)
    if (Math.abs(t.reveal_ms - (left + judging + s.lot.reveal_ms)) > (this.opts.tolerance_ms ?? 5_000)) throw new AccordError('forbidden', 'the reveal period does not match the auction closing');
    const p = t.payment;
    if (!p || !this.opts.chains.includes(p.chain) || p.currency !== s.lot.currency || !same(withoutSeat(p.plan as object), bidPlan({ reveal_ms: t.reveal_ms, pay_ms: s.lot.pay_ms, ...(s.lot.reserve ? { reserve: s.lot.reserve } : {}) }))) throw new AccordError('forbidden', `the plan must follow the profile ${AUCTION_PROFILE}`);
    if (p.keys?.organizer !== lq.deal_key || !same(p.pay_to?.organizer, lq.pay_to)) throw new AccordError('forbidden', 'the organizer key and address must be from the quote');
    if (Object.values(s.bids).some(b => b.commit === t.commit)) throw new AccordError('conflict', 'this bid already exists');
    // in an open lot the refusal goes into the signed result; otherwise the bidder is told at once and keeps the deposit
    const no = s.lot.open ? null : await this.refusal(s.lot, offer);
    if (no) throw new AccordError('forbidden', `the requirements of the lot: ${no}`);
  }
  private async refusal(lot: AuctionLot, offer: Offer): Promise<string | null> {
    try { return await this.opts.admit?.(lot, offer) ?? null; } catch (e) { return (e as Error).message || 'what was shown could not be checked'; }
  }
  isDeal(id: string) { return this.host.deal(id as HashId)?.agreement.offer.profile === AUCTION_PROFILE; }
  async escrow(e: AuctionDealEvent) {
    const d = this.host.deal(e.escrow as HashId);
    if (!d) return;
    const t = d.agreement.offer.terms as unknown as BidTerms, s = this.state(t.lot);
    if (!s) return;
    if (e.kind === 'line' && e.line?.payout === 0 && e.line.opening?.recipient.owner === this.host.payTo().owner) {
      if (e.line.opening.cap !== s.lot.deposit) { this.opts.log?.(`auction ${t.lot}: deposit ${e.escrow} is wrong — bid not accepted`); return; }
      const funded_at = this.host.fundedAt(e.escrow) ?? Date.now();
      const known = s.bids[e.escrow], no = known || !s.lot.open ? null : await this.refusal(s.lot, d.agreement.offer), n = this.state(t.lot)!;
      this.save({ ...n, bids: { ...n.bids, [e.escrow]: { ...n.bids[e.escrow], commit: t.commit, reveal_ms: t.reveal_ms, funded_at, ...(no ? { refused: no } : {}) } } });
      this.arm(t.lot);
      return;
    }
    if (e.kind === 'closed' && s.disputes?.includes(e.escrow) && s.ruled?.[e.escrow] === undefined) {
      const last = this.host.view(e.escrow)?.facts.filter(x => x.event === 'ruling').at(-1) as { data?: { forfeit?: unknown } } | undefined, lost = last?.data?.forfeit;
      this.save({ ...s, ruled: { ...s.ruled, [e.escrow]: Array.isArray(lost) && lost.includes('organizer') } });
      return;
    }
    const f = e.change.fact as { event?: string; role?: string; data?: { amount?: unknown; salt?: unknown; values?: unknown } } | undefined;
    if (e.kind === 'fact' && f?.event === 'reveal' && f.role === 'bidder' && s.bids[e.escrow] && !s.result) {
      const amount = Number(f.data?.amount), salt = String(f.data?.salt ?? ''), values = f.data?.values as BidValues | undefined;
      this.save({ ...s, bids: { ...s.bids, [e.escrow]: { ...s.bids[e.escrow]!, amount, salt, ...(values ? { values } : {}) } } });
    }
    // the bidder disputed the result — we pay in the guarantee of the arbiter fee (it is withheld from the loser); the
    // explanation is the result in the network
    if (e.kind === 'fact' && f?.event === 'disputed' && f.role === 'bidder' && !this.state(t.lot)!.disputes?.includes(e.escrow)) {
      this.save({ ...this.state(t.lot)!, disputes: [...(this.state(t.lot)!.disputes ?? []), e.escrow] });
      const offer = d.agreement.offer, seat = offerSeat(offer, k => this.host.seatAddress(k))!;
      const p = (offer.terms as unknown as { payment: { currency: string; pay_to: Record<string, Json> } }).payment;
      const r = await this.host.deposit(e.escrow, 'organizer', p.currency, [{ payout: BID_PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to }]);
      this.opts.log?.(`auction ${t.lot}: dispute over bid ${e.escrow}, arbiter guarantee ${r.ok ? 'paid in' : `not paid in: ${r.error}`}`);
    }
  }

  /** One-shot result trigger: when the reveal period of all bids has ended. */
  private arm(lot: string) {
    const s = this.state(lot);
    if (!s || s.result) return;
    const end = Math.max(revealAt(s.lot) + s.lot.reveal_ms, ...Object.values(s.bids).map(b => (b.funded_at ?? 0) + b.reveal_ms));
    if (s.lot.judges && !s.judged) {
      // whoever of the judges is late does not hold the others up
      const key = `judged:${lot}`, ms = s.lot.judges.ms;
      clearTimeout(this.timers.get(key));
      this.timers.set(key, setTimeout(() => { this.timers.delete(key); void this.postJudged(lot).catch(err => this.opts.log?.(`auction ${lot}: ${(err as Error).message}`)); }, Math.max(0, revealAt(s.lot) - Math.min(10_000, ms / 4) - Date.now())));
    }
    clearTimeout(this.timers.get(lot));
    this.timers.set(lot, setTimeout(() => { this.timers.delete(lot); void this.close(lot).catch(err => this.opts.log?.(`auction ${lot}: ${(err as Error).message}`)); }, Math.max(0, end - Date.now() + 500)));
  }
  /** Bids to be judged after the closing: only the commitments. Who made them the sphere does not tell the judges. */
  toJudge(lot: string): { deal: string; commit: string }[] {
    const s = this.state(lot);
    if (!s?.lot.judges || Date.parse(s.lot.closes_at) > Date.now()) return [];
    return Object.entries(s.bids).filter(([, b]) => !b.refused).map(([deal, b]) => ({ deal, commit: b.commit }));
  }
  /** A judge's word on a bid. When every judge has judged every bid, all of it goes to the network at once, otherwise — shortly before the reveal. */
  async judgement(lot: string, commit: string, j: Judgement): Promise<void> {
    const s = this.state(lot), e = s && Object.entries(s.bids).find(([, b]) => b.commit === commit && !b.refused);
    if (!s?.lot.judges || !e || s.judged || Date.parse(s.lot.closes_at) > Date.now()) throw new AccordError('conflict', 'this bid is not being judged now');
    if (!judgementOk(ruleOf(s.lot), { organizer: this.host.did, lot, commit }, j)) throw new AccordError('forbidden', 'the judgement is not from a judge of this lot or is out of the limits');
    if (e[1].judged?.some(x => x.judge === j.judge)) throw new AccordError('conflict', 'this judge has already judged the bid');
    s.bids[e[0]] = { ...e[1], judged: [...(e[1].judged ?? []), j] }; this.save(s);
    if (Object.values(s.bids).every(b => b.refused || b.judged?.length === s.lot.judges!.dids.length)) await this.postJudged(lot);
  }
  private async postJudged(lot: string) {
    const s = this.state(lot);
    if (!s || s.judged || s.result) return;
    this.save({ ...s, judged: true });
    await Promise.all(Object.entries(s.bids).filter(([, b]) => b.judged).map(async ([deal, b]) => {
      const f = await this.host.fact(deal, 'judged', { judged: b.judged as unknown as Json }, 'organizer');
      if (!f.ok) this.opts.log?.(`auction ${lot}: judgements of ${deal}: ${f.error}`);
    }));
  }
  /** Result: signed, reveals checked, winner by the rule; everyone who revealed gets a won or lost fact with the result. */
  private async close(lot: string) {
    const s = this.state(lot);
    if (!s || s.result) return;
    const groups = s.lot.one_per_group ? this.opts.groups?.(s.lot, Object.keys(s.bids)) ?? {} : {};
    const bids: AuctionBid[] = Object.entries(s.bids).map(([deal, b]) => ({ deal, commit: b.commit, amount: b.amount ?? null, salt: b.salt ?? null, ...(b.values ? { values: b.values } : {}), ...(b.refused ? { refused: b.refused } : {}), ...(groups[deal] ? { group: groups[deal] } : {}), ...(b.judged ? { judged: b.judged } : {}) }));
    const result = signAuctionResult(this.host.keys, { lot, ...ruleOf(s.lot), ...(s.lot.reserve ? { reserve: s.lot.reserve } : {}), bids });
    this.save({ ...s, result, slots: auctionOrder(result.bids, ruleOf(result)).slice(0, result.winners ?? 1).map((b, rank) => ({ deal: b.deal, rank, turn: 0, price: b.amount! })) });
    for (const b of result.bids) {
      if (b.amount === null) continue;                                    // not revealed — the deposit is already ours by the deadline
      const f = await this.host.fact(b.deal as HashId, expectedMark(result, b.deal).event, { result: result as unknown as Json }, 'organizer');
      if (!f.ok) this.opts.log?.(`auction ${lot}: result fact in ${b.deal}: ${f.error}`);
    }
    this.opts.log?.(`auction ${lot}: bids ${bids.length}, winner ${result.winner ?? 'none'}, price ${result.price ?? '—'}`);
    for (const i of this.state(lot)!.slots!.keys()) this.armLapse(lot, i);
    for (const fn of [...this.resultFns]) fn(result);
  }
}
