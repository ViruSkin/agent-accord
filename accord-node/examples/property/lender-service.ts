// Example of a lender bank node (ADR 0080, profile property/v0): an item pledged for a loan is being sold, the debt is paid off
// from the price. The bank names the payoff amount only to a buyer who came with the borrower's quote for this object (it names
// the bank as the lender). In the deal its role is lender: it accepts if the seller is the borrower of this loan; having seen
// exactly the payoff amount on its line in the network, it submits the fact payoff_locked: the registry may lift the pledge by the same action that
// records the transfer. The bank gets the money on the registry's fact registered; if the registry refuses, the bank gets nothing and the pledge stays.
// The same bank also gives credit to a buyer (ADR 0081): the role creditor, part of the price is the bank's deposit on the seller's line, the registry
// records the bank's pledge at the same registration; after it the credit is on the buyer — the item can be resold with a payoff.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, AUCTION_PROFILE, verifyQuote, selectDisclosures, request, createEnvelope, type Did, type Json, type HashId, type Quote, writeJson, atTime, reconnectPause, withoutSeat } from 'accord-core';
import { factBy, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import { nodeAuctioneer } from '../../src/auction.ts';
import type { Auctioneer } from 'accord-core';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, LINE, FLINE, debtDue, PAYOFF_LOCKED, foreclosureSalePlan, salePlan, samePlan, extraLines, sellerPart, makeSchedule, installmentPlan, installmentDue, creditRest,
  type Money, type BundleT, type LenderQuoteTerms, type CreditQuoteTerms, type CreditSchedule, type InstallmentQuoteTerms, type ForeclosureQuoteTerms, type Statement, type SellerQuoteTerms, type RegistryQuoteTerms, type SalePayment } from './profile.ts';

/** A loan secured by a pledge: object, borrower, remaining debt to pay off. */
export interface Loan { property: string; borrower: Did; payoff: Money; note: string; repaid?: string; /** The registry has not confirmed yet that our pledge is lifted. */ lifting?: boolean;
  /** Purchase credit (ADR 0082): the purchase deal, registration time, schedule, paid and overdue payments. */
  credit?: { deal: string; start: number; schedule: CreditSchedule; paid: number[]; overdue: number[]; registry: Did; registry_url: string };
  /** Foreclosure (ADR 0083): court warrant, sale price, statement at the time of the warrant. */
  sale?: { warrant: Json; price: number; statement: Statement; auction?: string; requested?: string };
  foreclosed?: string }
export interface LenderOptions {
  chains: Did[];
  /** Arbiters for auctions (a live list). */
  arbiters?: Did[];
  /** Purchase credit: at most a share of the price (basis points), number of payments, interest per period on the remaining debt, period, grace before a payment is overdue. */
  credit?: { ltv_bp: number; installments: number; rate_bp: number; period_ms: number; grace_ms: number };
  log?: (s: string) => void;
}

