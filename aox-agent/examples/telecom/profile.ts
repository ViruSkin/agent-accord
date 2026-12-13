// Профиль telecom/v0 (aox-protocol/spec/domains/telecom, ADR 0075): связь — мобильный оператор (только eSIM) и интернет
// на дом. Тариф продаёт скорость, объём по умолчанию безлимитный. Качество меряет одна сторона, поэтому — двусторонний
// замер скорости (точка замера оператора и устройство абонента подписывают каждое своё) и двусторонний счётчик расхода
// (записи оператора и ответы агента) для пакетов и честного использования. Платежи за период — по spec 05 §Регулярные
// платежи: агент абонента платит сам разовым триггером, в счёте периода — плата, перерасход и компенсация за часы без
// гарантии. Одинаков у обеих сторон: копии в aox-node/examples/telecom и aox-agent/examples/telecom.
import { arbiterQuoteFee, hashId, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, fromB64u, signBytes, verifyBytes, concat, utf8,
  verifyDocumentPresentation, type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type KeyPair, type Credential, type Disclosure, type TrustView } from 'aox-core';
import type { PlanPublic, ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'telecom/v0';
/** Профиль eSIM: документ у абонента, данные активации запечатаны для его устройства. */
export const SIM_TYPE = 'telecom.sim';
/** Номер: документ у абонента от реестра нумерации (ведомство agency: numbering). Оператор им не владеет. */
export const NUMBER_TYPE = 'telecom.number';
/**
 * Номер в соглашении: подписан реестром нумерации, владелец — абонент, номер страны оператора. Задержать номер прежний
 * оператор не может: он им не владеет.
 */
export function checkNumber(pres: unknown, o: { subscriber: Did; view: TrustView; country?: string; now?: Date }): { ok: true; number: string; country: string } | { ok: false; errors: string[] } {
  const v = verifyDocumentPresentation(pres, o.subscriber, o.view, o.now ? { now: o.now } : {});
  if (!v.ok) return v;
  if (v.document.type !== NUMBER_TYPE) return { ok: false, errors: ['это не номер'] };
  if (!v.signers.some(s => s.kind === 'organization' && s.claims.agency === 'numbering')) return { ok: false, errors: ['номер выдан не реестром нумерации'] };
  if (o.country && v.fields.country !== o.country) return { ok: false, errors: ['номер другой страны'] };
  return { ok: true, number: String(v.fields.number), country: String(v.fields.country) };
}
/** Акт подключения интернета на дом: мастер провёл кабель; подтверждение встречи абонента — под хеш акта. */
export interface ConnectAct { kind: 'connect'; area: string; photos: string[]; at: string }
export const actHash = (a: ConnectAct) => hashId(a as unknown as Json);
/** Выплаты договора: плата первого периода, компенсация абоненту из залога оператора, плата арбитру, перерасход из залога абонента (только с пакетами). */
export const PAYOUT = { fee: 0, compensation: 1, arbiter: 2, overage: 3 } as const;
export const MT = {
  watch: 'telecom.watch', usage: 'telecom.usage', ack: 'telecom.usage.ack', acked: 'telecom.usage.acked', threshold: 'telecom.threshold', outage: 'telecom.outage',
  probe: 'telecom.probe', probeResult: 'telecom.probe.result', claim: 'telecom.probe.claim', claimed: 'telecom.probe.claimed', cap: 'telecom.cap', capSet: 'telecom.cap.set',
} as const;
export interface Money { amount: number; currency: string }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };
export type Meter = 'data' | 'voice' | 'sms';
export const METERS: Meter[] = ['data', 'voice', 'sms'];

