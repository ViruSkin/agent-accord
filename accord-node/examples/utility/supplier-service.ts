// Example of a utility supplier node (ADR 0103, profile utility/v0): an agreement for a metering point with the subscriber's deposit
// and an arbiter drawn by lot, the subscriber's meter by its verification document, the price only by the regulated tariff. Each period
// the subscriber's agent brings a reading signed by the meter; the supplier calculates the bill by the tariff itself and accepts the payment.
// It charges nothing by itself. The end is an act with the debt by the final reading; the debt comes from the deposit.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, replyTo, presentDocument, type Did, type Json, type HashId, type ArbiterFeeCap, type Quote, type MessageHandler, type HeldDocument, type TrustView, writeJson } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, TARIFF_FIELDS, utilityPlan, periodPlan, samePlan, checkArbiter, checkTariff, checkMeter, readingOk, billOf, nextBase, renewBase,
  finalDebt, depositOf, started, periodEnd, type Resource, type Reading, type Tariff, type Money, type UtilityTiming, type SupplierQuoteTerms, type PeriodQuoteTerms, type UtilityPayment } from './profile.ts';

export interface SupplierOptions {
  chains: Did[];
  /** Trust view: passports of verification laboratories and the regulator. */
  view: () => TrustView;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  resource: Resource; zone: string;
  /** Tariff — the regulator's document for us; a new tariff — setTariff. */
  tariff: HeldDocument;
  timing: UtilityTiming;
  log?: (s: string) => void;
}
/** What the supplier keeps about an agreement: point, subscriber, meter and verification term, last accepted reading, paid periods. */
interface Contract { point: string; subscriber: Did; from: string; meter: Did; until: string; base: Reading | null; paid: number[]; closed?: { debt: number; reading: Reading; unpaid: number; tariff: Json } }

