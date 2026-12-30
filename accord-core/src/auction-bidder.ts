// Auction bidder (ADR 0084, profile auction/v0) — shared by a person's agent and an organization's node: lot quote, bid
// — a commitment in the deal plus a bid deposit, reveal by a one-shot trigger at the moment of closing (not earlier:
// before closing the organizer does not see the bid), verification of the signed result. If the result does not match
// or the wrong bid "won" — to the owner and the arbiter.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toB64u } from './bytes.ts';
import { commonArbiters, buildSeat, offerSeat, seatParts, withSeat } from './arbitration.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Json, HashId } from './canonical.ts';
import type { Quote } from './quote.ts';
import type { ArbiterCase } from './arbitration.ts';
import type { DealClient } from './deal-client.ts';
import { AUCTION_PROFILE, BID_PAYOUT, bidPlan, bidCommit, bidFits, judgedLate, revealAt, ruleOf, type BidMark, verifyAuctionResult, expectedMark, reserveOfferErrors, type AuctionRule, type BidValues, type AuctionLot, type AuctionResult } from './auction.ts';

export interface LotTerms { lot: AuctionLot; arbiters: Did[]; deal_key: Did; pay_to: Json }
export interface CheckedLot { organizer: Did; url: string; quote: Quote; terms: LotTerms }
/** What the bidder remembers about a bid: the amount and the salt — held only by it until the reveal. */
export interface MyBid { lot: string; organizer: Did; amount: number; salt: string; commit: string; /** When to reveal: the closing, or the end of the judges' time. */ closes_at: string; reveal: boolean; revealed?: boolean; outcome?: BidMark; result?: AuctionResult; marks?: string[]; values?: BidValues; rule?: AuctionRule; /** Which winner's place is ours (ADR 0167). */ slot?: number }
/**
 * Bid outcome: the result is verified (signature, reveals, rule, our bid) — or errors to take to the arbiter. reserve —
 * we are in the reserve (place in the order): the deposit waits; won with price — the lot is offered to us at our bid.
 */
export type BidOutcome = { deal: HashId; ok: true; won: boolean; price: number | null; result: AuctionResult; reserve?: number; /** Our place among several winners. */ slot?: number; /** The organizer did not admit the bid: the reason; it can be disputed. */ refused?: string; /** Another bid of the same owner was better: only it took part. */ related?: string } | { deal: HashId; ok: false; errors: string[] };

/** The bidder's owner: an agent or a node. */
export interface BidderHost {
  did: Did; dir: string; keys: KeyPair;
  client: DealClient;
  dealKey(ref: string): Did;
  payTo(): Json;
  /** The shielded address of the arbiter's seat. */
  seatAddress(seat: KeyPair): Json;
  /** Hand the case to the arbiter the network has drawn. */
  dispute(id: HashId, reason: string): Promise<ArbiterCase>;
  /** Link the deal in the network with our deal key. */
  bind(ref: string, escrow: string): void;
  /** Events of our deals in the network. */
  on(fn: (e: { escrow: string; kind: string; change: Record<string, unknown> }) => void): () => unknown;
  /** Facts of our deal in the network (snapshot on connection) — after a restart. */
  facts(id: string): Record<string, unknown>[] | undefined;
}