export interface Guarantee { min_down_mbps: number; min_up_mbps: number; min_signal?: number; free_hours: number; per_hour: Money }
/** Пакеты и цены сверх пакета — в МБ, минутах и штуках; записи расхода — в байтах, секундах и штуках. */
export type Units = { data_mb?: number; voice_min?: number; sms?: number };
const UNIT: Record<Meter, [keyof Units, number]> = { data: ['data_mb', 1e6], voice: ['voice_min', 60], sms: ['sms', 1] };
/** Пакет счётчика в единицах записей (байты, секунды, штуки). */
export const allowanceOf = (p: TelecomPlan, m: Meter): number | undefined => { const a = p.allowances?.[UNIT[m][0]]; return a === undefined ? undefined : a * UNIT[m][1]; };
/** Тариф из каталога. allowances — пакеты; нет — объём безлимитный. */
export interface TelecomPlan {
  code: string; kind: 'mobile' | 'home'; zone: string; period_ms: number; fee: Money;
  speed: { down_mbps: number; up_mbps: number }; priority: 'standard' | 'high'; guarantee: Guarantee;
  fair_use?: { after_gb: number; down_mbps: number };
  allowances?: Units; overage?: Units; max_cap?: number;
}
export const hasAllowances = (p: TelecomPlan) => !!p.allowances && Object.keys(p.allowances).length > 0;
/** Нужны ли записи расхода: только для пакетов и честного использования. */
export const metered = (p: TelecomPlan) => hasAllowances(p) || !!p.fair_use;

/** Сроки: подключить за activate_ms, период period_ms, претензия claim_ms после акта окончания; единица гарантии — hour_ms (час). */
export interface TelecomTiming { activate_ms: number; period_ms: number; claim_ms: number; hour_ms: number }

// ---------- план оплаты ----------

