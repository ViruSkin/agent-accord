// Example: a securities trading venue (profile stocks/v0, ADR 0093) on call auctions by schedule
// (call-auction/v0, ADR 0092). The venue holds neither money nor securities: an order locks its cover (the buyer — money at
// the limit, the seller — securities), the venue gets the cover's opening only with the reveal — before the close it sees neither
// the side nor the size of an order. After the close the venue matches the orders at one price, signs the result and names in
// each order's mark its settlement deals (with plan hashes): the cover moves there, bypassing the wallet (ADR 0094).
// Whoever did not move it pays a penalty from the cover; the venue passes it on to the affected counterparties.
import { AccordError, offerId, arbiterQuoteFee, selectDisclosures, signCallResult, orderCommit, isIsin, type Did, type Json, type HashId, type PresentationBody, type CallResult, type CallOrder, type RevealedOrder } from 'accord-core';
import { decryptFor, Wallet, type DealEvent, type LineOpening } from '../../../accord-chain/src/index.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, VENUE_CLAIM, ORDER_PAYOUT, orderPlan, coverOf, penaltyOf, settleId, movesOf, samePlan, type PeriodTerms, type SettleTo, type Leg } from './profile.ts';

export interface VenueOptions {
  chains: Did[];
  arbiters: Did[];
  reveal_window_ms: number;
  settle_ms: number;
  /** Penalty for a failed settlement — a share of the cover (in basis points). */
  margin_bp: number;
  /** Tolerance for the investor's clock difference in the reveal deadline. */
  tolerance_ms?: number;
  log?: (s: string) => void;
}
/** Order deal: digest, where to settle; the reveal and the cover's opening — from the fact reveal. */
interface Order { commit: string; settle: SettleTo; order?: CallOrder; salt?: string; cover?: LineOpening }
/**
 * A period is kept in the venue's file: orders, result, fills, settlement outcomes, disputes, penalties passed on. After a restart
 * the venue continues from the same point (resume): deal events come from the network snapshot, deadlines are one-shot triggers.
 */
interface Period { market: string; asset: string; currency: string; closes_at: string; orders: Record<string, Order>; result?: CallResult; legs?: Record<string, Leg[]>;
  decided?: Record<string, { buyerOk: boolean; sellerOk: boolean }>; disputes?: string[]; paid?: string[] }
interface OrderTerms { market: string; commit: string; reveal_ms: number; settle: SettleTo; payment: { chain: Did; currency: string; plan: Json; keys: Record<string, Did>; pay_to: Record<string, Json> } }

export class Venue {
  private readonly periods = new Map<string, Period>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Settlements: settlement deal → its fill and outcome. */
  private readonly settles = new Map<string, { market: string; buy: string; sell: string }>();
  private readonly resultFns: ((r: CallResult) => void)[] = [];
  private stopped = false;
  constructor(readonly node: Node, readonly opts: VenueOptions) {}
  get did(): Did { return this.node.did; }
  onResult(fn: (r: CallResult) => void) { this.resultFns.push(fn); }
  /** Stop the venue: triggers are cleared, deal events are not handled, quotes are not issued. */
  stop() { this.stopped = true; for (const t of this.timers) clearTimeout(t); this.timers.clear(); }

  private get dir() { const d = join(this.node.dir, 'stocks'); mkdirSync(d, { recursive: true }); return d; }
  private save(p: Period) { writeFileSync(join(this.dir, `${p.market.replace(/[^A-Za-z0-9]/g, '-')}.json`), JSON.stringify(p, null, 2) + '\n'); }