export class Lender {
  private readonly overdueFns: ((o: { property: string; k: number }) => void)[] = [];
  private readonly repaidFns: ((property: string) => void)[] = [];
  /** A scheduled payment is overdue — a one-shot trigger at the due time plus grace (what to do next is up to the bank, outside the example). */
  onOverdue(fn: (o: { property: string; k: number }) => void) { this.overdueFns.push(fn); }
  /** The loan is repaid and the pledge is lifted. */
  onRepaid(fn: (property: string) => void) { this.repaidFns.push(fn); }
  private readonly timers = new Map<string, () => void>();
  private disarm(property: string) { this.timers.get(property)?.(); this.timers.delete(property); }
  private stopped = false;
  stop() { this.stopped = true; for (const cancel of this.timers.values()) cancel(); this.timers.clear(); this.auction.stop(); }
  /** Auction (ADR 0084): a foreclosure sale to whoever bids more. */
  readonly auction: Auctioneer;
  constructor(readonly node: Node, readonly opts: LenderOptions) {
    mkdirSync(this.dir, { recursive: true });
    this.auction = nodeAuctioneer(node, { chains: opts.chains, arbiters: opts.arbiters ?? [], ...(opts.log ? { log: opts.log } : {}) });
    for (const property of Object.keys(this.all())) { this.armOverdue(property); void this.liftPledge(property); }
  }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'loans'); }
  private get file() { return join(this.dir, 'loans.json'); }
  private all(): Record<string, Loan> { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}; }
  loan(property: string): Loan | null { return this.all()[property] ?? null; }
  private save(l: Loan) { writeJson(this.file, { ...this.all(), [l.property]: l }); }
  /** Grant a loan secured by a pledge (the bank records the pledge in the registry by its own application — see Registry.encumber). */
  lend(l: Omit<Loan, 'repaid'>) { this.save(l); }

  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the bank has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) };
  }
  /** The borrower's quote where we are the lender for this object: without it we do not name the debt amount. */
  private authorized(sq: unknown, property: string): Loan {
    const l = this.loan(property);
    if (!l || l.repaid) throw new AccordError('not_found', 'there is no loan for this object');
    const q = sq as Quote;
    const t = q?.terms as unknown as SellerQuoteTerms | undefined;
    if (!q || q.issuer !== l.borrower || !verifyQuote(q).ok || t?.property !== property || t.payoff?.lender !== this.did) throw new AccordError('forbidden', 'we name the payoff amount only for the borrower\'s quote');
    return l;
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        if (this.auction.isQuote(req)) return this.auction.quote(req);
        if ((req.body as { credit?: unknown } | null)?.credit) return this.creditQuote(req.from, req.body as never, req.id);
        if ((req.body as { foreclosure?: unknown } | null)?.foreclosure) return this.foreclosureQuote(String((req.body as { foreclosure: unknown }).foreclosure), req.id, req.from);
        if ((req.body as { installment?: unknown } | null)?.installment) return this.installmentQuote(req.from, (req.body as { installment: { credit?: unknown; k?: unknown } }).installment, req.id);
        const b = (req.body ?? {}) as { property?: unknown; seller_quote?: unknown };
        const l = this.authorized(b.seller_quote, String(b.property ?? ''));
        const terms: LenderQuoteTerms = { property: l.property, borrower: l.borrower, payoff: l.payoff, credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (offer.profile === AUCTION_PROFILE) return this.auction.accept(offer, ctx);
        if (ctx.roles.length === 1 && ctx.roles[0] === 'seller') return this.acceptForeclosureSale(offer, ctx.myQuotes[0]);
        if (ctx.roles.length === 1 && ctx.roles[0] === 'creditor') {
          if ((offer.terms as Record<string, Json>).credit !== undefined) return this.acceptInstallment(offer, ctx.myQuotes[0]);
          return this.acceptCredit(offer, ctx.myQuotes[0]);
        }
        if (!ctx.roles.includes('lender') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the lender in this deal');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is missing');
        const lt = q.terms as unknown as LenderQuoteTerms;
        const l = this.loan(lt.property);
        if (!l || l.repaid || offer.roles.seller !== l.borrower || l.payoff.amount !== lt.payoff.amount) throw new AccordError('forbidden', 'the seller is not the borrower or the debt is different');
        const sq = offer.quotes.find(x => x.issuer === offer.roles.seller), rq = offer.quotes.find(x => x.issuer === offer.roles.registry);
        if (!sq || !rq) throw new AccordError('forbidden', 'no seller and registry quotes');
        const st = sq.terms as unknown as SellerQuoteTerms, rt = rq.terms as unknown as RegistryQuoteTerms;
        if (st.property !== l.property || st.payoff?.lender !== this.did || rt.statement.property !== l.property) throw new AccordError('forbidden', 'wrong object');
        if (!rt.statement.encumbrances.some(e => e.kind === 'pledge' && e.by === this.did)) throw new AccordError('forbidden', 'our pledge is not in the statement');
        const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if (p.currency !== lt.payoff.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the debt');
        if (!samePlan(withoutSeat(p.plan), salePlan(st, rt, !!offer.roles.creditor))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.lender !== lt.deal_key || JSON.stringify(p.pay_to?.lender) !== JSON.stringify(lt.pay_to)) throw new AccordError('forbidden', 'the bank key and address must be from the quote');
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        if (this.auction.isDeal(e.escrow)) return this.auction.escrow(e);
        const d = this.node.deals().deal(e.escrow as HashId);
        if (d?.agreement.offer.roles.seller === this.did) return this.saleEvent(e, d.agreement.offer);
        if (d?.agreement.offer.roles.creditor === this.did) {
          if ((d.agreement.offer.terms as Record<string, Json>).credit !== undefined) return this.installmentEvent(e, d.agreement.offer);
          return this.creditEvent(e, d.agreement.offer);
        }
        const lt = d?.agreement.offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as LenderQuoteTerms | undefined;
        if (!lt) return;
        if (factBy(e, 'registered', 'registry')) {
          const l = this.loan(lt.property);
          if (!l || l.repaid || l.borrower !== lt.borrower) return;          // repeat: closed already, or a newer loan for the object
          this.disarm(lt.property);
          this.save({ ...l, repaid: e.escrow });
          this.opts.log?.(`loan for ${lt.property}: paid off from the sale price ${e.escrow}`);
          return;
        }
        if (e.kind !== 'line' || e.line?.payout !== LINE.payoff || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        if (e.line.opening.cap !== lt.payoff.amount) { this.opts.log?.(`sale ${e.escrow}: the amount locked for the payoff is not the debt`); return; }
        if (this.node.hasFact(e.escrow, PAYOFF_LOCKED, 'lender')) return;  // already submitted (repeat)
        const f = await this.node.fact(e.escrow as HashId, PAYOFF_LOCKED, { property: lt.property }, 'lender');
        this.opts.log?.(f.ok ? `sale ${e.escrow}: payoff locked — the pledge can be lifted at registration` : `payoff fact: ${f.error}`);
      },
    };
  }

  // ---------- purchase credit (ADR 0081) ----------

  /** The item the credit is for: the seller's and registry's quotes are genuine, no encumbrances except the pledge of the seller's bank. */
  private creditTarget(st: SellerQuoteTerms | undefined, rt: RegistryQuoteTerms | undefined, property: string): string | null {
    if (!st || !rt || st.property !== property || rt.statement.property !== property) return 'the quotes are not for this object';
    if (rt.statement.owner === undefined || st.price.amount !== rt.price.amount) return 'the price is not the one the registry calculated from';
    if (rt.statement.encumbrances.some(e => !(st.payoff && e.kind === 'pledge' && e.by === st.payoff.lender))) return 'the item is encumbered';
    return null;
  }
  private async creditQuote(from: Did, b: { credit?: { property?: unknown; amount?: unknown }; seller_quote?: unknown; registry_quote?: unknown }, rid: string) {
    const lim = this.opts.credit;
    if (!lim) throw new AccordError('not_found', 'we do not give purchase credit');
    const sq = b.seller_quote as Quote, rq = b.registry_quote as Quote;
    if (!sq || !rq || !verifyQuote(sq).ok || !verifyQuote(rq).ok) throw new AccordError('bad_request', '{ credit: { property, amount }, seller_quote, registry_quote }');
    const st = sq.terms as unknown as SellerQuoteTerms, rt = rq.terms as unknown as RegistryQuoteTerms;
    const property = String(b.credit?.property ?? ''), amount = Number(b.credit?.amount);
    const bad = this.creditTarget(st, rt, property);
    if (bad) throw new AccordError('forbidden', bad);
    if (st.earnest) throw new AccordError('forbidden', 'credit and earnest money in one deal are not supported yet');
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > Math.floor(st.price.amount * lim.ltv_bp / 10_000)) throw new AccordError('forbidden', `credit — no more than ${lim.ltv_bp / 100}% of the price`);
    const terms: CreditQuoteTerms = { property, borrower: from, amount: { amount, currency: st.price.currency },
      schedule: makeSchedule(amount, lim.installments, lim.rate_bp, lim.period_ms), credential: this.passport(), deal_key: this.node.dealKey(`quote:${rid}`), pay_to: this.node.payTo() };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  private async acceptCredit(offer: { roles: Record<string, Did>; quotes: Quote[]; terms: Json }, q: Quote | undefined) {
    if (!q) throw new AccordError('forbidden', 'our quote is missing');
    const ct = q.terms as unknown as CreditQuoteTerms;
    if (offer.roles.buyer !== ct.borrower) throw new AccordError('forbidden', 'the credit is for the borrower named in the quote');
    const st = offer.quotes.find(x => x.issuer === offer.roles.seller)?.terms as unknown as SellerQuoteTerms | undefined;
    const rt = offer.quotes.find(x => x.issuer === offer.roles.registry)?.terms as unknown as RegistryQuoteTerms | undefined;
    const bad = this.creditTarget(st, rt, ct.property);
    if (bad) throw new AccordError('forbidden', bad);
    const lt = offer.roles.lender ? offer.quotes.find(x => x.issuer === offer.roles.lender)?.terms as unknown as LenderQuoteTerms | undefined : undefined;
    if (sellerPart(st!, lt?.payoff.amount ?? 0, ct.amount.amount) <= 0) throw new AccordError('forbidden', 'the buyer must pay their own part');
    const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment | undefined;
    if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
    if (p.currency !== ct.amount.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the quotes');
    if (!samePlan(withoutSeat(p.plan), salePlan(st!, rt!, true))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
    if (p.keys?.creditor !== ct.deal_key || JSON.stringify(p.pay_to?.creditor) !== JSON.stringify(ct.pay_to) || JSON.stringify(p.pay_to?.seller) !== JSON.stringify(st!.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
  }
  /** The deal is open — deposit the credit on the seller's line; the transfer is recorded — the credit is on the buyer, the item is pledged to us. */
  private async creditEvent(e: DealEvent, offer: { roles: Record<string, Did>; quotes: Quote[]; terms: Json }) {
    const ct = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as CreditQuoteTerms | undefined;
    if (!ct) return;
    const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment;
    if (e.kind === 'opened') {
      const st = offer.quotes.find(x => x.issuer === offer.roles.seller)!.terms as unknown as SellerQuoteTerms;
      if (this.node.hasLine(e.escrow, extraLines(st, true).loan!, 'creditor')) return;   // the credit is already deposited (repeat)
      const r = await this.node.deposit(e.escrow as HashId, 'creditor', p.currency, [{ payout: extraLines(st, true).loan!, cap: ct.amount.amount, to: p.pay_to.seller! }]).catch(err => ({ ok: false, error: (err as Error).message }));
      this.opts.log?.(r.ok ? `purchase ${e.escrow}: credit deposited` : `credit not deposited: ${(r as { error?: string }).error}`);
    } else if (factBy(e, 'registered', 'registry')) {
      // the schedule counts from the time of the registration fact: the borrower's agent sees the same time
      const start = Date.parse(factBy(e, 'registered', 'registry')!.at), was = this.loan(ct.property)?.credit;
      if (was && was.start >= start) return;                             // the credit is already being serviced (repeat), or a newer one
      const t = offer.terms as Record<string, Json>;
      this.lend({ property: ct.property, borrower: ct.borrower, payoff: ct.amount, note: `purchase credit, deal ${e.escrow}`,
        credit: { deal: e.escrow, start, schedule: ct.schedule, paid: [], overdue: [], registry: offer.roles.registry!, registry_url: String(t.registry_url) } } as Loan);
      this.armOverdue(ct.property);
      this.opts.log?.(`credit for ${ct.property}: granted, pledge recorded`);
    }
  }

  // ---------- foreclosure (ADR 0083) ----------

  /**
   * The court warrant is received (the default was proved in court — outside the protocol): give it to the registry — it marks the
   * foreclosure, and the bank puts the item up for sale at price. From the price — the debt, the remainder — to the owner.
   */
  async foreclose(property: string, warrant: Json, how: { price: number } | { auction: { deposit: number; close_ms: number; reveal_ms: number; pay_ms: number; min_price?: number } }) {
    const l = this.loan(property);
    if (!l?.credit || l.repaid) throw new Error('there is no credit for this object');
    // by auction — the minimum price is at least the debt plus one unit: the owner's remainder and the debt to the bank are covered
    const price = 'price' in how ? how.price : Math.max(how.auction.min_price ?? 0, l.payoff.amount + 1);
    if (price <= l.payoff.amount) throw new Error('the price is below the debt — the sale would not cover the debt (outside the example)');
    const res = await request(this.node.reach(l.credit.registry, l.credit.registry_url), this.node.keys, createEnvelope(this.node.keys, { to: l.credit.registry, type: 'property.foreclose', body: { warrant } }), 'property.foreclose');
    const body = res.body as { accepted?: boolean; statement?: Statement };
    if (!body.accepted || !body.statement) throw new Error('the registry did not accept the warrant');
    this.disarm(property);
    let auction: string | undefined;
    if ('auction' in how) {
      auction = `foreclosure:${property}:${Date.now()}`;
      this.auction.open({ lot: auction, currency: l.payoff.currency, min_price: price, deposit: how.auction.deposit, closes_at: new Date(Date.now() + how.auction.close_ms).toISOString(), reveal_ms: how.auction.reveal_ms, pay_ms: how.auction.pay_ms });
    }
    this.save({ ...l, sale: { warrant, price, statement: body.statement, ...(auction ? { auction } : {}) } });
    this.opts.log?.(`${property}: foreclosure, ${auction ? `auction ${auction} from ${price}` : `sale for ${price}`}`);
    return auction;
  }
  private foreclosureQuote(property: string, rid: string, from: Did) {
    const l = this.loan(property);
    if (!l?.credit || !l.sale || l.repaid) throw new AccordError('not_found', 'no such sale');
    // by auction — only to the winner and at the price from the result
    let price = l.sale.price, credit: number | undefined;
    if (l.sale.auction) {
      const w = this.auction.winner(l.sale.auction);
      if (!w) throw new AccordError('conflict', 'the auction is not finished yet or there is no winner');
      if (w.bidder !== from) throw new AccordError('forbidden', 'another bidder won the auction');
      price = w.price; credit = this.auction.due(l.sale.auction)!.credit;   // the winner's bid deposit counts towards the debt
    }
    const a = this.node.deals().deal(l.credit.deal as HashId)?.agreement;
    const p = (a?.offer.terms as Record<string, Json> | undefined)?.payment as unknown as SalePayment | undefined;
    if (!a || !p) throw new AccordError('internal', 'the purchase deal is missing');
    const st = l.sale.statement;
    const terms: ForeclosureQuoteTerms = { property, kind: st.kind, description: st.description, price: { amount: price, currency: l.payoff.currency }, debt: l.payoff,
      owner: a.offer.roles.buyer!, owner_pay_to: p.pay_to.buyer!, warrant: l.sale.warrant, registry: { did: l.credit.registry, url: l.credit.registry_url },
      credential: this.passport(), deal_key: this.node.dealKey(`quote:${rid}`), pay_to: this.node.payTo(), ...(credit ? { credit: { amount: credit, currency: l.payoff.currency } } : {}) };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  private async acceptForeclosureSale(offer: { roles: Record<string, Did>; quotes: Quote[]; terms: Json }, q: Quote | undefined) {
    if (!q) throw new AccordError('forbidden', 'our quote is missing');
    const ft = q.terms as unknown as ForeclosureQuoteTerms;
    const l = this.loan(ft.property);
    if (!l?.sale || l.repaid || Object.keys(offer.roles).sort().join(',') !== 'buyer,registry,seller' || offer.roles.registry !== l.credit?.registry) throw new AccordError('forbidden', 'roles: buyer, seller, registry — our registry');
    const rq = offer.quotes.find(x => x.issuer === offer.roles.registry);
    if (!rq) throw new AccordError('forbidden', 'no registry quote');
    const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment | undefined;
    if (!p || !this.opts.chains.includes(p.chain) || p.currency !== ft.price.currency || !samePlan(p.plan, foreclosureSalePlan(ft, rq.terms as unknown as RegistryQuoteTerms))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
    if (p.keys?.seller !== ft.deal_key || JSON.stringify(p.pay_to?.seller) !== JSON.stringify(ft.pay_to)) throw new AccordError('forbidden', 'the bank key and address must be from the quote');
  }
  /** The debt is locked on our line — an application to the registry; the transfer is recorded — the credit is closed by foreclosure. */
  private async saleEvent(e: DealEvent, offer: { quotes: Quote[] }) {
    const ft = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as ForeclosureQuoteTerms | undefined;
    const l = ft ? this.loan(ft.property) : null;
    if (!ft || !l?.credit) return;
    // the purchase fell through (the registry refused or ran out of time) — the winner's bid deposit goes back
    if (e.kind === 'refundable' && e.line?.payout === FLINE.debt && l.sale?.auction) { await this.auction.settle(l.sale.auction); return; }
    if (factBy(e, 'registered', 'registry')) {
      if (l.foreclosed === e.escrow) return;                             // repeat after connecting
      this.save({ ...l, repaid: e.escrow, foreclosed: e.escrow });
      if (l.sale?.auction) await this.auction.credit(l.sale.auction);
      this.opts.log?.(`${ft.property}: sold by foreclosure, the debt is paid off from the price`);
      for (const fn of [...this.repaidFns]) fn(ft.property);
      return;
    }
    if (e.kind !== 'line' || e.line?.payout !== FLINE.debt || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
    if (e.line.opening.cap !== debtDue(ft)) { this.opts.log?.(`sale ${e.escrow}: wrong debt amount locked`); return; }
    if (l.sale?.auction) await this.auction.bought(l.sale.auction);
    if (l.sale?.requested === e.escrow) return;                          // the application is already submitted
    if (l.sale) this.save({ ...l, sale: { ...l.sale, requested: e.escrow } });
    await request(this.node.reach(l.credit.registry, l.credit.registry_url), this.node.keys, createEnvelope(this.node.keys, { to: l.credit.registry, type: 'property.register', body: { agreement: e.escrow } }), 'property.register');
  }

  /**
   * Start servicing a credit by schedule (seller installments, ADR 0085: the seller is the creditor itself): a credit record and a one-shot
   * trigger for an overdue payment. Then the same payments, early repayment and lifting of the pledge as with a bank.
   */
  startCredit(l: Loan) { this.save(l); this.armOverdue(l.property); }

  // ---------- scheduled repayment (ADR 0082) ----------

  private loanByDeal(deal: string): Loan | null { return Object.values(this.all()).find(l => l.credit?.deal === deal) ?? null; }
  private next(l: Loan): number | null { const c = l.credit!; for (let k = 0; k < c.schedule.amounts.length; k++) if (!c.paid.includes(k)) return k; return null; }
  private async installmentQuote(from: Did, b: { credit?: unknown; k?: unknown }, rid: string) {
    const l = this.loanByDeal(String(b.credit ?? ''));
    if (!l?.credit || l.repaid || l.borrower !== from) throw new AccordError('not_found', 'you have no such credit');
    const k = b.k === 'rest' ? 'rest' as const : Number(b.k);
    // payments go in order: only the next unpaid one or the whole remaining debt
    if (k !== 'rest' && k !== this.next(l)) throw new AccordError('conflict', `the payment due is payment ${(this.next(l) ?? 0) + 1}`);
    const amount = k === 'rest' ? creditRest(l.credit.schedule, l.credit.paid) : l.credit.schedule.amounts[k]!;
    const terms: InstallmentQuoteTerms = { credit: l.credit.deal, k, amount: { amount, currency: l.payoff.currency }, deal_key: this.node.dealKey(`quote:${rid}`), pay_to: this.node.payTo() };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  private async acceptInstallment(offer: { roles: Record<string, Did>; terms: Json }, q: Quote | undefined) {
    if (!q) throw new AccordError('forbidden', 'our quote is missing');
    const it = q.terms as unknown as InstallmentQuoteTerms, t = offer.terms as Record<string, Json>;
    if (Object.keys(offer.roles).sort().join(',') !== 'borrower,creditor') throw new AccordError('forbidden', 'the roles in a payment are borrower and creditor');
    if (t.credit !== it.credit || t.k !== it.k) throw new AccordError('forbidden', 'the payment does not follow our quote');
    const l = this.loanByDeal(it.credit);
    if (!l?.credit || l.repaid || l.borrower !== offer.roles.borrower || (it.k !== 'rest' && l.credit.paid.includes(it.k))) throw new AccordError('conflict', 'this payment is not needed');
    const p = t.payment as unknown as SalePayment | undefined;
    if (!p || !this.opts.chains.includes(p.chain) || p.currency !== it.amount.currency || !samePlan(p.plan, installmentPlan())) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
    if (p.keys?.creditor !== it.deal_key || JSON.stringify(p.pay_to?.creditor) !== JSON.stringify(it.pay_to)) throw new AccordError('forbidden', 'the bank key and address must be from the quote');
  }
  private async installmentEvent(e: DealEvent, offer: { quotes: Quote[]; terms: Json }) {
    if (e.kind !== 'line' || e.line?.payout !== 0 || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
    const it = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as InstallmentQuoteTerms | undefined;
    const l = it ? this.loanByDeal(it.credit) : null;
    if (!it || !l?.credit || l.repaid) return;
    if (e.line.opening.cap !== it.amount.amount) { this.opts.log?.(`credit payment ${e.escrow} is not the amount from the quote`); return; }
    const c = l.credit, n = c.schedule.amounts.length;
    const paid = it.k === 'rest' ? Array.from({ length: n }, (_, k) => k) : [...new Set([...c.paid, it.k])].sort((a, b) => a - b);
    const done = paid.length === n;
    // the remaining debt — the bank answers with it if the item is sold with the pledge (ADR 0080)
    this.save({ ...l, payoff: { ...l.payoff, amount: creditRest(c.schedule, paid) }, credit: { ...c, paid }, ...(done ? { repaid: e.escrow, lifting: true } : {}) });
    this.opts.log?.(`credit for ${l.property}: ${it.k === 'rest' ? 'repaid early' : `payment ${it.k + 1} of ${n}`}`);
    if (!done) return this.armOverdue(l.property);
    this.disarm(l.property);
    await this.liftPledge(l.property);
  }
  /** The credit is repaid — lift our pledge in the registry. If the registry does not answer, again after a growing pause and after a restart. */
  private async liftPledge(property: string, attempt = 0): Promise<void> {
    const l = this.loan(property), c = l?.credit;
    if (!l?.lifting || !c || this.stopped) return;
    const err = await request(this.node.reach(c.registry, c.registry_url), this.node.keys, createEnvelope(this.node.keys, { to: c.registry, type: 'property.lift', body: { property, kind: 'pledge' } }), 'property.lift').then(() => null, e => e as Error);
    // "no pledge" — it was lifted, only the answer was lost
    if (err && !/you have no pledge/.test(err.message)) {
      this.opts.log?.(`credit for ${property}: the pledge is not lifted yet: ${err.message}`);
      this.timers.set(`lift:${property}`, atTime(Date.now() + reconnectPause(attempt + 1), () => void this.liftPledge(property, attempt + 1)));
      return;
    }
    const { lifting: _, ...rest } = this.loan(property)!;
    this.save(rest);
    this.opts.log?.(`credit for ${property}: pledge lifted`);
    for (const fn of [...this.repaidFns]) fn(property);
  }
  /** A one-shot trigger for the next payment's due time plus grace: not paid — overdue. */
  private armOverdue(property: string) {
    this.disarm(property);
    const l = this.loan(property), k = l?.credit && !l.repaid ? this.next(l) : null;
    if (!l?.credit || k === null || l.credit.overdue.includes(k)) return;
    const at = installmentDue(l.credit.start, l.credit.schedule, k) + (this.opts.credit?.grace_ms ?? 0);
    this.timers.set(property, atTime(at, () => {
      this.timers.delete(property);
      const x = this.loan(property);
      if (!x?.credit || x.repaid || x.credit.paid.includes(k)) return;
      this.save({ ...x, credit: { ...x.credit, overdue: [...new Set([...x.credit.overdue, k])] } });
      this.opts.log?.(`credit for ${property}: payment ${k + 1} is overdue`);
      for (const fn of [...this.overdueFns]) fn({ property, k });
    }));
  }
}
