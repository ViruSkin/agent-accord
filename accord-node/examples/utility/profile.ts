// Профиль utility/v0 (accord-protocol/spec/domains/utility, ADR 0103): коммунальные услуги — электричество, вода, газ,
// тепло. Число расхода не меряет ни поставщик, ни абонент: показание подписывает сам счётчик своим ключом, а поверку
// счётчика подтверждает документ лаборатории со сроком. Цену назначает регулятор документом тарифа на поставщика.
// Договор — залог абонента и арбитр; каждый период — отдельный платёж по договору (spec 05 §Регулярные платежи): агент
// абонента в конце периода берёт показание у счётчика и платит сам. Поверка истекла — период по нормативу из тарифа.
// Одинаков у обеих сторон: копии в accord-node/examples/utility и accord-agent/examples/utility.
import { arbiterQuoteFee, commonArbiters, pickArbiter, verifyQuote, verifyDocumentPresentation, canonicalBytes, toB64u, fromB64u, signBytes, verifyBytes, concat, utf8,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type KeyPair, type TrustView } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'utility/v0';
/** Тариф: документ регулятора на поставщика (держатель — поставщик). */
export const TARIFF_TYPE = 'utility.tariff';
/** Поверка: документ лаборатории на счётчик (держатель — абонент, в полях — ключ счётчика и срок поверки). */
export const METER_TYPE = 'utility.meter';
/** Утверждения в паспортах: регулятор тарифов и лаборатория поверки. */
export const REGULATOR_CLAIM = 'tariff_regulator';
export const LAB_CLAIM = 'metrology_lab';
/** Выплаты договора: из залога абонента — долг по акту окончания; плата арбитру. */
export const PAYOUT = { deposit: 0, arbiter: 1 } as const;
export const MT = { close: 'utility.close' } as const;
export interface Money { amount: number; currency: string }
export type Resource = 'power' | 'water' | 'gas' | 'heat';

/** Тариф регулятора: цена единицы, плата за период, норматив — сколько единиц за период, когда счётчику верить нельзя. */
export interface Tariff { resource: Resource; zone: string; unit: string; per_unit: number; fixed: number; norm: number; currency: string }
/** Счётчик из документа о поверке: ключ, ресурс, точка учёта, срок поверки. */
export interface MeterInfo { meter: Did; resource: Resource; point: string; serial: string; until: string }
/** Сроки: подключить за connect_ms, период period_ms, возражение на акт окончания — claim_ms. */
export interface UtilityTiming { connect_ms: number; period_ms: number; claim_ms: number }

// ---------- документы ----------