  /**
   * After a restart: periods come from files; settlement deals — from the result; events of open deals — from the network snapshot; settlement deals
   * closed without us — by their closing; deadlines (result, late buyer) — by one-shot triggers. Marks, guarantees
   * and penalties are not repeated: what is already in the network or in the file is not done again.
   */
  async resume() {
    const party = this.node.party!;
    for (const f of readdirSync(this.dir).filter(x => x.endsWith('.json'))) {
      const p = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as Period;
      this.periods.set(p.market, p);
      if (p.result) for (const fl of p.result.fills) { const id = settleId(p.market, fl); party.bind(`watch:${id}`, id); this.settles.set(id, { market: p.market, buy: fl.buy, sell: fl.sell }); }
    }
    // the network snapshot is handled before the result: reveals that came without us get into the matching
    const pending: Promise<void>[] = [];
    party.replay(e => { pending.push(this.onEscrow(e).catch(err => this.opts.log?.(`venue: ${(err as Error).message}`))); });
    await Promise.all(pending);
    for (const p of this.periods.values()) {
      if (!p.result) { this.once(Date.parse(p.closes_at) + this.opts.reveal_window_ms + this.tol, () => this.close(p.market)); continue; }
      await this.postMarks(p);
      for (const [id, st] of this.settles) {
        if (st.market !== p.market || p.decided?.[id]) continue;
        const d = party.deal(id);
        if (d?.closed) await this.onEscrow({ escrow: id, kind: 'closed', change: { kind: 'closed', closure: d.closure as Json } } as DealEvent);
      }
      for (const deal of Object.keys(p.legs ?? {})) await this.markOrder(p, deal);
      this.once(Date.parse(p.result.closed_at) + this.opts.settle_ms + this.tol, () => this.buyerLate(p.market));
    }
  }
  period(market: string) { return this.periods.get(market) ?? null; }
  private get tol() { return this.opts.tolerance_ms ?? 2000; }

  private once(at: number, fn: () => Promise<void>) {
    const t = setTimeout(() => { this.timers.delete(t); void fn().catch(e => this.opts.log?.(`venue: ${(e as Error).message}`)); }, Math.max(0, at - Date.now()));
    this.timers.add(t);
  }

