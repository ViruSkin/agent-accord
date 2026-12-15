// Пример узла хозяина жилья (ADR 0037, профиль lease/v0): квартира или дом на месяцы. Котировка договора с документом
// о собственности, проверка паспорта жильца, согласие только по плану профиля с арбитром по жребию, гарантия платы
// арбитру, акты заселения и выезда со встречей жильца, приём платежей за месяцы — каждый отдельной сделкой по договору.
// Хозяин ничего не списывает сам: платит агент жильца, а долг при выезде — из залога по акту, подписанному жильцом.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AoxError, verifyCredentialBundle, replyTo, presentDocument, type Did, type Json, type HashId, type TrustFeed, type ArbiterFeeCap,
  type Quote, type MessageHandler, type ProximityLink, type HeldDocument } from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { noticeAt, type EarlyExit, PROFILE, PAYOUT, MAX_MONTHS, DEFAULT_FEE_CAP, leasePlan, monthPlan, samePlan, checkLeaseArbiter, actHash, moveoutDebt,
  type Act, type BundleT, type Money, type Geo, type LandlordQuoteTerms, type MonthQuoteTerms, type PricePart, type LeasePayment, type LeaseTiming } from './profile.ts';

/** Жильё: id из документа о собственности, сам документ, цена месяца и залог. */
export interface Unit { id: string; title: HeldDocument; kind: 'apartment' | 'house' | 'room'; rooms: number; area_m2: number; rent: Money; deposit: Money; location: Geo; furnished: boolean }
export interface LandlordOptions {
  chains: Did[];
  /** Доверенные аккредиторы — паспорта жильцов и арбитры (живой список). */
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  timing: LeaseTiming;
  /** Правила досрочного выезда (в котировке). Нет — жилец платит только начатые месяцы. */
  early_exit?: EarlyExit;
  log?: (s: string) => void;
}

/** Что хозяин хранит о договоре: жильё, срок, цена, оплаченные месяцы, акты. */
interface DealFile { unit: string; tenant: Did; from: string; months: number; rent: number; paid: number[]; checkin?: Act; moveout?: Act; pending?: Act }

