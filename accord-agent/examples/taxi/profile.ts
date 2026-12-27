// Профиль taxi/v0 (accord-protocol/spec/domains/taxi): план оплаты, смена водителя, паспорт машины, клетки, сборы.
// Одинаков у всех сторон сферы: копии в accord-node/examples/taxi, accord-agent/examples/taxi, accord-indexer/examples/taxi-indexer. ADR 0012
import { arbiterQuoteFee, distanceM, canonicalBytes, signBytes, verifyBytes, fromB64u, toB64u, utf8, concat, verifyCredentialBundle, isDid, commonArbiters, pickArbiter, verifyQuote,
  type Did, type KeyPair, type TrustView, type Credential, type Disclosure, type Json, type Offer, type Quote, type ArbiterFeeCap } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'taxi/v0';
/** Выплаты плана: проезд машине, неустойка пассажиру за опоздание, плата машине за неявку. */
export const PAYOUT = { fare: 0, late: 1, no_show: 2, arbiter: 3 } as const;

export interface TaxiPolicy { grace_ms: number; free_wait_ms: number; confirm_ms: number }
export const DEFAULT_POLICY: TaxiPolicy = { grace_ms: 3 * 60_000, free_wait_ms: 5 * 60_000, confirm_ms: 30 * 60_000 };

export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Сборы считаются из цены одинаково у обеих сторон: неустойка 20% цены, плата за неявку 20%, не больше 300 ₽. */
export const feesOf = (fare: number) => ({ late_fee: Math.max(1, Math.round(fare / 5)), no_show_fee: Math.max(1, Math.min(30_000, Math.round(fare / 5))) });

// ---------- счётчик и платное ожидание (ADR 0044) ----------

export interface Tariff { base: number; per_km: number; min: number; currency: string }
/** Цена по тарифу за расстояние — и для оценки, и для счётчика. */
export const tariffPrice = (t: Tariff, distance_m: number) => Math.max(t.min, t.base + Math.round(t.per_km * distance_m / 1000));
/** По счётчику блокируется оценка с запасом (150%), пассажир принимает счёт до 110% своего пробега. */
export const METER_CAP_BP = 15_000, METER_TOLERANCE_BP = 11_000;
/** Платное ожидание: после бесплатного — шагами по per_step, не дольше max_ms. */
export interface PaidWait { step_ms: number; per_step: number; max_ms: number }
export const waitCap = (w: PaidWait) => Math.ceil(w.max_ms / w.step_ms) * w.per_step;
/** Плата за ожидание — по времени фактов «подал» и «посадка» (оба в сети), одинаково у обеих сторон. */
export function waitCharge(w: PaidWait, free_wait_ms: number, arrived_at: string, met_at: string): number {
  const over = Math.min(w.max_ms, Math.max(0, Date.parse(met_at) - Date.parse(arrived_at) - free_wait_ms));
  return Math.ceil(over / w.step_ms) * w.per_step;
}
/** Пробег по точкам (телефон пассажира или машина). */
export const odometer = (points: Geo[]) => points.slice(1).reduce((s, g, i) => s + distanceM(points[i]!, g), 0);
/**
 * Запечатанная часть котировки: цена (при счётчике — оценка), сколько блокировать (cap), платное ожидание, тариф счётчика.
 * Без cap блокируется ровно цена.
 */
export interface FareT { price: Money; cap?: number; wait?: PaidWait; tariff?: Tariff }
export const fareCap = (f: FareT) => f.cap ?? f.price.amount;

/** Клетка сетки 0,01° (около километра): так машина сообщает, где она, а пассажир — откуда едет. */
export const cellOf = (g: Geo) => `${Math.floor(g.lat_e6 / 10_000)}:${Math.floor(g.lon_e6 / 10_000)}`;
export const nearCells = (a: string, b: string) => { const [a1, a2] = a.split(':').map(Number), [b1, b2] = b.split(':').map(Number); return Math.abs(a1! - b1!) <= 1 && Math.abs(a2! - b2!) <= 1; };
/** Грубая точка — центр клетки: точный адрес в заказ не попадает. */
export const roughOf = (g: Geo): Geo => ({ lat_e6: Math.floor(g.lat_e6 / 10_000) * 10_000 + 5_000, lon_e6: Math.floor(g.lon_e6 / 10_000) * 10_000 + 5_000 });

/**
 * План поездки. Сроки: подача — eta + льгота от блокировки; бесплатное ожидание — от «подал»; подтверждение — от «высадил».
 * С арбитром его решение (ruling) освобождает любую выплату: суммы — из полей решения car, late_fee, no_show_fee;
 * плату арбитру вносит залогом каждая сторона, платит проигравший (forfeit). Без спора плата отменяется.
 */