export class Bidder {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fns: ((o: BidOutcome) => void)[] = [];
  constructor(readonly host: BidderHost) { host.on(e => this.event(e)); }
  private get file() { return join(this.host.dir, 'bids.json'); }
  bids(): Record<string, MyBid> { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}; }
  private save(b: Record<string, MyBid>) { writeFileSync(this.file, JSON.stringify(b, null, 2)); }
  bid(id: string): MyBid | null { return this.bids()[id] ?? null; }
  onOutcome(fn: (o: BidOutcome) => void) { this.fns.push(fn); }

  async quoteLot(o: { organizer: Did; url: string; lot: string }): Promise<CheckedLot> {
    const quote = await this.host.client.requestQuote(o.organizer, o.url, { auction: o.lot });
    const t = quote.terms as unknown as LotTerms;
    if (quote.profile !== AUCTION_PROFILE || t.lot?.lot !== o.lot) throw new Error('the quote is not for this lot');
    if (!(Date.parse(t.lot.closes_at) > Date.now())) throw new Error('bidding is closed');
    return { organizer: o.organizer, url: o.url, quote, terms: t };
  }

  /**
   * Bid: a deal with the organizer and the seat of the common arbiters (up to 16), with only the commitment in the
   * terms; the bid deposit is locked. reveal: false — do not reveal (this checks that an unrevealed deposit is lost).
   */
  async place(c: CheckedLot, o: { amount: number; chain: { did: Did; url: string }; arbiters: { trusted: { did: Did; url: string }[] }; reveal?: boolean; values?: BidValues; evidence?: Json }): Promise<HashId> {
    const lot = c.terms.lot;
    if (!bidFits(ruleOf(lot), o.amount, o.values)) throw new Error((lot.score || lot.parts) && o.amount >= lot.min_price && o.amount <= lot.max_price! ? `the bid must have values within the limits: ${[...(lot.score?.criteria ?? []).filter(c => !c.judged).map(c => `${c.name} (${c.worst}…${c.best})`), ...(lot.parts ?? []).map(p => `${p.name} (× ${p.count})`)].join(', ')}` : lot.reverse ? `the bid must be from ${lot.min_price} to ${lot.max_price}` : `the bid must be at least ${lot.min_price}`);
    const common = commonArbiters(c.terms.arbiters, o.arbiters.trusted.map(a => a.did));
    if (!common.length) throw new Error('no common arbiter with the organizer');
    const urls = Object.fromEntries(o.arbiters.trusted.filter(a => common.includes(a.did)).map(a => [a.did, a.url]));
    const quotes = await Promise.all(common.map(d => this.host.client.requestArbiterQuote(d, urls[d]!, AUCTION_PROFILE, { amount: lot.deposit, currency: lot.currency })));
    const seat = buildSeat(quotes, k => this.host.seatAddress(k), urls), parts = seatParts(seat);
    const salt = toB64u(crypto.getRandomValues(new Uint8Array(32)));
    const commit = bidCommit({ lot: lot.lot, amount: o.amount, salt, ...(o.values ? { values: o.values } : {}) });
    const reveal_ms = revealAt(lot) - Date.now() + lot.reveal_ms;
    const ref = `bid:${c.quote.id}`;
    const res = await this.host.client.propose({ profile: AUCTION_PROFILE, roles: { bidder: this.host.did, organizer: c.organizer },
      terms: { lot: lot.lot, commit, reveal_ms, ...(o.evidence !== undefined ? { evidence: o.evidence } : {}), arbiter_quotes: quotes, arbiter_urls: urls, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: lot.currency,
        plan: withSeat(bidPlan({ reveal_ms, pay_ms: lot.pay_ms, ...(lot.reserve ? { reserve: lot.reserve } : {}) }), seat), keys: { bidder: this.host.dealKey(ref), organizer: c.terms.deal_key, ...parts.keys },
        pay_to: { bidder: this.host.payTo(), organizer: c.terms.pay_to, ...parts.pay_to } } } as unknown as Json,
      quotes: [c.quote], urls: { [c.organizer]: c.url } });
    if (!res.ok) throw new Error(`bid not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
    this.host.bind(ref, res.id);
    const f = await this.host.client.fund(res.id, [{ cap: lot.deposit, to: c.terms.pay_to as never }]) as { ok: boolean; error?: string | null };
    if (!f.ok) throw new Error(`deposit not locked: ${f.error}`);
    this.save({ ...this.bids(), [res.id]: { lot: lot.lot, organizer: c.organizer, amount: o.amount, salt, commit, closes_at: new Date(revealAt(lot)).toISOString(), reveal: o.reveal !== false, rule: ruleOf(lot), ...(o.values ? { values: o.values } : {}) } });
    this.arm(res.id);
    return res.id;
  }

  /** Reveal the bid with a fact in the network: amount and salt. Only after closing. */
  async reveal(id: HashId) {
    const b = this.bid(id);
    if (!b || b.revealed) return;
    if (Date.parse(b.closes_at) > Date.now()) throw new Error('a bid is not revealed before the auction closes');
    const r = await this.host.client.fact(id, 'reveal', { amount: b.amount, salt: b.salt, ...(b.values ? { values: b.values } : {}) }, 'bidder') as { ok: boolean; error?: string | null };
    if (!r.ok) throw new Error(r.error ?? 'the network did not accept the reveal');
    this.save({ ...this.bids(), [id]: { ...b, revealed: true } });
  }
  /** One-shot reveal trigger — at the moment of closing. */
  private arm(id: string) {
    const b = this.bid(id);
    if (!b || b.revealed || !b.reveal) return;
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => { this.timers.delete(id); void this.reveal(id as HashId).catch(e => this.emit({ deal: id as HashId, ok: false, errors: [(e as Error).message] })); },
      Math.max(0, Date.parse(b.closes_at) - Date.now() + 200)));
  }
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
  /** After a restart: triggers for unrevealed bids, and the organizer's marks that arrived while we were away. */
  resume() {
    for (const id of Object.keys(this.bids())) {
      for (const fact of this.host.facts(id) ?? []) this.event({ escrow: id, kind: 'fact', change: { fact } });
      if (!this.bid(id)?.revealed && (this.host.facts(id) ?? []).some(f => f.event === 'reveal' && f.role === 'bidder')) this.save({ ...this.bids(), [id]: { ...this.bid(id)!, revealed: true } });
      this.arm(id);
    }
  }
  private emit(o: BidOutcome) { for (const fn of this.fns) fn(o); }

  private event(e: { escrow: string; kind: string; change: Record<string, unknown> }) {
    const f = e.change.fact as { event?: string; role?: string; sig?: string; data?: { result?: unknown; after?: unknown; slot?: unknown } } | undefined;
    if (e.kind !== 'fact' || f?.role !== 'organizer' || (f.event !== 'won' && f.event !== 'lost' && f.event !== 'reserve' && f.event !== 'refused')) return;
    const b = this.bid(e.escrow);
    if (!b || (f.sig && b.marks?.includes(f.sig))) return;              // already processed (repeat after a restart)
    const deal = e.escrow as HashId, event = f.event;
    const v = verifyAuctionResult(f.data?.result, { organizer: b.organizer, lot: b.lot, ...(b.rule ? { rule: b.rule } : {}), mine: { deal, commit: b.commit, amount: b.revealed ? b.amount : null } });
    const word = { won: 'a win', reserve: 'reserve', lost: 'a loss', refused: 'a refusal' } as const;
    let out: BidOutcome, slot: number | undefined;
    const own = v.ok ? v.result.bids.find(x => x.deal === deal) : undefined, late = own ? judgedLate(this.host.facts(deal) ?? [], own) : [];
    if (!v.ok) out = { deal, ok: false, errors: v.errors };
    else if (late.length) out = { deal, ok: false, errors: late };
    else if (b.outcome === 'reserve') {
      // we were in the reserve: now the lot is offered to us (by the order of the result) or the reserve is released
      const errs = v.result.sig !== b.result?.sig ? ['the result differs from the one given with the reserve mark'] : event === 'won' ? reserveOfferErrors(v.result, deal, f.data?.after, f.data?.slot) : event === 'lost' ? [] : ['reserve marked twice'];
      out = errs.length ? { deal, ok: false, errors: errs } : { deal, ok: true, won: event === 'won', price: event === 'won' ? b.amount : null, result: v.result };
      if (out.ok && event === 'won') slot = Number(f.data?.slot ?? 0);
    } else {
      const exp = expectedMark(v.result, deal), refused = v.result.bids.find(x => x.deal === deal)?.refused;
      if (exp.event === 'won') slot = exp.rank;
      out = exp.event !== event ? { deal, ok: false, errors: [`the organizer marked "${event}", but by the result it is ${word[exp.event]}`] }
        : { deal, ok: true, won: event === 'won', price: event === 'won' ? b.amount : v.result.price, result: v.result, ...(event === 'reserve' ? { reserve: exp.rank } : {}), ...(refused !== undefined ? { refused } : {}),
          ...(event === 'lost' && own?.group !== undefined ? { related: v.result.bids.find(x => x.group === own.group && x.deal !== deal)?.deal ?? '' } : {}) };
    }
    if (out.ok && out.won && (v.ok && (v.result.winners ?? 1) > 1)) out.slot = slot!;
    this.save({ ...this.bids(), [deal]: { ...b, outcome: event, ...(out.ok && out.won ? { slot: slot! } : {}), ...(out.ok ? { result: out.result } : {}), ...(f.sig ? { marks: [...(b.marks ?? []), f.sig] } : {}) } });
    this.emit(out);
  }
  /**
   * Dispute over the result (the organizer marked it wrongly, dropped or distorted our bid): a "dispute" fact stops the
   * payout of the deposit, we pay in the arbiter fee (the loser pays), the arbiter gets a statement; it sees the result
   * and our facts in the network itself.
   */
  async dispute(id: HashId, reason: string) {
    const a = this.host.client.agreement(id);
    const seat = a?.offer.profile === AUCTION_PROFILE ? offerSeat(a.offer, k => this.host.seatAddress(k)) : null;
    if (!seat) throw new Error('no such bid');
    const f = await this.host.client.fact(id, 'disputed', { reason }, 'bidder') as { ok: boolean; error?: string | null };
    if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
    const d = await this.host.client.deposit(id, [{ payout: BID_PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to as never }], 'bidder') as { ok: boolean; error?: string | null };
    if (!d.ok) throw new Error(`arbiter fee not paid in: ${d.error}`);
    return this.host.dispute(id, reason);
  }

  /** A won and verified bid for a lot (for the contractor's quote in reverse auctions). */
  won(lot: string): { deal: string; bid: MyBid } | null {
    const e = Object.entries(this.bids()).find(([, b]) => b.lot === lot && b.outcome === 'won' && b.result?.winner !== undefined);
    return e ? { deal: e[0], bid: e[1] } : null;
  }
}