export class Landlord {
  readonly units = new Map<string, Unit>();
  constructor(readonly node: Node, readonly opts: LandlordOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'lease'); }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeFileSync(join(this.dDir, `${id.replace(':', '-')}.json`), JSON.stringify(d, null, 2) + '\n'); }
  private busyFile() { return join(this.dDir, 'busy.json'); }
  private busy(): { unit: string; quote: string }[] { return existsSync(this.busyFile()) ? JSON.parse(readFileSync(this.busyFile(), 'utf8')) : []; }
  private free(unit: string) { return !this.busy().some(b => b.unit === unit); }
  private release(quote: string) { writeFileSync(this.busyFile(), JSON.stringify(this.busy().filter(b => b.quote !== quote), null, 2) + '\n'); }
  addUnit(u: Unit) { this.units.set(u.id, u); }
  /** Какие месяцы договора оплачены (0 — при заключении). */
  paid(id: HashId): number[] { return this.dealFile(id)?.paid ?? []; }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { unit?: unknown; months?: unknown; lease?: unknown; month?: unknown; renew_of?: unknown };
        if (typeof b.lease === 'string') {
          // платёж за месяц по договору: только жилец этого договора, только за месяц срока, ещё не оплаченный
          const d = this.dealFile(b.lease), k = Number(b.month);
          if (!d || d.tenant !== req.from) throw new AoxError('forbidden', 'это не ваш договор');
          if (d.moveout) throw new AoxError('conflict', 'договор закончен: жилец выехал');
          if (!Number.isSafeInteger(k) || k < 1 || k >= d.months || d.paid.includes(k)) throw new AoxError('conflict', `за месяц ${k} платить не нужно`);
          const terms: MonthQuoteTerms = { lease: b.lease, month: k, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
          return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
        }
        // продление: только жилец действующего договора; начало — конец прежнего срока, цена — нынешняя
        const old = typeof b.renew_of === 'string' ? this.dealFile(b.renew_of) : null;
        if (b.renew_of !== undefined && (!old || old.tenant !== req.from || old.moveout)) throw new AoxError('forbidden', 'продлить можно только свой действующий договор');
        const u = old ? this.units.get(old.unit) : typeof b.unit === 'string' ? this.units.get(b.unit) : undefined;
        if (!u) throw new AoxError('not_found', 'такого жилья нет');
        const months = Number(b.months);
        if (!Number.isSafeInteger(months) || months < 1 || months > MAX_MONTHS) throw new AoxError('bad_request', `{ unit, months 1..${MAX_MONTHS} }`);
        if (!old && !this.free(u.id)) throw new AoxError('conflict', 'жильё уже сдано');
        const from = old ? new Date(Date.parse(old.from) + old.months * this.opts.timing.period_ms) : new Date();
        // заселение по новому договору — в день начала: акт выезда по прежнему и акт заселения по новому — одна встреча
        const timing = old ? { ...this.opts.timing, checkin_ms: Math.max(0, from.getTime() - Date.now()) + this.opts.timing.checkin_ms } : this.opts.timing;
        const price: PricePart = { rent: u.rent, deposit: u.deposit };
        const terms: LandlordQuoteTerms = { unit: u.id, from: from.toISOString(), months, price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          timing, ...(this.opts.early_exit ? { early_exit: this.opts.early_exit } : {}), ...(old ? { renew_of: b.renew_of as string } : {}), title: presentDocument(u.title, ['property', 'kind', 'description']),
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('landlord') || ctx.roles.length !== 1) throw new AoxError('forbidden', 'мы в аренде жилья только хозяин');
        const q = ctx.myQuotes[0];
        if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        const t = offer.terms as Record<string, Json>;
        const p = t.payment as unknown as LeasePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AoxError('forbidden', 'оплата — через доверенную сеть AOX');
        if ((q.terms as Record<string, Json>).lease !== undefined) {
          const mq = q.terms as unknown as MonthQuoteTerms;
          if (Object.keys(offer.roles).sort().join(',') !== 'landlord,tenant') throw new AoxError('forbidden', 'в платеже за месяц роли tenant и landlord');
          if (t.lease !== mq.lease || t.month !== mq.month) throw new AoxError('forbidden', 'платёж — не по нашей котировке');
          const d = this.dealFile(mq.lease);
          if (!d || d.tenant !== offer.roles.tenant || d.moveout || d.paid.includes(mq.month)) throw new AoxError('conflict', 'этот месяц оплачивать не нужно');
          if (!samePlan(p.plan, monthPlan())) throw new AoxError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
          if (p.keys?.landlord !== mq.deal_key || JSON.stringify(p.pay_to?.landlord) !== JSON.stringify(mq.pay_to)) throw new AoxError('forbidden', 'ключи и адреса — из котировки');
          return;
        }
        const qt = q.terms as unknown as LandlordQuoteTerms;
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,landlord,tenant') throw new AoxError('forbidden', 'в договоре роли tenant, landlord и arbiter');
        try { checkLeaseArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AoxError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, leasePlan(qt.months, qt.timing))) throw new AoxError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.landlord !== qt.deal_key || JSON.stringify(p.pay_to?.landlord) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AoxError('forbidden', 'ключи и адреса — из котировок');
        // жилец — человек с паспортом; паспорт запечатан для нас и никуда не уходит
        const cred = await unseal(t.tenant_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        if (!this.opts.trust) throw new AoxError('forbidden', 'нечем проверить паспорт жильца');
        const v = verifyCredentialBundle(cred, offer.roles.tenant!, this.opts.trust.view);
        if (!v.ok) throw new AoxError('forbidden', `паспорт жильца: ${v.errors.join('; ')}`);
        if (v.claims.human !== true || typeof v.claims.anchor !== 'string') throw new AoxError('forbidden', 'жилец — человек с якорем');
        if (qt.renew_of) { const old = this.dealFile(qt.renew_of); if (!old || old.tenant !== offer.roles.tenant || old.moveout) throw new AoxError('forbidden', 'продление — только жильцу действующего договора'); }
        else if (!this.free(qt.unit)) throw new AoxError('conflict', 'жильё уже сдано');
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did)!;
        if ((q.terms as Record<string, Json>).lease !== undefined) return;
        writeFileSync(this.busyFile(), JSON.stringify([...this.busy(), { unit: (q.terms as unknown as LandlordQuoteTerms).unit, quote: q.id }], null, 2) + '\n');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as LeasePayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const mine = e.kind === 'line' && e.line?.payout === PAYOUT.rent && e.line.opening?.recipient.owner === this.node.payTo().owner;
        if (typeof t.lease === 'string') {
          // платёж за месяц: отметить в договоре
          if (!mine) return;
          const lf = this.dealFile(t.lease);
          if (!lf || e.line!.opening!.cap !== lf.rent) { this.opts.log?.(`платёж ${e.escrow} не на цену месяца`); return; }
          this.saveDeal(t.lease, { ...lf, paid: [...new Set([...lf.paid, Number(t.month)])].sort((x, y) => x - y) });
          this.opts.log?.(`договор ${t.lease}: оплачен месяц ${Number(t.month) + 1}`);
          return;
        }
        if (e.kind === 'closed' || (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'moved_out')) this.release(q.id);
        if (!mine) return;
        const qt = q.terms as unknown as LandlordQuoteTerms;
        const price = await unseal(qt.price as never, this.node.keys) as unknown as PricePart;
        if (e.line!.opening!.cap !== price.rent.amount) { this.opts.log?.(`плата по ${e.escrow} не та — не заселяем`); return; }
        this.saveDeal(e.escrow, { unit: qt.unit, tenant: offer.roles.tenant!, from: qt.from, months: qt.months, rent: price.rent.amount, paid: [0] });
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const r = await this.node.deposit(e.escrow as HashId, 'landlord', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `договор на ${qt.unit} оплачен, гарантия арбитру внесена` : `гарантия не внесена: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** Правила досрочного выезда из нашей котировки и предупреждение жильца (из сети). */
  private earlyOf(id: HashId): { early?: EarlyExit; notice_at?: string | null } {
    const q = this.node.deals().deal(id)?.agreement.offer.quotes.find(x => x.issuer === this.did);
    const early = (q?.terms as unknown as LandlordQuoteTerms | undefined)?.early_exit;
    return early ? { early, notice_at: noticeAt((this.node.party?.deal(id)?.facts ?? []) as never) } : {};
  }
  /** Акт заселения: фото, счётчики, ключи. Жилец смотрит его и подтверждает встречу под этот акт. */
  checkinAct(id: HashId, o: { photos: string[]; meters: Record<string, number>; keys: number }): Act {
    const d = this.dealFile(id);
    if (!d) throw new Error('договор не оплачен');
    const act: Act = { kind: 'checkin', unit: d.unit, photos: o.photos, meters: o.meters, keys: o.keys, at: new Date().toISOString() };
    this.saveDeal(id, { ...d, pending: act });
    return act;
  }
  /** Заселить: встреча с жильцом по ближнему каналу под акт (ADR 0026); с этого момента первый месяц — хозяину. */
  async checkIn(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'tenant', role: 'landlord', about: actHash(act) });
    const r = await this.node.fact(id, 'checked_in', { about: actHash(act), cosign: cosign as unknown as Json });
    if (r.ok) { const { pending: _p, ...rest } = this.dealFile(id)!; this.saveDeal(id, { ...rest, checkin: act }); }
    return r;
  }
  /** Акт выезда: фото, счётчики, ключи; долг — по начатым месяцам минус оплаченные; ущерб — если есть, с описанием. */
  moveoutAct(id: HashId, o: { photos: string[]; meters: Record<string, number>; keys: number; damage?: number; damage_note?: string }): Act {
    const d = this.dealFile(id);
    if (!d?.checkin) throw new Error('жилец не заселялся');
    const at = new Date().toISOString();
    const act: Act = { kind: 'moveout', unit: d.unit, photos: o.photos, meters: o.meters, keys: o.keys, at,
      ...moveoutDebt({ from: d.from, at, months: d.months, period_ms: this.opts.timing.period_ms, paid: d.paid.length, rent: d.rent,
        ...this.earlyOf(id) }),
      damage: o.damage ?? 0, ...(o.damage_note ? { damage_note: o.damage_note } : {}) };
    this.saveDeal(id, { ...d, pending: act });
    return act;
  }
  /** Принять жильё: встреча под акт выезда; из залога — долг и ущерб (скрыто, открытия — обеим сторонам). */
  async checkOut(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'tenant', role: 'landlord', about: actHash(act) });
    const offer = this.node.deals().deal(id)!.agreement.offer;
    const both = [offer.roles.tenant!, this.did];
    const r = await this.node.fact(id, 'moved_out', { about: actHash(act), cosign: cosign as unknown as Json }, 'landlord',
      { deduction: { value: (act.debt ?? 0) + (act.damage ?? 0), to: both } });
    if (r.ok) { const { pending: _p, ...rest } = this.dealFile(id)!; this.saveDeal(id, { ...rest, moveout: act }); }
    return r;
  }
  /** Спор — к арбитру (жилец не подписал акт выезда, перестал платить и не съезжает). */
  dispute(id: HashId, reason: string) { return this.node.fact(id, 'disputed', { reason }); }

  /** Сообщение lease.act: жилец этого договора забирает акт, который ему предстоит подписать. */
  handlers(): Record<string, MessageHandler> {
    return {
      'lease.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.tenant !== env.from) throw new AoxError('forbidden', 'это не ваш договор');
        const f = this.dealFile(id);
        return replyTo(this.node.keys, env, { type: 'lease.act', body: { pending: (f?.pending ?? null) as unknown as Json, checkin: (f?.checkin ?? null) as unknown as Json } });
      },
    };
  }
}

/** Опубликовать карточку хозяина и жильё в каталоге индексатора (схема lease). */
export async function publishUnits(l: Landlord, indexer: Did, card: { name: string; kind: 'company' | 'private'; description?: string }) {
  await l.node.publish(indexer, 'lease', 'lease.landlord', card as unknown as Json);
  for (const u of l.units.values()) await l.node.publish(indexer, 'lease', 'lease.unit', {
    unit: u.id, kind: u.kind, rooms: u.rooms, area_m2: u.area_m2, rent: u.rent, deposit: u.deposit, location: u.location, furnished: u.furnished,
  } as unknown as Json);
}