/** Тариф поставщика: подписан регулятором (организация с tariff_regulator), на этот ресурс и зону, действует. */
export function checkTariff(p: unknown, supplier: Did, view: TrustView, o: { resource?: Resource; zone?: string; now?: Date } = {}): { ok: true; tariff: Tariff; issued_at: string } | { ok: false; errors: string[] } {
  const v = verifyDocumentPresentation(p, supplier, view, o.now ? { now: o.now } : {});
  if (!v.ok) return v;
  if (v.document.type !== TARIFF_TYPE) return { ok: false, errors: ['это не тариф'] };
  if (!v.signers.some(s => s.kind === 'organization' && s.claims[REGULATOR_CLAIM] === true)) return { ok: false, errors: ['тариф назначил не регулятор'] };
  const f = v.fields as unknown as Tariff;
  if (o.resource && f.resource !== o.resource) return { ok: false, errors: ['тариф — на другой ресурс'] };
  if (o.zone && f.zone !== o.zone) return { ok: false, errors: ['тариф — для другой зоны'] };
  if (![f.per_unit, f.fixed, f.norm].every(x => Number.isSafeInteger(x) && x >= 0) || typeof f.currency !== 'string') return { ok: false, errors: ['тариф: поля'] };
  return { ok: true, tariff: { resource: f.resource, zone: f.zone, unit: f.unit, per_unit: f.per_unit, fixed: f.fixed, norm: f.norm, currency: f.currency }, issued_at: v.document.issued_at };
}
export const TARIFF_FIELDS = ['resource', 'zone', 'unit', 'per_unit', 'fixed', 'norm', 'currency'];
/** Счётчик абонента: поверка подписана лабораторией (организация с metrology_lab), срок поверки — срок документа. */
export function checkMeter(p: unknown, holder: Did, view: TrustView, o: { resource?: Resource; now?: Date } = {}): { ok: true; meter: MeterInfo } | { ok: false; errors: string[] } {
  const v = verifyDocumentPresentation(p, holder, view, o.now ? { now: o.now } : {});
  if (!v.ok) return v;
  if (v.document.type !== METER_TYPE) return { ok: false, errors: ['это не документ о поверке'] };
  if (!v.signers.some(s => s.kind === 'organization' && s.claims[LAB_CLAIM] === true)) return { ok: false, errors: ['поверку подписала не лаборатория'] };
  const f = v.fields as unknown as MeterInfo;
  if (o.resource && f.resource !== o.resource) return { ok: false, errors: ['счётчик — другого ресурса'] };
  if (typeof f.meter !== 'string' || typeof f.point !== 'string') return { ok: false, errors: ['поверка: поля'] };
  return { ok: true, meter: { meter: f.meter, resource: f.resource, point: f.point, serial: String(f.serial), until: v.document.expires_at } };
}
export const METER_FIELDS = ['meter', 'resource', 'point', 'serial'];

// ---------- показания ----------

const DOMAIN = 'accord/utility-reading/v0\n';
/** Показание счётчика: нарастающий итог value в единицах тарифа, номер seq, время. Подписывает сам счётчик. */
export interface Reading { meter: Did; seq: number; value: number; at: string; sig: string }
const readingBytes = (r: Omit<Reading, 'sig'>) => concat(utf8(DOMAIN), canonicalBytes({ meter: r.meter, seq: r.seq, value: r.value, at: r.at }));
export const signReading = (keys: KeyPair, r: Omit<Reading, 'sig' | 'meter'>): Reading => ({ meter: keys.did, ...r, sig: toB64u(signBytes(keys, readingBytes({ meter: keys.did, ...r }))) });
export function readingOk(r: unknown): r is Reading {
  const x = r as Reading;
  try { return !!x && typeof x.sig === 'string' && Number.isSafeInteger(x.seq) && Number.isSafeInteger(x.value) && x.value >= 0 && !Number.isNaN(Date.parse(x.at)) && verifyBytes(x.meter, fromB64u(x.sig), readingBytes(x)); } catch { return false; }
}
/** Счётчик — устройство со своим ключом: считает расход и подписывает показание по запросу. */
export class Meter {
  private seq = 0;
  constructor(readonly keys: KeyPair, private value = 0) {}
  get did() { return this.keys.did; }
  add(units: number) { this.value += units; }
  read(): Reading { return signReading(this.keys, { seq: this.seq++, value: this.value, at: new Date().toISOString() }); }
}

// ---------- счёт ----------