  /** Open a period for a security: orders are accepted until closes_at; the result — by a one-shot trigger after the reveal window. */
  openPeriod(asset: string, currency: string, closes_at: number): string {
    if (!isIsin(asset)) throw new Error('the security must be an ISIN code');
    if (!(closes_at > Date.now())) throw new Error('the close must be in the future');
    const market = `${asset}@${new Date(closes_at).toISOString()}`;
    const p: Period = { market, asset, currency, closes_at: new Date(closes_at).toISOString(), orders: {} };
    this.periods.set(market, p); this.save(p);
    this.once(closes_at + this.opts.reveal_window_ms + this.tol, () => this.close(market));
    return market;
  }
  private current(asset: string): Period | null {
    let best: Period | null = null;
    for (const p of this.periods.values()) if (p.asset === asset && Date.parse(p.closes_at) > Date.now() && (!best || p.closes_at < best.closes_at)) best = p;
    return best;
  }
  private passport(): PresentationBody {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('the venue has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', VENUE_CLAIM]) };
  }

  /**
   * Close of the period: the matching takes revealed orders whose cover (the opening matches the line in the network, the currency and amount
   * fit the side) covers the order; the others count as unrevealed. The result is signed; each revealed order gets "filled" with
   * its fills and settlement deals (where to move the cover) or "unfilled".
   */
  async close(market: string) {
    const p = this.periods.get(market);
    if (!p || p.result) return;
    const orders: RevealedOrder[] = Object.entries(p.orders).map(([deal, o]) => {
      const need = o.order ? coverOf(p, o.order) : null;
      const ok = o.order && o.salt && o.cover && need && o.cover.currency === need.currency && o.cover.cap >= need.cap;
      return { deal, commit: o.commit, order: ok ? o.order! : null, salt: ok ? o.salt! : null };
    });
    const result = signCallResult(this.node.keys, { market, asset: p.asset, currency: p.currency, orders });
    const legs: Record<string, Leg[]> = {};
    for (const f of result.fills) {
      const id = settleId(market, f), watch = this.node.dealKey(`watch:${id}`);
      this.node.party!.bind(`watch:${id}`, id);
      this.settles.set(id, { market, buy: f.buy, sell: f.sell });
      const B = p.orders[f.buy]!, S = p.orders[f.sell]!;
      (legs[f.buy] ??= []).push({ settle: id, side: 'buy', qty: f.qty, counter: S.settle, me: B.settle, watch });
      (legs[f.sell] ??= []).push({ settle: id, side: 'sell', qty: f.qty, counter: B.settle, me: S.settle, watch });
    }
    p.result = result; p.legs = legs; this.save(p);
    await this.postMarks(p);
    this.opts.log?.(`result ${market}: price ${result.price}, fills ${result.fills.length}`);
    for (const fn of this.resultFns) fn(result);
    // the buyer moves the money within settle_ms after the result; then the outcome of each fill follows from the events of its settlement deal
    this.once(Date.now() + this.opts.settle_ms + this.tol, () => this.buyerLate(market));
  }
  /** Result marks for revealed orders — those not yet in the network (after a restart — the missing ones). */
  private async postMarks(p: Period) {
    const result = p.result!, legs = p.legs ?? {}, t = { market: p.market, asset: p.asset, settle_ms: this.opts.settle_ms };
    for (const o of result.orders) {
      if (!o.order || (this.node.party!.deal(o.deal)?.facts ?? []).some(x => x.role === 'venue' && (x.event === 'filled' || x.event === 'unfilled'))) continue;
      const mine = legs[o.deal];
      const data: Record<string, Json> = mine ? { result: result as unknown as Json, legs: this.legsFor(o.deal, mine) as unknown as Json, moves: movesOf(t, result, mine) as unknown as Json } : { result: result as unknown as Json };
      const f = await this.node.fact(o.deal as HashId, mine ? 'filled' : 'unfilled', data, 'venue');
      if (!f.ok) this.opts.log?.(`result ${p.market}: mark ${o.deal}: ${f.error}`);
    }
  }

  /**
   * The outcome of a fill follows the events of the settlement deal, not the clock: closed with a payout — both delivered; with a refund —
   * the seller did not move the securities if the buyer moved the money in time, otherwise the buyer is at fault. No settlement deal by
   * the deadline — by a one-shot trigger: the buyer is at fault. An order whose fills are all in order gets "settled";
   * one at fault — "defaulted" with a penalty from the cover.
   */
  private async judge(id: string, buyerOk: boolean, sellerOk: boolean) {
    const st = this.settles.get(id), p = st && this.periods.get(st.market);
    if (!st || !p || p.decided?.[id]) return;
    p.decided = { ...p.decided, [id]: { buyerOk, sellerOk } }; this.save(p);
    for (const deal of [st.buy, st.sell]) await this.markOrder(p, deal);
  }
  /** All fills of an order are decided — mark it (if the mark is not in the network yet). */
  private async markOrder(p: Period, deal: string) {
    const legs = p.legs?.[deal] ?? [];
    if (!legs.length || !legs.every(l => p.decided?.[l.settle])) return;
    if ((this.node.party!.deal(deal)?.facts ?? []).some(x => x.role === 'venue' && (x.event === 'settled' || x.event === 'defaulted'))) return;
    const ok = legs.every(l => { const d = p.decided![l.settle]!; return l.side === 'buy' ? d.buyerOk : d.sellerOk; });
    if (ok) { const r = await this.markSettled(deal as HashId); if (r && !r.ok) this.opts.log?.(`settlement ${p.market}: settled ${deal}: ${r.error}`); return; }
    const o = p.orders[deal]!, investor = this.node.deals().deal(deal as HashId)?.agreement.offer.roles.investor;
    const penalty = penaltyOf(this.opts, o.cover!.cap);
    const r = await this.node.fact(deal as HashId, 'defaulted', {}, 'venue', { penalty: { value: penalty, to: [this.did, ...(investor ? [investor] : [])] } });
    this.opts.log?.(`settlement ${p.market}: ${deal} did not settle — penalty ${penalty} ${o.cover!.currency}: ${r.ok ? 'marked' : r.error}`);
  }
  private async buyerLate(market: string) {
    const p = this.periods.get(market);
    for (const [id, st] of this.settles) if (st.market === market && !p?.decided?.[id] && !this.node.party!.deal(id)) await this.judge(id, false, true);
  }

  /** Fills in the "filled" mark. Overridden only in tests — a venue that distorts the mark. */
  protected legsFor(_deal: string, legs: Leg[]): Leg[] { return legs; }
  /** Mark "settled". Overridden only in tests — a venue that "forgot" to mark it. */
  protected markSettled(deal: HashId): Promise<{ ok: boolean; error?: string | null }> | null { return this.node.fact(deal, 'settled', {}, 'venue'); }

  /** The penalty of whoever failed the settlement came to us — pass it on to their counterparties by fills, in proportion to quantity. */
  private async compensate(deal: string, amount: number, asset: string) {
    for (const p of this.periods.values()) {
      const legs = p.legs?.[deal];
      if (!legs || p.paid?.includes(deal)) continue;
      p.paid = [...(p.paid ?? []), deal]; this.save(p);
      const total = legs.reduce((s, l) => s + l.qty, 0);
      let left = amount;
      for (const [i, l] of legs.entries()) {
        const part = i === legs.length - 1 ? left : Math.floor(amount * l.qty / total);
        left -= part;
        if (part > 0) {
          const r = await this.node.party!.wallet.send(l.counter.pay_to, part, asset);
          this.opts.log?.(`penalty ${deal}: ${part} ${asset} to the counterparty — ${r.ok ? 'passed on' : r.error}`);
        }
      }
    }
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        if (this.stopped) throw new AccordError('unavailable', 'the venue is stopped');
        const b = (req.body ?? {}) as { call?: unknown };
        if (typeof b.call !== 'string') throw new AccordError('bad_request', '{ call: "ISIN" }');
        const p = this.current(b.call);
        if (!p) throw new AccordError('not_found', 'there is no open period for this security');
        const terms: PeriodTerms = { market: p.market, asset: p.asset, currency: p.currency, closes_at: p.closes_at, reveal_window_ms: this.opts.reveal_window_ms,
          settle_ms: this.opts.settle_ms, margin_bp: this.opts.margin_bp, arbiters: this.opts.arbiters,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), credential: this.passport() as unknown as Json };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: Math.max(1000, Date.parse(p.closes_at) - Date.now()) };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('venue')) throw new AccordError('forbidden', 'our quote is not in the order');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,investor,venue') throw new AccordError('forbidden', 'the roles in an order are investor, venue, arbiter');
        if (!this.opts.arbiters.includes(offer.roles.arbiter!)) throw new AccordError('forbidden', 'the arbiter is not on our list');
        const qt = q.terms as unknown as PeriodTerms, t = offer.terms as unknown as OrderTerms;
        const p = this.periods.get(qt.market);
        if (!p || t.market !== qt.market) throw new AccordError('forbidden', 'the order is not for this period');
        const left = Date.parse(p.closes_at) - Date.now();
        if (left <= 0) throw new AccordError('expired', 'order submission is closed');
        if (!/^sha256:[0-9a-f]{64}$/.test(t.commit) || Object.values(p.orders).some(o => o.commit === t.commit)) throw new AccordError('forbidden', 'the order digest must be a new sha256');
        if (Math.abs(t.reveal_ms - (left + this.opts.reveal_window_ms)) > this.tol) throw new AccordError('forbidden', 'the reveal deadline must be the close plus the window');
        const pay = t.payment;
        if (!pay || !this.opts.chains.includes(pay.chain) || pay.currency !== p.currency) throw new AccordError('forbidden', 'the arbiter\'s fee must be in the period\'s currency through a trusted network');
        if (!samePlan(pay.plan, orderPlan({ reveal_ms: t.reveal_ms, settle_ms: this.opts.settle_ms }))) throw new AccordError('forbidden', `the order plan does not follow profile ${PROFILE}`);
        if (pay.keys?.venue !== qt.deal_key || !t.settle?.key || !t.settle.pay_to) throw new AccordError('forbidden', 'the venue key must be from the quote, and the order must say where to settle');
      },
      concluded: async a => {
        const t = a.offer.terms as unknown as OrderTerms;
        const p = this.periods.get(t.market);
        if (p) { p.orders[offerId(a.offer)] = { commit: t.commit, settle: t.settle }; this.save(p); }
      },
      escrow: (e: DealEvent) => this.onEscrow(e),
      replay: true,
    };
  }

  private async onEscrow(e: DealEvent) {
    if (this.stopped) return;
    const st = this.settles.get(e.escrow);
    if (st) {
      // settlement deal: it closed — the outcome of the fill is decided
      if (e.kind === 'closed') {
        const refunded = !!(e.change.closure as { refunded?: boolean } | null)?.refunded;
        const p = this.periods.get(st.market)!, funded = this.node.party!.deal(e.escrow)?.funded_at;
        const late = funded !== undefined && funded > Date.parse(p.result!.closed_at) + this.opts.settle_ms + this.tol;
        await this.judge(e.escrow, !(refunded && late), !refunded || late);
      }
      return;
    }
    const d = this.node.deals().deal(e.escrow as HashId);
    if (!d || d.agreement.offer.profile !== PROFILE) return;
    const t = d.agreement.offer.terms as unknown as OrderTerms, p = this.periods.get(t.market), o = p?.orders[e.escrow];
    if (!p || !o) return;
    const f = e.change.fact as { event?: string; role?: string; data?: { order?: CallOrder; salt?: string; cover?: unknown } } | undefined;
    // reveal: the order with the salt and the cover's opening (only now does the venue see the side and the size)
    if (e.kind === 'fact' && f?.event === 'reveal' && f.role === 'investor' && !p.result && Date.parse(p.closes_at) <= Date.now()) {
      const ord = f.data?.order, salt = f.data?.salt;
      if (ord && typeof salt === 'string' && orderCommit({ market: p.market, ...ord, salt }) === o.commit) { o.order = { side: ord.side, qty: ord.qty, limit: ord.limit }; o.salt = salt; }
      const op = f.data?.cover ? await decryptFor<LineOpening>(f.data.cover as never, this.node.party!.keys) : null;
      const line = this.node.party!.deal(e.escrow)?.lines.find(l => l?.payout === ORDER_PAYOUT.venue);
      if (op && line && op.recipient.owner === this.node.payTo().owner && Wallet.checkOpening(op, line.cm) && this.node.party!.learnOpening(e.escrow, op)) o.cover = op;
      this.save(p);
    }
    // the investor disputed the mark — deposit the guarantee of the arbiter's fee (it is taken from the loser)
    if (e.kind === 'fact' && f?.event === 'disputed' && f.role === 'investor' && !p.disputes?.includes(e.escrow)
      && !(this.node.party!.deal(e.escrow)?.lines ?? []).some(l => l?.payout === ORDER_PAYOUT.arbiter && l.funder === 'venue')) {
      p.disputes = [...(p.disputes ?? []), e.escrow]; this.save(p);
      const offer = d.agreement.offer, arb = offer.roles.arbiter!;
      const r = await this.node.deposit(e.escrow as HashId, 'venue', p.currency, [{ payout: ORDER_PAYOUT.arbiter, cap: arbiterQuoteFee(offer.quotes.find(q => q.issuer === arb)!), to: t.payment.pay_to.arbiter as never }]);
      this.opts.log?.(`dispute over order ${e.escrow}: arbiter guarantee ${r.ok ? 'deposited' : `not deposited: ${r.error}`}`);
    }
    // the penalty from the cover comes to us by the plan (or as much as the arbiter awarded): pass it on to those affected
    if (e.kind === 'released' && e.line?.payout === ORDER_PAYOUT.venue && e.line.opening?.recipient.owner === this.node.payTo().owner) {
      const view = this.node.party!.deal(e.escrow);
      const src = [...(view?.facts ?? [])].reverse().find(x => (x.event === 'ruling' && x.role === 'arbiter') || (x.event === 'defaulted' && x.role === 'venue'));
      const cm = (src?.data as { deposit?: string; penalty?: string } | undefined)?.[src?.event === 'ruling' ? 'deposit' : 'penalty'];
      const got = typeof cm === 'string' ? this.node.party!.amount(cm)?.value ?? 0 : 0;
      // pass it on once we have claimed the line ourselves (the money or securities are already in our wallet)
      const party = this.node.party!, idx = e.line.index;
      await party.wallet.waitUntil(() => party.deal(e.escrow)?.lines[idx]?.state === 'claimed');
      if (got > 0) await this.compensate(e.escrow, Math.min(got, e.line.opening.cap), e.line.opening.currency);
    }
  }
}

/** The venue's profile and securities — to the indexer's catalog (schema stocks). The catalog has no prices: the price is the period's result. */
export async function publishListings(v: Venue, indexer: Did, card: { name: string }, listings: { asset: string; name: string; currency: string }[]) {
  await v.node.publish(indexer, 'stocks', 'stocks.venue', card as unknown as Json);
  for (const l of listings) await v.node.publish(indexer, 'stocks', 'stocks.listing', l as unknown as Json);
}
