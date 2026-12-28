// Example of a seller node (ADR 0078, profile property/v0): a person or an organization (a car dealer, a developer) sells what
// is recorded to them in a title registry. Quote: price, handover term, title document, registry, arbiters.
// Acceptance only by the profile's plan with the price from the listing and the registry that issued the document. Having seen the price in the network on
// its line, it deposits the guarantee of the arbiter's fee and applies to the registry. The item is passed by on-site handover (ADR 0076).
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, AUCTION_PROFILE, verifyQuote, presentDocument, selectDisclosures, request, createEnvelope, HttpChannel,
  type Did, type Json, type HashId, type ArbiterFeeCap, type Quote, type ProximityLink, type HeldDocument, writeJson, offerId } from 'accord-core';
import { factBy, type DealEvent } from '../../../accord-chain/src/index.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { Lender } from './lender-service.ts';
import { PROFILE, TITLE_FIELDS, LINE, DEFAULT_FEE_CAP, salePlan, earnestLines, extraLines, sellerPart, saleRoles, makeSchedule, samePlan, checkSaleArbiter, actHash,
  type Act, type Kind, type Money, type Geo, type BundleT, type SellerQuoteTerms, type RegistryQuoteTerms, type LenderQuoteTerms, type CreditQuoteTerms, type SalePayment } from './profile.ts';

/** Listing: object, price, place; for a car — make, model, year, mileage. The seller has the title document. */
export interface Listing { property: string; kind: Kind; description: string; price: Money; location: Geo; title: HeldDocument;
  make?: string; model?: string; year?: number; mileage_km?: number; area_m2?: number;
  /** The item is pledged: the bank whose debt is paid off from the price (ADR 0080). Not published in the catalog. */
  payoff?: { lender: Did; url: string } }
export interface SellerOptions {
  chains: Did[];
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** The registry that issued the documents (the transfer is registered there too). */
  registry: { did: Did; url: string };
  /** Term for handing over the item, from the payment lock. */
  handover_ms: number;
  /** We agree to a preliminary agreement: earnest money (a share of the price), term for the rest, term for the counter-earnest. */
  earnest?: { bp: number; due_ms: number; counter_ms: number };
  /** Seller installments (ADR 0085): a down payment of at least down_bp of the price, the rest — installments payments every period_ms, rate_bp per period on the remaining debt, grace before a payment is overdue. */
  installments?: { down_bp: number; installments: number; rate_bp: number; period_ms: number; grace_ms: number };
  log?: (s: string) => void;
}
interface DealFile { property: string; buyer: Did; pending?: Act; handed?: Act; requested?: boolean; earnest?: number;
  /** Purchase on credit: whether the part of the price from the buyer's bank and the buyer's own part have arrived. */
  credit?: boolean; price?: boolean }

