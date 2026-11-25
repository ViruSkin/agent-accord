// Профиль taxi/v0 (aox-protocol/spec/domains/taxi): план оплаты, смена водителя, паспорт машины, клетки, сборы.
// Одинаков у всех сторон сферы: копии в aox-node/examples/taxi, aox-agent/examples/taxi, aox-indexer/examples/taxi-indexer. ADR 0012
import { canonicalBytes, signBytes, verifyBytes, fromB64u, toB64u, utf8, concat, verifyCredentialBundle, isDid,
  type Did, type KeyPair, type TrustView, type Credential, type Disclosure, type Json } from 'aox-core';
import type { PlanPublic, ShieldedAddress } from '../../../aox-chain/src/index.ts';

export const PROFILE = 'taxi/v0';
/** Выплаты плана: проезд машине, неустойка пассажиру за опоздание, плата машине за неявку. */
export const PAYOUT = { fare: 0, late: 1, no_show: 2 } as const;

export interface TaxiPolicy { grace_ms: number; free_wait_ms: number; confirm_ms: number }
export const DEFAULT_POLICY: TaxiPolicy = { grace_ms: 3 * 60_000, free_wait_ms: 5 * 60_000, confirm_ms: 30 * 60_000 };

export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Сборы считаются из цены одинаково у обеих сторон: неустойка 20% цены, плата за неявку 20%, не больше 300 ₽. */
export const feesOf = (fare: number) => ({ late_fee: Math.max(1, Math.round(fare / 5)), no_show_fee: Math.max(1, Math.min(30_000, Math.round(fare / 5))) });

/** Клетка сетки 0,01° (около километра): так машина сообщает, где она, а пассажир — откуда едет. */
export const cellOf = (g: Geo) => `${Math.floor(g.lat_e6 / 10_000)}:${Math.floor(g.lon_e6 / 10_000)}`;
export const nearCells = (a: string, b: string) => { const [a1, a2] = a.split(':').map(Number), [b1, b2] = b.split(':').map(Number); return Math.abs(a1! - b1!) <= 1 && Math.abs(a2! - b2!) <= 1; };
/** Грубая точка — центр клетки: точный адрес в заказ не попадает. */
export const roughOf = (g: Geo): Geo => ({ lat_e6: Math.floor(g.lat_e6 / 10_000) * 10_000 + 5_000, lon_e6: Math.floor(g.lon_e6 / 10_000) * 10_000 + 5_000 });

/** План поездки. Сроки: подача — eta + льгота от блокировки; бесплатное ожидание — от «подал»; подтверждение — от «высадил». */
export function taxiPlan(o: { eta_s: number; policy?: TaxiPolicy }): PlanPublic {
  const p = o.policy ?? DEFAULT_POLICY;
  const met = { cosigned: { fact: 'met', by: 'car', with: 'passenger' } };
  const arrived = { fact: 'arrived', by: 'car' }, notHere = { fact: 'not_here', by: 'passenger' };
  const late = { all: [{ deadline: { ms: o.eta_s * 1000 + p.grace_ms } }, { not: met }, { not: arrived }] };
  const noShow = { all: [{ after: { fact: 'arrived', by: 'car', ms: p.free_wait_ms } }, { not: met }, { not: notHere }] };
  const contest = { all: [notHere, { not: met }] };
  const cancel = { all: [{ fact: 'cancel', by: 'passenger' }, { not: arrived }] };
  return {
    payer: 'passenger',
    payouts: [
      { to: 'car', release: { any: [{ all: [met, { fact: 'ok', by: 'passenger' }] }, { all: [met, { after: { fact: 'dropped', by: 'car', ms: p.confirm_ms } }, { not: { fact: 'disputed', by: 'passenger' } }] }] }, cancel: { any: [late, noShow] } },
      { to: 'passenger', from_deposit: 'car', release: late, cancel: { any: [met, noShow] } },
      { to: 'car', from_deposit: 'passenger', release: noShow, cancel: { any: [met, late] } },
    ],
    refund_all: { any: [contest, cancel] },
    dispute_event: 'disputed',
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- смена водителя ----------

export const SHIFT_SIG_DOMAIN = 'aox/taxi-shift/v0\n';
export interface Shift { car: Did; driver: Did; from: string; until: string; credentials: BundleT[]; sig: string }
const shiftBytes = (s: Omit<Shift, 'sig'>) => concat(utf8(SHIFT_SIG_DOMAIN), canonicalBytes({ car: s.car, driver: s.driver, from: s.from, until: s.until, credentials: s.credentials } as unknown as Json));

/** Водитель подписывает смену своим ключом: «веду эту машину с … по …», с допуском и медосмотром. */
export function signShift(driver: KeyPair, input: { car: Did; from: Date; until: Date; credentials: BundleT[] }): Shift {
  const s = { car: input.car, driver: driver.did, from: input.from.toISOString(), until: input.until.toISOString(), credentials: input.credentials };
  return { ...s, sig: toB64u(signBytes(driver.secretKey, shiftBytes(s))) };
}

/** Проверка смены пассажиром: подпись водителя, паспорта водителя, допуск, медосмотр, срок и машина. */
export function checkShift(raw: unknown, o: { car: Did; view: TrustView; now?: Date }): { ok: true; anchor: string; until: string } | { ok: false; errors: string[] } {
  const s = raw as Shift, now = o.now ?? new Date();
  if (!s || typeof s !== 'object' || !isDid(s.driver) || typeof s.sig !== 'string' || !Array.isArray(s.credentials)) return { ok: false, errors: ['смена: { car, driver, from, until, credentials, sig }'] };
  let sig: Uint8Array;
  try { sig = fromB64u(s.sig); } catch { return { ok: false, errors: ['смена: sig'] }; }
  if (sig.length !== 64 || !verifyBytes(s.driver, sig, shiftBytes(s))) return { ok: false, errors: ['подпись водителя под сменой не сходится'] };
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

/** Открытая часть котировки машины. Цена — запечатана для пассажира и машины (fare). */
export interface CarQuoteTerms {
  request: string; eta_s: number; distance_m: number; fare: Json;
  vehicle: BundleT; shift: Shift | null;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface TaxiPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