/** План договора. Компенсация и перерасход — из залогов по акту окончания (его подтверждает абонент) или по решению арбитра. */
export function telecomPlan(t: TelecomTiming, o: { overage: boolean; home?: boolean }): PlanPublic {
  // интернет на дом: подключение — со встречей абонента по ближнему каналу под акт мастера
  const activated = o.home ? { cosigned: { fact: 'activated', by: 'operator', with: 'subscriber', near: true } } : { fact: 'activated', by: 'operator' };
  const disputed = { any: [{ fact: 'disputed', by: 'subscriber' }, { fact: 'disputed', by: 'operator' }] };
  const calm = { all: [{ fact: 'closing', by: 'operator' }, { fact: 'closing_ok', by: 'subscriber' }, { after: { fact: 'closing_ok', by: 'subscriber', ms: t.claim_ms } }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'subscriber',
    payouts: [
      // плата первого периода — оператору при подключении
      { to: 'operator', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'fee' }], release: { any: [activated, ruling] } },
      // компенсация за часы без гарантии последнего периода — абоненту из залога оператора
      { to: 'subscriber', from_deposit: 'operator', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'to_subscriber' }, { fact: 'closing', by: 'operator', field: 'compensation' }], release: { any: [calm, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: calm },
      // перерасход последнего периода — оператору из залога абонента (только с пакетами)
      ...(o.overage ? [{ to: 'operator', from_deposit: 'subscriber', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'to_operator' }, { fact: 'closing', by: 'operator', field: 'overage' }], release: { any: [calm, ruling] } }] : []),
    ],
    refund_all: { all: [{ not: activated }, { not: disputed }, { any: [{ deadline: { ms: t.activate_ms } }, { fact: 'cancel', by: 'subscriber' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
/** План платежа за период: деньги оператору сразу. Ссылка на договор — terms.telecom, terms.period. */
export function periodPlan(): PlanPublic {
  return { payer: 'subscriber', payouts: [{ to: 'operator', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'operator' } } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
/** Начало периода k (с нуля). */
export const periodStart = (from: string, t: TelecomTiming, k: number) => Date.parse(from) + k * t.period_ms;
export const periodOf = (from: string, t: TelecomTiming, at: string | number) => Math.floor(((typeof at === 'number' ? at : Date.parse(at)) - Date.parse(from)) / t.period_ms);

// ---------- подписи профиля ----------

const DOMAIN = { usage: 'aox/telecom-usage/v0\n', ack: 'aox/telecom-ack/v0\n', probe: 'aox/telecom-probe/v0\n', device: 'aox/telecom-device/v0\n', down: 'aox/telecom-down/v0\n' } as const;
type Signed<T> = T & { sig: string };
const bytesOf = (domain: string, o: object) => concat(utf8(domain), canonicalBytes(Object.fromEntries(Object.entries(o).filter(([k, v]) => k !== 'sig' && v !== undefined)) as Json));
const signWith = <T extends object>(keys: KeyPair, domain: string, o: T): Signed<T> => ({ ...o, sig: toB64u(signBytes(keys, bytesOf(domain, o))) });
const sigOk = (signer: Did, domain: string, o: { sig?: unknown }) => { try { return typeof o.sig === 'string' && verifyBytes(signer, fromB64u(o.sig), bytesOf(domain, o)); } catch { return false; } };

/** Запись расхода: порция amount, нарастающий итог total за период, prev — хеш прошлой записи (цепочка). */
export interface UsageRecord { agreement: string; period: number; seq: number; meter: Meter; amount: number; total: number; prev: string | null; at: string }
export const signUsage = (keys: KeyPair, r: UsageRecord) => signWith(keys, DOMAIN.usage, r);
export const usageOk = (operator: Did, r: Signed<UsageRecord>) => sigOk(operator, DOMAIN.usage, r);
export const usageHash = (r: Signed<UsageRecord>) => hashId(r as unknown as Json);
/**
 * Проверить цепочку записей одного договора: подписи, номера подряд с нуля, prev — хеш прошлой, итог счётчика в периоде —
 * сумма порций. Возвращает ошибки (пусто — цепочка цела).
 */
export function usageChainErrors(operator: Did, recs: Signed<UsageRecord>[]): string[] {
  const totals = new Map<string, number>();
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (!usageOk(operator, r)) return [`запись ${i}: подпись`];
    if (r.seq !== i) return [`запись ${i}: номер ${r.seq}`];
    if (r.prev !== (i ? usageHash(recs[i - 1]!) : null)) return [`запись ${i}: цепочка разорвана`];
    const k = r.period + ':' + r.meter, t = (totals.get(k) ?? 0) + r.amount;
    if (r.amount <= 0 || r.total !== t) return [`запись ${i}: итог ${r.total}, а по порциям ${t}`];
    totals.set(k, t);
  }
  return [];
}
/** Ответ агента на запись: ok — сходится со счётчиком устройства в пределах допуска; иначе own — итог устройства. */
export interface UsageAck { agreement: string; seq: number; record: string; ok: boolean; own?: number }
export const signAck = (keys: KeyPair, a: UsageAck) => signWith(keys, DOMAIN.ack, a);
export const ackOk = (subscriber: Did, a: Signed<UsageAck>) => sigOk(subscriber, DOMAIN.ack, a);
export const within = (total: number, own: number, tolerance_bp: number) => Math.abs(total - own) <= Math.ceil(own * tolerance_bp / 10_000);

/** Замер точки оператора: что она видела сама. signal и area вписывает оператор. */
export interface ProbeResult { agreement: string; nonce: string; dir: 'down' | 'up'; bytes: number; ms: number; mbps: number; signal?: number; area: string; at: string }
export const signProbe = (keys: KeyPair, r: ProbeResult) => signWith(keys, DOMAIN.probe, r);
export const probeOk = (probe: Did, r: Signed<ProbeResult>) => sigOk(probe, DOMAIN.probe, r);
/** Подпись устройства под замером: свой результат mbps для того же замера. */
export interface DeviceSide { probe: string; mbps: number }
export const signDevice = (keys: KeyPair, d: DeviceSide) => signWith(keys, DOMAIN.device, d);
export const deviceOk = (device: Did, d: Signed<DeviceSide>) => sigOk(device, DOMAIN.device, d);
/** Замер обеих сторон. */
export interface Measurement { result: Signed<ProbeResult>; device: Signed<DeviceSide> }
export function measurementErrors(m: Measurement, o: { probe: Did; device: Did; agreement: string }): string[] {
  if (!m?.result || !m.device) return ['замер: поля'];
  if (m.result.agreement !== o.agreement) return ['замер — по другому договору'];
  if (!probeOk(o.probe, m.result)) return ['замер: подпись точки замера'];
  if (m.device.probe !== hashId(m.result as unknown as Json) || !deviceOk(o.device, m.device)) return ['замер: подпись устройства'];
  return [];
}
/** Отметки устройства «связи нет — связь есть» для непризнанного простоя (довод для арбитра). */
export interface Down { agreement: string; from: string; to: string }
export const signDown = (keys: KeyPair, d: Down) => signWith(keys, DOMAIN.down, d);
export const downOk = (device: Did, d: Signed<Down>) => sigOk(device, DOMAIN.down, d);

/** Простой участков: запись в журнале оператора (без абонентов). to = null — ещё идёт. */
export interface Outage { id: string; areas: string[]; from: string; to: string | null }

// ---------- счёт периода ----------

/** Время, когда итог data в периоде дошёл до порога честного использования (по записям), или null. */
export function fairUseFrom(plan: TelecomPlan, recs: UsageRecord[], period: number): number | null {
  if (!plan.fair_use) return null;
  const r = recs.find(x => x.period === period && x.meter === 'data' && x.total >= plan.fair_use!.after_gb * 1e9);
  return r ? Date.parse(r.at) : null;
}
/**
 * Часы без гарантии в периоде k: часы признанных простоев участка и часы с засчитанным замером ниже гарантии (меньшая из
 * двух скоростей; у мобильной связи — при сигнале не хуже порога; после честного использования — его скорость).
 * Номер часа — от начала договора; один час — один раз.
 */
export function hoursWithout(o: { from: string; t: TelecomTiming; k: number; plan: TelecomPlan; area: string; outages: Outage[]; measurements: Measurement[]; usage: UsageRecord[]; now?: number }): number[] {
  const t0 = Date.parse(o.from), a = periodStart(o.from, o.t, o.k), b = a + o.t.period_ms, H = o.t.hour_ms;
  const hours = new Set<number>();
  const g = o.plan.guarantee;
  for (const x of o.outages) {
    if (!x.areas.includes(o.area)) continue;
    const s = Math.max(a, Date.parse(x.from)), e = Math.min(b, x.to ? Date.parse(x.to) : Math.min(b, o.now ?? b));
    for (let h = Math.floor((s - t0) / H); s < e && h * H + t0 < e; h++) hours.add(h);
  }
  const fair = fairUseFrom(o.plan, o.usage, o.k);
  for (const m of o.measurements) {
    const r = m.result, at = Date.parse(r.at);
    if (at < a || at >= b) continue;
    if (o.plan.kind === 'mobile' && g.min_signal !== undefined && (r.signal ?? -Infinity) < g.min_signal) continue;
    const min = r.dir === 'up' ? g.min_up_mbps : fair !== null && at >= fair ? Math.min(g.min_down_mbps, o.plan.fair_use!.down_mbps) : g.min_down_mbps;
    if (Math.min(r.mbps, m.device.mbps) < min) hours.add(Math.floor((at - t0) / H));
  }
  return [...hours].sort((x, y) => x - y);
}
export const compensationOf = (plan: TelecomPlan, hours: number) => Math.min(plan.fee.amount, Math.max(0, hours - plan.guarantee.free_hours) * plan.guarantee.per_hour.amount);
/**
 * Перерасход за период по записям и ответам: по каждому счётчику — до последней записи с ответом агента; подтверждена —
 * итог оператора, оспорена — меньшее из итога и итога устройства с допуском. Сверх пакета по цене, не больше лимита.
 */
export function overageOf(plan: TelecomPlan, o: { cap: number; tolerance_bp: number; period: number; usage: UsageRecord[]; acks: UsageAck[] }): number {
  if (!hasAllowances(plan)) return 0;
  let sum = 0;
  for (const meter of METERS) {
    const allow = allowanceOf(plan, meter), price = plan.overage?.[UNIT[meter][0]] ?? 0, unit = UNIT[meter][1];
    if (allow === undefined || !price) continue;
    const recs = o.usage.filter(r => r.period === o.period && r.meter === meter);
    let billed = 0;
    for (const r of recs) {
      const a = o.acks.find(x => x.seq === r.seq);
      if (!a) continue;
      billed = a.ok ? r.total : Math.min(r.total, Math.floor((a.own ?? 0) * (10_000 + o.tolerance_bp) / 10_000));
    }
    sum += Math.ceil(Math.max(0, billed - allow) / unit) * price;
  }
  return Math.min(o.cap, sum);
}
/**
 * Сколько ещё оператор может дать по счётчику в периоде: пакет и перерасход в пределах лимита `cap` (за вычетом
 * перерасхода по другим счётчикам) — по итогам его же записей. `null` — счётчик без пакета, не ограничен.
 * Без цены сверх пакета — только пакет.
 */
export function headroom(plan: TelecomPlan, o: { cap: number; period: number; usage: UsageRecord[]; meter: Meter }): number | null {
  const allow = allowanceOf(plan, o.meter);
  if (allow === undefined) return null;
  const total = (m: Meter) => o.usage.filter(r => r.period === o.period && r.meter === m).reduce((s, r) => s + r.amount, 0);
  let others = 0;
  for (const m of METERS) {
    const al = allowanceOf(plan, m), price = plan.overage?.[UNIT[m][0]] ?? 0;
    if (m === o.meter || al === undefined || !price) continue;
    others += Math.ceil(Math.max(0, total(m) - al) / UNIT[m][1]) * price;
  }
  const price = plan.overage?.[UNIT[o.meter][0]] ?? 0;
  const extra = price ? Math.floor(Math.max(0, o.cap - others) / price) * UNIT[o.meter][1] : 0;
  return Math.max(0, allow + extra - total(o.meter));
}
export interface Bill { fee: number; overage: number; compensation: number; total: number; hours: number[] }
/** Счёт за период k: плата периода k, перерасход и компенсация за период k−1. */
export function billOf(o: { from: string; t: TelecomTiming; k: number; plan: TelecomPlan; area: string; cap: number; tolerance_bp: number; outages: Outage[]; measurements: Measurement[]; usage: UsageRecord[]; acks: UsageAck[] }): Bill {
  const hours = hoursWithout({ ...o, k: o.k - 1 });
  const overage = overageOf(o.plan, { cap: o.cap, tolerance_bp: o.tolerance_bp, period: o.k - 1, usage: o.usage, acks: o.acks });
  const compensation = compensationOf(o.plan, hours.length);
  return { fee: o.plan.fee.amount, overage, compensation, hours, total: o.plan.fee.amount + overage - compensation };
}

// ---------- котировки оператора ----------

export interface OperatorQuoteTerms {
  plan: TelecomPlan; from: string; periods: number; area: string; price: Json; timing: TelecomTiming;
  requires: { fields: string[] }; tolerance_bp: number; probe: { url: string; key: Did };
  /** Паспорт оператора: лицензия связи (telecom_license) от реестра. */
  credential: BundleT;
  operator_deposit: Money; subscriber_deposit: Money;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress;
}
/** Платёж за период k по договору telecom: счёт — плата, перерасход и компенсация за прошлый период. */
export interface PeriodQuoteTerms { telecom: string; period: number; bill: Bill; deal_key: Did; pay_to: ShieldedAddress }
export interface TelecomPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- арбитр (обязателен) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as OperatorQuoteTerms;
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