export class Seller {
  readonly listings = new Map<string, Listing>();
  /** Servicing installments: the same module as the bank's (schedule, payments, overdue, lifting the pledge). */
  readonly desk: Lender;
  constructor(readonly node: Node, readonly opts: SellerOptions) {
    mkdirSync(this.dDir, { recursive: true });
    this.desk = new Lender(node, { chains: opts.chains, arbiters: opts.arbiters, ...(opts.installments ? { credit: { ltv_bp: 10_000 - opts.installments.down_bp, ...opts.installments } } : {}), ...(opts.log ? { log: opts.log } : {}) });
  }
  private get deskB() { return this.desk.behavior(); }
  stop() { this.desk.stop(); }
  /** The deal is handled by the credit module: an installment payment, an auction bid, a foreclosure sale (ADR 0085). */
  private deskDeal(offer: { terms: Json; quotes: Quote[] }, profile?: string) {
    if (profile === AUCTION_PROFILE || (offer.terms as Record<string, Json>).credit !== undefined) return true;
    const mine = offer.quotes.find(q => q.issuer === this.node.did)?.terms as Record<string, Json> | undefined;
    return !!mine && mine.warrant !== undefined && mine.debt !== undefined;
  }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'property'); }
  private file(id: string) { return join(this.dDir, `${id.replace(':', '-')}.json`); }
  deal(id: string): DealFile | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as DealFile : null; }
  private save(id: string, d: DealFile) { writeJson(this.file(id), d); }
  private get resFile() { return join(this.dDir, 'reserved.json'); }
  /** Objects with a deal in progress: we do not sell them a second time. */
  /** By which deal; until — accepted but not concluded yet: held till then. */
  private reserved(): Record<string, { deal: string; until?: number }> { return existsSync(this.resFile) ? Object.fromEntries(Object.entries(JSON.parse(readFileSync(this.resFile, 'utf8')) as Record<string, { deal: string; until?: number }>).filter(([, x]) => x.until === undefined || x.until > Date.now())) : {}; }
  private reserve(property: string, x: { deal: string; until?: number }) { writeJson(this.resFile, { ...this.reserved(), [property]: x }); }
  private release(property: string, deal: string) { const r = this.reserved(); if (r[property]?.deal === deal) { delete r[property]; writeJson(this.resFile, r); } }
  list(l: Listing) { this.listings.set(l.property, l); }

  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the seller has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', 'human']) };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const rb = (req.body ?? {}) as { installment?: unknown; foreclosure?: unknown };
        if (rb.installment || rb.foreclosure || this.desk.auction.isQuote(req)) return this.deskB.quote!(req);
        const b = (req.body ?? {}) as { property?: unknown; preliminary?: unknown; installments?: unknown };
        const l = this.listings.get(String(b.property ?? ''));
        if (!l) throw new AccordError('not_found', 'no such listing');
        const e = this.opts.earnest;
        if (b.preliminary === true && !e) throw new AccordError('forbidden', 'we do not offer a preliminary agreement');
        if (this.reserved()[l.property]) throw new AccordError('conflict', 'a deal for this object is already in progress');
        // installments: the buyer asks for an amount on credit; no more than a share of the price
        let inst: SellerQuoteTerms['installments'];
        if (b.installments !== undefined) {
          const io = this.opts.installments, amount = Number(b.installments);
          if (!io) throw new AccordError('forbidden', 'we do not offer installments');
          if (b.preliminary === true) throw new AccordError('forbidden', 'installments and earnest money in one deal are not supported yet');
          if (!Number.isSafeInteger(amount) || amount <= 0 || amount > Math.floor(l.price.amount * (10_000 - io.down_bp) / 10_000)) throw new AccordError('forbidden', `down payment — at least ${io.down_bp / 100}% of the price`);
          inst = { amount: { amount, currency: l.price.currency }, schedule: makeSchedule(amount, io.installments, io.rate_bp, io.period_ms) };
        }
        const terms: SellerQuoteTerms = { property: l.property, kind: l.kind, description: l.description, price: l.price, handover_ms: this.opts.handover_ms,
          title: presentDocument(l.title, TITLE_FIELDS) as unknown as Json, registry: this.opts.registry, credential: this.passport(),
          ...(l.payoff ? { payoff: l.payoff } : {}), ...(inst ? { installments: inst } : {}),
          ...(b.preliminary === true && e ? { earnest: { amount: Math.floor(l.price.amount * e.bp / 10_000), due_ms: e.due_ms, counter_ms: e.counter_ms } } : {}),
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (this.deskDeal({ terms: offer.terms, quotes: ctx.myQuotes }, offer.profile)) return this.deskB.accept!(offer, ctx);
        if (!ctx.roles.includes('seller') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the seller in this deal');
        const q0 = ctx.myQuotes[0]?.terms as unknown as SellerQuoteTerms | undefined;
        const want = saleRoles({ lender: !!q0?.payoff, creditor: !!offer.roles.creditor });
        if (Object.keys(offer.roles).sort().join(',') !== want) throw new AccordError('forbidden', `roles: ${want}`);
        if (q0?.payoff && offer.roles.lender !== q0.payoff.lender) throw new AccordError('forbidden', 'the lender must be our bank');
        if (offer.roles.registry !== this.opts.registry.did) throw new AccordError('forbidden', 'registration must be in the registry that issued the document');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is missing');
        const qt = q.terms as unknown as SellerQuoteTerms;
        const rq = offer.quotes.find(x => x.issuer === this.opts.registry.did) as Quote | undefined;
        if (!rq || !verifyQuote(rq, { to: offer.author }).ok) throw new AccordError('forbidden', 'no registry quote');
        const rt = rq.terms as unknown as RegistryQuoteTerms;
        if (rt.statement.property !== qt.property || rt.statement.owner !== this.did) throw new AccordError('forbidden', 'the statement is not for our object');
        if (this.reserved()[qt.property]) throw new AccordError('conflict', 'a deal for this object is already in progress');
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as SalePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if (p.currency !== qt.price.currency || rt.price.currency !== p.currency || rt.price.amount !== qt.price.amount) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        try { checkSaleArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (qt.payoff) {
          const lq = offer.quotes.find(x => x.issuer === qt.payoff!.lender);
          const lt = lq?.terms as unknown as LenderQuoteTerms | undefined;
          if (!lq || !verifyQuote(lq, { to: offer.author }).ok || lt?.property !== qt.property || lt.payoff.currency !== p.currency || lt.borrower !== this.did) throw new AccordError('forbidden', 'no quote from our bank');
          if (sellerPart(qt, lt.payoff.amount) <= 0) throw new AccordError('forbidden', 'the debt is larger than the price');
        }
        if (offer.roles.creditor) {
          const cq = offer.quotes.find(x => x.issuer === offer.roles.creditor);
          const ct = cq?.terms as unknown as CreditQuoteTerms | undefined;
          if (!cq || !verifyQuote(cq, { to: offer.author }).ok || ct?.property !== qt.property || ct.amount.currency !== p.currency || ct.borrower !== offer.roles.buyer) throw new AccordError('forbidden', 'no quote from the buyer\'s bank');
        }
        let plan;
        try { plan = salePlan(qt, rt, !!offer.roles.creditor); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, plan)) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.seller !== qt.deal_key || JSON.stringify(p.pay_to?.seller) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter || !p.pay_to?.buyer) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        if (this.reserved()[qt.property]) throw new AccordError('conflict', 'a deal for this object is already in progress');
        this.reserve(qt.property, { deal: offerId(offer), until: acceptedUntil(offer) });
      },
      concluded: async a => {
        if (this.deskDeal(a.offer, a.offer.profile)) return;
        const qt = a.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as SellerQuoteTerms;
        if (qt?.property) this.reserve(qt.property, { deal: offerId(a.offer) });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const dl = this.node.deals().deal(e.escrow as HashId);
        if (!dl) return;
        if (this.desk.auction.isDeal(e.escrow) || this.deskDeal(dl.agreement.offer, dl.agreement.offer.profile)) return this.deskB.escrow!(e);
        const offer = dl.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as SalePayment;
        const qt = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as SellerQuoteTerms | undefined;
        if (!qt) return;
        const reg = factBy(e, 'registered', 'registry');
        if (reg) {
          this.listings.delete(qt.property); this.opts.log?.(`sale ${e.escrow}: ${qt.property} recorded to the buyer`);
          // installments: our pledge was recorded at the same registration — service the credit by the schedule from the time of the fact
          const start = Date.parse(reg.at), was = this.desk.loan(qt.property)?.credit;
          if (qt.installments && !(was && was.start >= start)) this.desk.startCredit({ property: qt.property, borrower: offer.roles.buyer!, payoff: qt.installments.amount, note: `installments, deal ${e.escrow}`,
            credit: { deal: e.escrow, start, schedule: qt.installments.schedule, paid: [], overdue: [], registry: offer.roles.registry!, registry_url: String(t.registry_url) } });
        }
        if (e.kind === 'closed' || e.kind === 'unpaid') this.release(qt.property, e.escrow);
        if (e.kind !== 'line' || !e.line || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        const credit = !!offer.roles.creditor, E = qt.earnest?.amount ?? 0, EL = earnestLines(qt, credit), XL = extraLines(qt, credit);
        const cq = credit ? offer.quotes.find(x => x.issuer === offer.roles.creditor) : undefined;
        const loan = (cq?.terms as unknown as CreditQuoteTerms | undefined)?.amount.amount ?? 0;
        const lq = qt.payoff ? offer.quotes.find(x => x.issuer === qt.payoff!.lender) : undefined;
        const payoff = (lq?.terms as unknown as LenderQuoteTerms | undefined)?.payoff.amount ?? 0;
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const guarantee = { payout: LINE.arbiter, cap: fee, to: p.pay_to.arbiter! };
        // preliminary agreement: the earnest money arrived — deposit the counter-earnest and the guarantee of the arbiter's fee
        if (qt.earnest && e.line.payout === EL.earnest) {
          if (this.node.hasLine(e.escrow, LINE.arbiter, 'seller')) return;
          if (e.line.opening.cap !== E) { this.opts.log?.(`sale ${e.escrow}: wrong earnest money`); return; }
          if (!this.deal(e.escrow)) this.save(e.escrow, { property: qt.property, buyer: offer.roles.buyer!, earnest: E });
          const r = await this.node.deposit(e.escrow as HashId, 'seller', p.currency, [{ payout: EL.counter, cap: E, to: p.pay_to.buyer! }, guarantee]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `sale ${e.escrow}: earnest money received, counter-earnest deposited` : `counter-earnest not deposited: ${(r as { error?: string }).error}`);
          return;
        }
        // the credit of the buyer's bank is the second part of the price: we apply when both have arrived
        if (credit && e.line.payout === XL.loan) {
          if (e.line.opening.cap !== loan) { this.opts.log?.(`sale ${e.escrow}: the bank credit has a wrong amount`); return; }
          const d = this.deal(e.escrow);
          this.save(e.escrow, { ...(d ?? { property: qt.property, buyer: offer.roles.buyer! }), credit: true });
          if (d?.price && !d.requested) await this.requestRegistration(e.escrow as HashId);
          return;
        }
        if (e.line.payout !== LINE.price) return;
        if (e.line.opening.cap !== sellerPart(qt, payoff, loan + (qt.installments?.amount.amount ?? 0))) { this.opts.log?.(`sale ${e.escrow}: wrong price locked — not applying`); return; }
        if (!qt.earnest) {
          if (!this.deal(e.escrow)?.price) this.save(e.escrow, { ...(this.deal(e.escrow) ?? { property: qt.property, buyer: offer.roles.buyer! }), price: true });
          // the guarantee of the arbiter's fee — before the application
          const r = this.node.hasLine(e.escrow, LINE.arbiter, 'seller') ? { ok: true } : await this.node.deposit(e.escrow as HashId, 'seller', p.currency, [guarantee]).catch(err => ({ ok: false, error: (err as Error).message }));
          if (!r.ok) { this.opts.log?.(`arbiter guarantee not deposited: ${(r as { error?: string }).error}`); return; }
        } else if (!this.deal(e.escrow) || this.deal(e.escrow)!.requested) return;
        if (credit && !this.deal(e.escrow)!.credit) return;
        if (this.deal(e.escrow)!.requested) return;
        await this.requestRegistration(e.escrow as HashId);
      },
    };
  }

  /** Application to the registry: the price on our line is fully locked — we ask to record the transfer. */
  async requestRegistration(id: HashId) {
    const res = await request(new HttpChannel(this.opts.registry.url), this.node.keys, createEnvelope(this.node.keys, { to: this.opts.registry.did, type: 'property.register', body: { agreement: id } }), 'property.register');
    this.save(id, { ...this.deal(id)!, requested: true });
    this.opts.log?.(`sale ${id}: application is with the registry`);
    return res.body as { accepted: boolean; term_ms: number };
  }

  /** Handover act: what we hand over (keys, documents), photos, mileage. The buyer confirms the meeting under this act. */
  handoverAct(id: HashId, o: { items: string[]; photos: string[]; mileage_km?: number }): Act {
    const d = this.deal(id);
    if (!d) throw new Error('the deal is not paid');
    const act: Act = { property: d.property, items: o.items, photos: o.photos, ...(o.mileage_km !== undefined ? { mileage_km: o.mileage_km } : {}), at: new Date().toISOString() };
    this.save(id, { ...d, pending: act });
    return act;
  }
  /** Hand over the item: a meeting with the buyer over the near channel under the act (ADR 0076). */
  async handOver(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'buyer', role: 'seller', about: actHash(act) });
    const r = await this.node.fact(id, 'handed', { about: actHash(act), cosign: cosign as unknown as Json }, 'seller');
    if (r.ok) { const { pending: _p, ...rest } = this.deal(id)!; this.save(id, { ...rest, handed: act }); }
    return r;
  }
  /** Withdraw from a preliminary agreement before the rest is paid: the buyer gets the earnest money back and the counter-earnest. */
  withdraw(id: HashId, reason: string) { return this.node.fact(id, 'withdraw', { reason }, 'seller'); }
  /** A dispute goes to the arbiter. */
  dispute(id: HashId, reason: string) { return this.node.fact(id, 'disputed', { reason }, 'seller'); }
}

/** Publish the listings (schema property). */
export async function publishListings(s: Seller, indexer: Did) {
  for (const l of s.listings.values()) {
    const { title: _t, payoff: _p, ...card } = l;
    await s.node.publish(indexer, 'property', 'property.listing', card as unknown as Json);
  }
}