export function taxiPlan(o: { eta_s: number; policy?: TaxiPolicy; arbiter?: boolean; paid_wait_ms?: number; meter?: boolean }): PlanPublic {
  const p = o.policy ?? DEFAULT_POLICY;
  const met = { cosigned: { fact: 'met', by: 'car', with: 'passenger', near: true } };   // посадка — по ближнему каналу (ADR 0026)
  const arrived = { fact: 'arrived', by: 'car' }, notHere = { fact: 'not_here', by: 'passenger' };
  const late = { all: [{ deadline: { ms: o.eta_s * 1000 + p.grace_ms } }, { not: met }, { not: arrived }] };
  // с платным ожиданием неявка наступает после бесплатного и платного (ADR 0044)
  const noShow = { all: [{ after: { fact: 'arrived', by: 'car', ms: p.free_wait_ms + (o.paid_wait_ms ?? 0) } }, { not: met }, { not: notHere }] };
  const contest = { all: [notHere, { not: met }] };
  const cancel = { all: [{ fact: 'cancel', by: 'passenger' }, { not: arrived }] };
  const ok = { all: [met, { fact: 'ok', by: 'passenger' }] };
  const quietly = { all: [met, { after: { fact: 'dropped', by: 'car', ms: p.confirm_ms } }, { not: { fact: 'disputed', by: 'passenger' } }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  const arb = !!o.arbiter;
  const by = (field: string) => arb ? { amount_from: { fact: 'ruling', by: 'arbiter', field } } : {};
  const payouts: PlanPublic['payouts'] = [
    // счётчик или платное ожидание: заблокирован потолок, машине — сумма из «высадил» (fare), остаток пассажиру
    { to: 'car', ...(o.meter || o.paid_wait_ms ? { amount_from: [...(arb ? [{ fact: 'ruling', by: 'arbiter', field: 'car' }] : []), { fact: 'dropped', by: 'car', field: 'fare' }] } : by('car')),
      release: { any: [ok, quietly, ...(arb ? [ruling] : [])] }, cancel: { any: [late, noShow] } },
    { to: 'passenger', from_deposit: 'car', ...by('late_fee'), release: arb ? { any: [late, ruling] } : late, cancel: { any: [met, noShow] } },
    { to: 'car', from_deposit: 'passenger', ...by('no_show_fee'), release: arb ? { any: [noShow, ruling] } : noShow, cancel: { any: [met, late] } },
  ] as PlanPublic['payouts'];
  if (arb) payouts.push({ to: 'arbiter', release: ruling, cancel: { any: [ok, quietly, late, noShow] }, from_deposits: true } as PlanPublic['payouts'][number]);
  return {
    payer: 'passenger', payouts, refund_all: { any: [contest, cancel] }, dispute_event: 'disputed',
    ...(arb ? { forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } : {}),
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- смена водителя ----------

export const SHIFT_SIG_DOMAIN = 'accord/taxi-shift/v0\n';
export interface Shift { car: Did; driver: Did; from: string; until: string; credentials: BundleT[]; sig: string }
const shiftBytes = (s: Omit<Shift, 'sig'>) => concat(utf8(SHIFT_SIG_DOMAIN), canonicalBytes({ car: s.car, driver: s.driver, from: s.from, until: s.until, credentials: s.credentials } as unknown as Json));

/** Водитель подписывает смену своим ключом: «веду эту машину с … по …», с допуском и медосмотром. */
export function signShift(driver: KeyPair, input: { car: Did; from: Date; until: Date; credentials: BundleT[] }): Shift {
  const s = { car: input.car, driver: driver.did, from: input.from.toISOString(), until: input.until.toISOString(), credentials: input.credentials };
  return { ...s, sig: toB64u(signBytes(driver, shiftBytes(s))) };
}

/** Проверка смены пассажиром: подпись водителя, паспорта водителя, допуск, медосмотр, срок и машина. */
export function checkShift(raw: unknown, o: { car: Did; view: TrustView; now?: Date }): { ok: true; anchor: string; until: string } | { ok: false; errors: string[] } {
  const s = raw as Shift, now = o.now ?? new Date();
  if (!s || typeof s !== 'object' || !isDid(s.driver) || typeof s.sig !== 'string' || !Array.isArray(s.credentials)) return { ok: false, errors: ['смена: { car, driver, from, until, credentials, sig }'] };
  let sig: Uint8Array;
  try { sig = fromB64u(s.sig); } catch { return { ok: false, errors: ['смена: sig'] }; }
  if (!verifyBytes(s.driver, sig, shiftBytes(s))) return { ok: false, errors: ['подпись водителя под сменой не сходится'] };
  if (s.car !== o.car) return { ok: false, errors: ['смена — на другую машину'] };
  if (Date.parse(s.from) > now.getTime() || Date.parse(s.until) <= now.getTime()) return { ok: false, errors: ['смена сейчас не действует'] };
  const claims: Record<string, Json> = {};
  let medicalUntil = 0;
  for (const b of s.credentials) {
    const v = verifyCredentialBundle(b, s.driver, o.view, { now });
    if (!v.ok) return { ok: false, errors: [`паспорт водителя: ${v.errors.join('; ')}`] };
    Object.assign(claims, v.claims);
    if (v.claims.medical_ok === true) medicalUntil = Math.max(medicalUntil, Date.parse(v.credential.expires_at));
  }
  if (claims.taxi_driver !== true) return { ok: false, errors: ['у водителя нет допуска к такси'] };
  if (!medicalUntil) return { ok: false, errors: ['нет медосмотра на смену'] };
  if (Date.parse(s.until) > medicalUntil) return { ok: false, errors: ['смена дольше медосмотра'] };
  if (typeof claims.anchor !== 'string') return { ok: false, errors: ['у водителя нет якоря'] };
  return { ok: true, anchor: claims.anchor, until: s.until };
}

/** Паспорт машины: вид vehicle, разрешение на такси, госномер, якорь по VIN, техосмотр не просрочен. */
export function checkVehicle(bundle: unknown, o: { car: Did; view: TrustView; now?: Date }): { ok: true; claims: Record<string, Json>; anchor: string } | { ok: false; errors: string[] } {
  const now = o.now ?? new Date();
  const v = verifyCredentialBundle(bundle, o.car, o.view, { now });
  if (!v.ok) return v;
  if (v.credential.kind !== 'vehicle') return { ok: false, errors: ['не паспорт машины'] };
  const c = v.claims;
  if (c.taxi_permit !== true) return { ok: false, errors: ['нет разрешения на такси'] };
  if (typeof c.plate !== 'string' || typeof c.anchor !== 'string') return { ok: false, errors: ['нужны госномер и якорь'] };
  if (typeof c.inspection_until !== 'string' || Date.parse(c.inspection_until) <= now.getTime()) return { ok: false, errors: ['техосмотр просрочен'] };
  return { ok: true, claims: c, anchor: c.anchor };
}

// ---------- котировка машины и оплата ----------

/** Открытая часть котировки машины. Цена — запечатана для пассажира и машины (fare). arbiters — каких арбитров машина принимает. */
export interface CarQuoteTerms {
  request: string; eta_s: number; distance_m: number; fare: Json;
  /** Платное ожидание (его предел, мс), счётчик, предзаказ — время подачи (ADR 0044). */
  paid_wait_ms?: number; meter?: boolean; at?: string;
  vehicle: BundleT; shift: Shift | null;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: boolean;
  deal_key: Did; pay_to: ShieldedAddress;
}

// ---------- арбитр ----------

/** Потолок платы арбитру по умолчанию: не больше 300 ₽ — проверить может каждая сторона, не зная цены. */
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 2_000, max: 30_000 };
export const arbiterSeed = (request: string, carQuote: string) => `${request}|${carQuote}`;

/** Отсев и жребий — одинаково у обеих сторон: общие арбитры → плата не больше потолка каждой стороны → жребий. */
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}

/** Машина проверяет арбитра в предложении: котировки всех общих арбитров приложены, выбран тот, кого даёт жребий. */
export function checkRideArbiter(offer: Offer, carQuote: Quote, me: { arbiters: Did[]; require?: boolean }): number | null {
  const t = offer.terms as Record<string, Json>, ct = carQuote.terms as unknown as CarQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`котировка арбитра: ${v.errors.join('; ')}`);
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const lists = [ct.arbiters, (t.arbiter_pool ?? []) as Did[]];
  const { pool, pick } = drawArbiter({ lists, caps: [ct.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: arbiterSeed(ct.request, carQuote.id) });
  if (pool.some(d => !fees.has(d))) throw new Error('нужны котировки всех общих арбитров');
  const arb = offer.roles.arbiter ?? null;
  if (arb !== pick) throw new Error(pick ? 'арбитр должен быть выбран жребием среди общих' : 'подходящего общего арбитра нет — поездка без арбитра');
  if (!arb) { if (me.require || ct.require_arbiter) throw new Error('без арбитра не возим'); return null; }
  if (!me.arbiters.includes(arb)) throw new Error('арбитр не из нашего списка');
  return fees.get(arb)!;
}
export interface TaxiPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