/** Показанию верят: подписано счётчиком договора и снято в срок поверки. */
export const verified = (r: Reading, meter: Did, until: string) => r.meter === meter && Date.parse(r.at) <= Date.parse(until);
/** Счёт периода: плата + единицы по счётчику (от прошлого принятого показания) или по нормативу. */
export interface Bill { fixed: number; units: number; by: 'meter' | 'norm'; per_unit: number; total: number }
export function billOf(t: Tariff, base: Reading | null, r: Reading, meter: Did, until: string): Bill {
  const ok = verified(r, meter, until) && !!base && base.meter === r.meter && r.seq > base.seq && r.value >= base.value;
  const units = ok ? r.value - base!.value : t.norm;
  return { fixed: t.fixed, units, by: ok ? 'meter' : 'norm', per_unit: t.per_unit, total: t.fixed + units * t.per_unit };
}
/** С какого показания считать дальше: принятое — с него; снятое без поверки — ни с какого (до новой поверки — норматив). */
export const nextBase = (r: Reading, meter: Did, until: string): Reading | null => verified(r, meter, until) ? r : null;
/** Новая поверка после перерыва: прежнему показанию больше не верят — отсчёт заново с первого показания после неё. */
export const renewBase = (base: Reading | null, oldUntil: string, at: string): Reading | null => Date.parse(oldUntil) < Date.parse(at) ? null : base;
/** Начатых периодов к моменту at. */
export const started = (from: string, t: UtilityTiming, at: string) => Math.max(1, Math.ceil((Date.parse(at) - Date.parse(from)) / t.period_ms));
/** Конец периода k (с нуля). */
export const periodEnd = (from: string, t: UtilityTiming, k: number) => Date.parse(from) + (k + 1) * t.period_ms;
/**
 * Долг при окончании: плата за начатые неоплаченные периоды и расход с прошлого принятого показания по последнему
 * (без поверки — норматив за каждый такой период).
 */
export function finalDebt(t: Tariff, base: Reading | null, r: Reading, meter: Did, until: string, unpaid: number): number {
  const ok = verified(r, meter, until) && !!base && r.seq > base.seq && r.value >= base.value;
  return t.fixed * unpaid + (ok ? r.value - base!.value : t.norm * unpaid) * t.per_unit;
}
/** Залог абонента: два периода по нормативу. */
export const depositOf = (t: Tariff) => 2 * (t.fixed + t.norm * t.per_unit);

// ---------- план оплаты ----------

/** План договора: залог — поставщику только долг из акта окончания (абонент подтвердил или промолчал) или по решению арбитра. */
export function utilityPlan(t: UtilityTiming): PlanPublic {
  const connected = { fact: 'connected', by: 'supplier' };
  const disputed = { any: [{ fact: 'disputed', by: 'subscriber' }, { fact: 'disputed', by: 'supplier' }] };
  const calm = { all: [{ fact: 'final', by: 'supplier' }, { fact: 'final_ok', by: 'subscriber' }, { not: disputed }] };
  const silent = { all: [{ fact: 'final', by: 'supplier' }, { after: { fact: 'final', by: 'supplier', ms: t.claim_ms } }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'subscriber',
    payouts: [
      { to: 'supplier', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'debt' }, { fact: 'final', by: 'supplier', field: 'debt' }], release: { any: [calm, silent, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, silent] } },
    ],
    refund_all: { all: [{ not: connected }, { not: disputed }, { any: [{ deadline: { ms: t.connect_ms } }, { fact: 'cancel', by: 'subscriber' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** План платежа за период: деньги поставщику сразу. Ссылка на договор — terms.utility, terms.period. */
export function periodPlan(): PlanPublic {
  return { payer: 'subscriber', payouts: [{ to: 'supplier', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'supplier' } } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- котировки ----------

export interface SupplierQuoteTerms {
  resource: Resource; zone: string; point: string; from: string; timing: UtilityTiming;
  tariff: Json; meter: Did; until: string; base: Reading; deposit: Money;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
}
/** Платёж за период k: показание конца периода, тариф (документ регулятора, действующий сейчас), счёт. */
export interface PeriodQuoteTerms { utility: string; period: number; reading: Reading; tariff: Json; bill: Bill; deal_key: Did; pay_to: ShieldedAddress }
export interface UtilityPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- арбитр (обязателен) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as SupplierQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`котировка арбитра: ${v.errors.join('; ')}`);
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('нужны котировки всех общих арбитров');
  if (!pick) throw new Error('без арбитра не подключаем, а подходящего общего нет');
  if (offer.roles.arbiter !== pick) throw new Error('арбитр должен быть выбран жребием среди общих');
  if (!mine.includes(pick)) throw new Error('арбитр не из нашего списка');
  return fees.get(pick)!;
}
