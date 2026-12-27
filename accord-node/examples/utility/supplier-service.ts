// Пример узла поставщика коммунальных услуг (ADR 0103, профиль utility/v0): договор на точку учёта с залогом абонента
// и арбитром по жребию, счётчик абонента — по документу о поверке, цена — только по тарифу регулятора. Каждый период
// агент абонента приносит показание, подписанное счётчиком; поставщик сам считает счёт по тарифу и принимает платёж.
// Ничего не списывает сам. Окончание — акт с долгом по последнему показанию; долг — из залога.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, replyTo, presentDocument, type Did, type Json, type HashId, type ArbiterFeeCap, type Quote, type MessageHandler, type HeldDocument, type TrustView } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, TARIFF_FIELDS, utilityPlan, periodPlan, samePlan, checkArbiter, checkTariff, checkMeter, readingOk, billOf, nextBase, renewBase,
  finalDebt, depositOf, started, periodEnd, type Resource, type Reading, type Tariff, type Money, type UtilityTiming, type SupplierQuoteTerms, type PeriodQuoteTerms, type UtilityPayment } from './profile.ts';

export interface SupplierOptions {
  chains: Did[];
  /** Картина доверия: паспорта лабораторий поверки и регулятора. */
  view: () => TrustView;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  resource: Resource; zone: string;
  /** Тариф — документ регулятора на нас; новый тариф — setTariff. */
  tariff: HeldDocument;
  timing: UtilityTiming;
  log?: (s: string) => void;
}
/** Что поставщик хранит о договоре: точка, абонент, счётчик и срок поверки, последнее принятое показание, оплаченные периоды. */
interface Contract { point: string; subscriber: Did; from: string; meter: Did; until: string; base: Reading | null; paid: number[]; closed?: { debt: number; reading: Reading; unpaid: number; tariff: Json } }

