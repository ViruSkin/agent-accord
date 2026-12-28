// Профиль rental/v0 (accord-protocol/spec/domains/rental): план оплаты, акты выдачи и возврата, паспорт единицы транспорта,
// жребий арбитра. Одинаков у обеих сторон: копии в accord-node/examples/rental и accord-agent/examples/rental. ADR 0013
import { arbiterQuoteFee, hashId, sumsAbout, verifyCredentialBundle, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u,
  type Did, type Json, type TrustView, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure } from 'accord-core';
import type { PlanPublic, ShieldedAddress, SumOpening } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'rental/v0';
/** Выплаты плана: плата за дни арендодателю, из залога арендатора арендодателю (доплата, невозврат, ущерб), плата арбитру. */
export const PAYOUT = { rent: 0, deposit: 1, arbiter: 2 } as const;

export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Сроки плана (от блокировки оплаты): выдать не позже, вернуть не позже (срок + сутки льготы), претензия после возврата. */
export interface PlanParams { handover_ms: number; return_ms: number; claim_ms: number; day_ms: number;
  /** Продление на ходу (ADR 0043): на сколько дольше можно держать транспорт по общему факту `extended`. Нет — без продления. */
  extend_ms?: number }
export const DAY_MS = 86_400_000;

export function rentalPlan(p: PlanParams): PlanPublic {
  const handed = { cosigned: { fact: 'handed', by: 'owner', with: 'renter', near: true } };
  const returned = { cosigned: { fact: 'returned', by: 'owner', with: 'renter', near: true } };
  const disputed = { any: [{ fact: 'disputed', by: 'renter' }, { fact: 'disputed', by: 'owner' }] };
  // невозврат — только того, что выдали: без подтверждённой выдачи действует «не выдали» (всё назад)
  // продлили (обе стороны подписали одно и то же `extended`) — невозврат наступает не раньше return_ms + extend_ms
  const extended = { agree: { fact: 'extended', by: ['renter', 'owner'] } };
  const lost = (ms: number) => ({ all: [{ deadline: { ms } }, handed, { not: returned }, { not: disputed }] });
  const noReturn = p.extend_ms ? { any: [{ all: [lost(p.return_ms), { not: extended }] }, lost(p.return_ms + p.extend_ms)] } : lost(p.return_ms);
  // штраф после возврата (ADR 0043): претензия `fine` с документом органа; арендатор признаёт — `fine_settled` со скрытой суммой
  const fined = { fact: 'fine', by: 'owner' }, settled = { all: [returned, { fact: 'fine_settled', by: 'renter' }, { not: disputed }] };
  const calm = { all: [returned, { after: { fact: 'returned', by: 'owner', ms: p.claim_ms } }, { not: { fact: 'damage', by: 'owner' } }, { not: fined }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'renter',
    payouts: [
      // плата за фактические дни — по акту возврата (не больше заблокированного, остаток арендатору)
      { to: 'owner', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'rent' }, { fact: 'returned', by: 'owner', field: 'rent' }], release: { any: [returned, noReturn, ruling] } },
      // из залога: доплата за опоздание по акту возврата (обычно 0); невозврат — весь; ущерб — по решению арбитра
      { to: 'owner', from_deposit: 'renter', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'deposit' }, { fact: 'fine_settled', by: 'renter', field: 'deposit' }, { fact: 'returned', by: 'owner', field: 'overtime' }], release: { any: [calm, settled, noReturn, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, settled, noReturn] } },
    ],
    refund_all: { any: [{ all: [{ deadline: { ms: p.handover_ms } }, { not: handed }] }, { all: [{ fact: 'cancel', by: 'renter' }, { not: handed }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

// ---------- акты ----------

/** Акт выдачи или возврата: хеши фото, пробег, топливо; при возврате — дни, плата и доплата. Хеш акта — в факте и в подписи арендатора. */
export interface Act {
  kind: 'handover' | 'return'; plate: string; photos: string[]; odometer_km: number; fuel_pct: number; at: string;
  days_used?: number; rent?: number; overtime?: number;
  /** Скрытые суммы, которые уйдут в сеть с фактом возврата: хеш и его открытие. */
  sums?: { rent: SumOpening; overtime: SumOpening };
}
/** Хеш акта; акт с суммами — вместе с их хешами: подпись арендатора покрывает и то, что уйдёт в сеть (ADR 0107). */
export const actHash = (a: Act): string => a.sums ? sumsAbout(actId(a), Object.fromEntries(Object.entries(a.sums).map(([k, s]) => [k, s.cm]))) : actId(a);
export const actId = (a: Act): string => hashId(a as unknown as Json);

/** Сумма по акту возврата: каждый начатый день — по цене; сверх заявленных — доплата из залога. */
export function returnAmounts(o: { handed_at: string; returned_at: string; days: number; per_day: number; day_ms: number }) {
  const used = Math.max(1, Math.ceil((Date.parse(o.returned_at) - Date.parse(o.handed_at)) / o.day_ms));
  return { days_used: used, rent: Math.min(used, o.days) * o.per_day, overtime: Math.max(0, used - o.days) * o.per_day };
}

// ---------- паспорт единицы транспорта ----------

/** Паспорт единицы: вид vehicle на ключ самой единицы, владелец (keeper) — арендодатель, техосмотр не просрочен. */
export function checkUnit(bundle: unknown, o: { owner: Did; view: TrustView; now?: Date }): { ok: true; claims: Record<string, Json>; unit: Did; anchor: string } | { ok: false; errors: string[] } {
  const b = bundle as BundleT;
  const subject = b?.credential?.subject;
  if (!subject) return { ok: false, errors: ['нет паспорта единицы транспорта'] };
  const v = verifyCredentialBundle(bundle, subject, o.view, { now: o.now ?? new Date() });
  if (!v.ok) return v;
  if (v.credential.kind !== 'vehicle') return { ok: false, errors: ['не паспорт транспорта'] };
  const c = v.claims;
  if (c.keeper !== o.owner) return { ok: false, errors: ['транспорт принадлежит не этому арендодателю'] };
  if (typeof c.plate !== 'string' || typeof c.anchor !== 'string' || (c.category !== 'A' && c.category !== 'B')) return { ok: false, errors: ['нужны госномер, категория и якорь'] };
  if (typeof c.inspection_until !== 'string' || Date.parse(c.inspection_until) <= (o.now ?? new Date()).getTime()) return { ok: false, errors: ['техосмотр просрочен'] };
  return { ok: true, claims: c, unit: subject, anchor: c.anchor };
}

// ---------- котировка арендодателя ----------

/** Цена за сутки, итог за дни и залог — запечатаны для арендатора и арендодателя (price). */
export interface OwnerQuoteTerms {
  plate: string; from: string; days: number; price: Json; unit: BundleT; plan: PlanParams;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
}
export interface PricePart { per_day: Money; total: Money; deposit: Money }
export interface RentalPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- арбитр (обязателен) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export const arbiterSeed = (plate: string, ownerQuote: string) => `${plate}|${ownerQuote}`;
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
/** Арендодатель проверяет арбитра: котировки всех общих приложены, выбран тот, кого даёт жребий. Возвращает плату. */
export function checkRentalArbiter(offer: Offer, ownerQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = ownerQuote.terms as unknown as OwnerQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`котировка арбитра: ${v.errors.join('; ')}`);
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: arbiterSeed(qt.plate, ownerQuote.id) });
  if (pool.some(d => !fees.has(d))) throw new Error('нужны котировки всех общих арбитров');
  if (!pick) throw new Error('без арбитра не сдаём, а подходящего общего нет');
  if (offer.roles.arbiter !== pick) throw new Error('арбитр должен быть выбран жребием среди общих');
  if (!mine.includes(pick)) throw new Error('арбитр не из нашего списка');
  return fees.get(pick)!;
}