export class UtilitySupplier {
  private tariffDoc: HeldDocument;
  constructor(readonly node: Node, readonly opts: SupplierOptions) { this.tariffDoc = opts.tariff; mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'utility'); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  contract(id: string): Contract | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Contract : null; }
  private save(id: string, c: Contract) { writeJson(this.file(id), c); }
  private busyFile() { return join(this.dir, 'points.json'); }
  /** Points with an agreement: by which quote; until — accepted but not concluded yet, held till then. */
  private busy(): Record<string, { quote: string; until?: number }> { return existsSync(this.busyFile()) ? Object.fromEntries(Object.entries(JSON.parse(readFileSync(this.busyFile(), 'utf8')) as Record<string, { quote: string; until?: number }>).filter(([, x]) => x.until === undefined || x.until > Date.now())) : {}; }
  private take(point: string, x: { quote: string; until?: number }) { writeJson(this.busyFile(), { ...this.busy(), [point]: x }); }
  /** The regulator set a new tariff: it applies from the next bill. */
  setTariff(doc: HeldDocument) { this.tariffDoc = doc; }
  private tariff(): Tariff {
    const v = checkTariff(this.tariffP(), this.did, this.opts.view(), { resource: this.opts.resource, zone: this.opts.zone });
    if (!v.ok) throw new AccordError('conflict', `tariff: ${v.errors.join('; ')}`);
    return v.tariff;
  }
  private tariffP() { return presentDocument(this.tariffDoc, TARIFF_FIELDS) as unknown as Json; }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { point?: unknown; meter?: unknown; reading?: unknown; utility?: unknown; period?: unknown };
        if (!readingOk(b.reading)) throw new AccordError('bad_request', 'a reading signed by the meter is required');
        const r = b.reading;
        if (typeof b.utility === 'string') {
          // period payment: only the subscriber of the agreement, in order, with a reading from the end of the period
          const c = this.contract(b.utility), k = Number(b.period);
          if (!c || c.subscriber !== req.from) throw new AccordError('forbidden', 'this is not your agreement');
          if (c.closed) throw new AccordError('conflict', 'the agreement has ended');
          if (k !== c.paid.length) throw new AccordError('conflict', `the period to pay is ${c.paid.length}`);
          if (Date.parse(r.at) < periodEnd(c.from, this.opts.timing, k)) throw new AccordError('conflict', 'the reading was taken before the end of the period');
          let { until, base } = c;
          if (b.meter !== undefined) {
            // a new verification of the same meter
            const m = checkMeter(b.meter, req.from, this.opts.view(), { resource: this.opts.resource });
            if (!m.ok || m.meter.meter !== c.meter) throw new AccordError('forbidden', `verification: ${m.ok ? 'another meter' : m.errors.join('; ')}`);
            base = renewBase(base, until, r.at); until = m.meter.until;
          }
          const terms: PeriodQuoteTerms = { utility: b.utility, period: k, reading: r, tariff: this.tariffP(), bill: billOf(this.tariff(), base, r, c.meter, until),
            deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
          this.save(b.utility, { ...c, until, base });
          return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
        }
        // agreement for a metering point: a meter verified by a laboratory, a reading of this meter taken just now
        if (typeof b.point !== 'string') throw new AccordError('bad_request', '{ point, meter, reading }');
        if (this.busy()[b.point]) throw new AccordError('conflict', 'the point already has an agreement');
        const m = checkMeter(b.meter, req.from, this.opts.view(), { resource: this.opts.resource });
        if (!m.ok) throw new AccordError('forbidden', `meter: ${m.errors.join('; ')}`);
        if (m.meter.point !== b.point || r.meter !== m.meter.meter) throw new AccordError('forbidden', 'the meter is not from this point or the reading is not from this meter');
        if (Math.abs(Date.now() - Date.parse(r.at)) > 10 * 60_000) throw new AccordError('bad_request', 'the reading is old');
        const t = this.tariff();
        const terms: SupplierQuoteTerms = { resource: this.opts.resource, zone: this.opts.zone, point: b.point, from: new Date().toISOString(), timing: this.opts.timing,
          tariff: this.tariffP(), meter: m.meter.meter, until: m.meter.until, base: r, deposit: { amount: depositOf(t), currency: t.currency },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('supplier') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the supplier here');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as UtilityPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if ((q.terms as Record<string, Json>).utility !== undefined) {
          const pq = q.terms as unknown as PeriodQuoteTerms;
          if (Object.keys(offer.roles).sort().join(',') !== 'subscriber,supplier') throw new AccordError('forbidden', 'the roles in a period payment are subscriber and supplier');
          if (t.utility !== pq.utility || t.period !== pq.period) throw new AccordError('forbidden', 'the payment does not follow our quote');
          const c = this.contract(pq.utility);
          if (!c || c.closed || c.subscriber !== offer.roles.subscriber || c.paid.includes(pq.period)) throw new AccordError('conflict', 'this period does not need to be paid');
          if (p.currency !== (this.node.deals().deal(pq.utility as HashId)?.agreement.offer.terms as unknown as { payment: UtilityPayment } | undefined)?.payment.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the agreement');
          if (!samePlan(p.plan, periodPlan())) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
          if (p.keys?.supplier !== pq.deal_key || JSON.stringify(p.pay_to?.supplier) !== JSON.stringify(pq.pay_to)) throw new AccordError('forbidden', 'keys and addresses must be from the quote');
          return;
        }
        const qt = q.terms as unknown as SupplierQuoteTerms;
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,subscriber,supplier') throw new AccordError('forbidden', 'the roles in the agreement are subscriber, supplier and arbiter');
        if (p.currency !== qt.deposit.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the tariff');
        try { checkArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, utilityPlan(qt.timing))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.supplier !== qt.deal_key || JSON.stringify(p.pay_to?.supplier) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        if (this.busy()[qt.point]) throw new AccordError('conflict', 'the point already has an agreement');
        this.take(qt.point, { quote: q.id, until: acceptedUntil(offer) });
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!;
        if ((q.terms as Record<string, Json>).utility !== undefined) return;
        this.take((q.terms as unknown as SupplierQuoteTerms).point, { quote: q.id });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as UtilityPayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        if ((e.kind === 'closed' || e.kind === 'unpaid') && typeof t.utility !== 'string') {
          const pt = (q.terms as unknown as SupplierQuoteTerms).point, all = this.busy();
          if (all[pt]?.quote === q.id) { delete all[pt]; writeJson(this.busyFile(), all); }
        }
        if (!(e.kind === 'line' && e.line?.payout === 0 && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner))) return;
        if (typeof t.utility === 'string') {
          // period payment: the bill is from our quote; the accepted reading is the start of the next period
          const pq = q.terms as unknown as PeriodQuoteTerms, c = this.contract(t.utility);
          if (!c || e.line!.opening!.cap !== pq.bill.total || c.paid.includes(pq.period)) { this.opts.log?.(`payment ${e.escrow} does not match the bill`); return; }
          this.save(t.utility, { ...c, paid: [...c.paid, pq.period], base: nextBase(pq.reading, c.meter, c.until) });
          this.opts.log?.(`agreement ${t.utility}: period ${pq.period + 1} paid — ${pq.bill.total} (${pq.bill.by === 'meter' ? `${pq.bill.units} by the meter` : 'by the norm'})`);
          return;
        }
        const qt = q.terms as unknown as SupplierQuoteTerms;
        if (e.line!.opening!.cap !== qt.deposit.amount) { this.opts.log?.(`the deposit for ${e.escrow} is wrong — not connecting`); return; }
        if (!this.contract(e.escrow)) this.save(e.escrow, { point: qt.point, subscriber: offer.roles.subscriber!, from: qt.from, meter: qt.meter, until: qt.until, base: qt.base, paid: [] });
        if (!this.node.hasLine(e.escrow, PAYOUT.arbiter, 'supplier')) {
          const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
          const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
          const r = await this.node.deposit(e.escrow as HashId, 'supplier', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          if (!r.ok) { this.opts.log?.(`arbiter guarantee not deposited: ${(r as { error?: string }).error}`); return; }
        }
        if (!this.node.hasFact(e.escrow, 'connected', 'supplier')) {
          const r = await this.node.fact(e.escrow as HashId, 'connected', { point: qt.point });
          this.opts.log?.(r.ok ? `point ${qt.point} connected` : `not connected: ${r.error}`);
        }
      },
    };
  }

  /** utility.close: the subscriber terminates the agreement and brings the final reading; the debt — by the fact `final` (hidden, to both sides). */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT.close]: async env => {
        const b = (env.body ?? {}) as { agreement?: unknown; reading?: unknown };
        const id = String(b.agreement ?? '') as HashId, c = this.contract(id);
        if (!c || c.subscriber !== env.from) throw new AccordError('forbidden', 'this is not your agreement');
        if (c.closed) return replyTo(this.node.keys, env, { type: MT.close, body: c.closed as unknown as Json });
        if (!readingOk(b.reading) || b.reading.meter !== c.meter || (c.base && b.reading.seq <= c.base.seq)) throw new AccordError('bad_request', 'a new reading of this meter is required');
        const unpaid = Math.max(0, started(c.from, this.opts.timing, b.reading.at) - c.paid.length);
        const debt = finalDebt(this.tariff(), c.base, b.reading, c.meter, c.until, unpaid);
        const r = await this.node.fact(id, 'final', { unpaid }, 'supplier', { debt: { value: debt, to: [c.subscriber, this.did] } });
        if (!r.ok) throw new AccordError('conflict', r.error ?? 'the network did not accept the act');
        const closed = { debt, reading: b.reading, unpaid, tariff: this.tariffP() };
        this.save(id, { ...c, closed });
        this.opts.log?.(`agreement ${id}: ended, debt ${debt} for ${unpaid} period(s)`);
        return replyTo(this.node.keys, env, { type: MT.close, body: closed as unknown as Json });
      },
    };
  }
}