export class UtilitySupplier {
  private tariffDoc: HeldDocument;
  constructor(readonly node: Node, readonly opts: SupplierOptions) { this.tariffDoc = opts.tariff; mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'utility'); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  contract(id: string): Contract | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Contract : null; }
  private save(id: string, c: Contract) { writeFileSync(this.file(id), JSON.stringify(c, null, 2) + '\n'); }
  private busyFile() { return join(this.dir, 'points.json'); }
  private busy(): Record<string, string> { return existsSync(this.busyFile()) ? JSON.parse(readFileSync(this.busyFile(), 'utf8')) : {}; }
  /** Регулятор назначил новый тариф: со следующего счёта — по нему. */
  setTariff(doc: HeldDocument) { this.tariffDoc = doc; }
  private tariff(): Tariff {
    const v = checkTariff(this.tariffP(), this.did, this.opts.view(), { resource: this.opts.resource, zone: this.opts.zone });
    if (!v.ok) throw new AccordError('conflict', `тариф: ${v.errors.join('; ')}`);
    return v.tariff;
  }
  private tariffP() { return presentDocument(this.tariffDoc, TARIFF_FIELDS) as unknown as Json; }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { point?: unknown; meter?: unknown; reading?: unknown; utility?: unknown; period?: unknown };
        if (!readingOk(b.reading)) throw new AccordError('bad_request', 'нужно показание, подписанное счётчиком');
        const r = b.reading;
        if (typeof b.utility === 'string') {
          // платёж за период: только абонент договора, по порядку, показание — с конца периода
          const c = this.contract(b.utility), k = Number(b.period);
          if (!c || c.subscriber !== req.from) throw new AccordError('forbidden', 'это не ваш договор');
          if (c.closed) throw new AccordError('conflict', 'договор закончен');
          if (k !== c.paid.length) throw new AccordError('conflict', `платить нужно период ${c.paid.length}`);
          if (Date.parse(r.at) < periodEnd(c.from, this.opts.timing, k)) throw new AccordError('conflict', 'показание — до конца периода');
          let { until, base } = c;
          if (b.meter !== undefined) {
            // новая поверка того же счётчика
            const m = checkMeter(b.meter, req.from, this.opts.view(), { resource: this.opts.resource });
            if (!m.ok || m.meter.meter !== c.meter) throw new AccordError('forbidden', `поверка: ${m.ok ? 'другой счётчик' : m.errors.join('; ')}`);
            base = renewBase(base, until, r.at); until = m.meter.until;
          }
          const terms: PeriodQuoteTerms = { utility: b.utility, period: k, reading: r, tariff: this.tariffP(), bill: billOf(this.tariff(), base, r, c.meter, until),
            deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
          this.save(b.utility, { ...c, until, base });
          return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
        }
        // договор на точку учёта: счётчик с поверкой лаборатории, показание этого счётчика, снятое только что
        if (typeof b.point !== 'string') throw new AccordError('bad_request', '{ point, meter, reading }');
        if (this.busy()[b.point]) throw new AccordError('conflict', 'у точки уже есть договор');
        const m = checkMeter(b.meter, req.from, this.opts.view(), { resource: this.opts.resource });
        if (!m.ok) throw new AccordError('forbidden', `счётчик: ${m.errors.join('; ')}`);
        if (m.meter.point !== b.point || r.meter !== m.meter.meter) throw new AccordError('forbidden', 'счётчик — не этой точки или показание — не с него');
        if (Math.abs(Date.now() - Date.parse(r.at)) > 10 * 60_000) throw new AccordError('bad_request', 'показание старое');
        const t = this.tariff();
        const terms: SupplierQuoteTerms = { resource: this.opts.resource, zone: this.opts.zone, point: b.point, from: new Date().toISOString(), timing: this.opts.timing,
          tariff: this.tariffP(), meter: m.meter.meter, until: m.meter.until, base: r, deposit: { amount: depositOf(t), currency: t.currency },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('supplier') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы здесь только поставщик');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as UtilityPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        if ((q.terms as Record<string, Json>).utility !== undefined) {
          const pq = q.terms as unknown as PeriodQuoteTerms;
          if (Object.keys(offer.roles).sort().join(',') !== 'subscriber,supplier') throw new AccordError('forbidden', 'в платеже за период роли subscriber и supplier');
          if (t.utility !== pq.utility || t.period !== pq.period) throw new AccordError('forbidden', 'платёж — не по нашей котировке');
          if (!samePlan(p.plan, periodPlan())) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
          if (p.keys?.supplier !== pq.deal_key || JSON.stringify(p.pay_to?.supplier) !== JSON.stringify(pq.pay_to)) throw new AccordError('forbidden', 'ключи и адреса — из котировки');
          return;
        }
        const qt = q.terms as unknown as SupplierQuoteTerms;
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,subscriber,supplier') throw new AccordError('forbidden', 'в договоре роли subscriber, supplier и arbiter');
        try { checkArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, utilityPlan(qt.timing))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.supplier !== qt.deal_key || JSON.stringify(p.pay_to?.supplier) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
        if (this.busy()[qt.point]) throw new AccordError('conflict', 'у точки уже есть договор');
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!;
        if ((q.terms as Record<string, Json>).utility !== undefined) return;
        writeFileSync(this.busyFile(), JSON.stringify({ ...this.busy(), [(q.terms as unknown as SupplierQuoteTerms).point]: q.id }, null, 2) + '\n');
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as UtilityPayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        if (e.kind === 'closed' && typeof t.utility !== 'string') {
          const pt = (q.terms as unknown as SupplierQuoteTerms).point, all = this.busy();
          if (all[pt] === q.id) { delete all[pt]; writeFileSync(this.busyFile(), JSON.stringify(all, null, 2) + '\n'); }
        }
        if (!(e.kind === 'line' && e.line?.payout === 0 && e.line.opening?.recipient.owner === this.node.payTo().owner)) return;
        if (typeof t.utility === 'string') {
          // платёж за период: счёт — из нашей котировки; принятое показание — начало следующего
          const pq = q.terms as unknown as PeriodQuoteTerms, c = this.contract(t.utility);
          if (!c || e.line!.opening!.cap !== pq.bill.total || c.paid.includes(pq.period)) { this.opts.log?.(`платёж ${e.escrow} не по счёту`); return; }
          this.save(t.utility, { ...c, paid: [...c.paid, pq.period], base: nextBase(pq.reading, c.meter, c.until) });
          this.opts.log?.(`договор ${t.utility}: оплачен период ${pq.period + 1} — ${pq.bill.total} (${pq.bill.by === 'meter' ? `${pq.bill.units} по счётчику` : 'по нормативу'})`);
          return;
        }
        const qt = q.terms as unknown as SupplierQuoteTerms;
        if (e.line!.opening!.cap !== qt.deposit.amount) { this.opts.log?.(`залог по ${e.escrow} не тот — не подключаем`); return; }
        if (!this.contract(e.escrow)) this.save(e.escrow, { point: qt.point, subscriber: offer.roles.subscriber!, from: qt.from, meter: qt.meter, until: qt.until, base: qt.base, paid: [] });
        if (!this.node.hasLine(e.escrow, PAYOUT.arbiter, 'supplier')) {
          const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
          const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
          const r = await this.node.deposit(e.escrow as HashId, 'supplier', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          if (!r.ok) { this.opts.log?.(`гарантия арбитру не внесена: ${(r as { error?: string }).error}`); return; }
        }
        if (!(this.node.party?.deal(e.escrow)?.facts ?? []).some(f => f.event === 'connected')) {
          const r = await this.node.fact(e.escrow as HashId, 'connected', { point: qt.point });
          this.opts.log?.(r.ok ? `точка ${qt.point} подключена` : `не подключено: ${r.error}`);
        }
      },
    };
  }

  /** utility.close: абонент прекращает договор и приносит последнее показание; долг — фактом `final` (скрыто, обеим сторонам). */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT.close]: async env => {
        const b = (env.body ?? {}) as { agreement?: unknown; reading?: unknown };
        const id = String(b.agreement ?? '') as HashId, c = this.contract(id);
        if (!c || c.subscriber !== env.from) throw new AccordError('forbidden', 'это не ваш договор');
        if (c.closed) return replyTo(this.node.keys, env, { type: MT.close, body: c.closed as unknown as Json });
        if (!readingOk(b.reading) || b.reading.meter !== c.meter || (c.base && b.reading.seq <= c.base.seq)) throw new AccordError('bad_request', 'нужно новое показание этого счётчика');
        const unpaid = Math.max(0, started(c.from, this.opts.timing, b.reading.at) - c.paid.length);
        const debt = finalDebt(this.tariff(), c.base, b.reading, c.meter, c.until, unpaid);
        const r = await this.node.fact(id, 'final', { unpaid }, 'supplier', { debt: { value: debt, to: [c.subscriber, this.did] } });
        if (!r.ok) throw new AccordError('conflict', r.error ?? 'сеть не приняла акт');
        const closed = { debt, reading: b.reading, unpaid, tariff: this.tariffP() };
        this.save(id, { ...c, closed });
        this.opts.log?.(`договор ${id}: окончание, долг ${debt} за ${unpaid} период(а)`);
        return replyTo(this.node.keys, env, { type: MT.close, body: closed as unknown as Json });
      },
    };
  }
}
