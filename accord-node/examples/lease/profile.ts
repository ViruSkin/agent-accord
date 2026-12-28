// Профиль lease/v0 (accord-protocol/spec/domains/lease): аренда жилья на месяцы. Договор на весь срок — плата за первый
// месяц и залог в эскроу, акты заселения и выезда; каждый следующий месяц — отдельный платёж по договору: агент жильца
// платит сам, разовым триггером в день оплаты (spec 05 §Регулярные платежи). Право сдавать — документ о собственности
// от реестра. Одинаков у обеих сторон: копии в accord-node/examples/lease и accord-agent/examples/lease. ADR 0037
import { arbiterQuoteFee, hashId, sumsAbout, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, verifyDocumentPresentation,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure, type TrustView, type DocumentPresentation } from 'accord-core';
import type { PlanPublic, ShieldedAddress, SumOpening } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'lease/v0';
export const MAX_MONTHS = 24;
/** Документ о собственности: выдаёт реестр недвижимости, владелец — хозяин жилья. */
/** Документ о собственности — общий для сфер (ADR 0078). */
export const TITLE_TYPE = 'property.title';
/** Выплаты договора: плата за первый месяц, из залога жильца хозяину (долг, ущерб, брошенное жильё), плата арбитру. */
export const PAYOUT = { rent: 0, deposit: 1, arbiter: 2 } as const;
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/**
 * Сроки (от блокировки оплаты): заселить не позже checkin_ms; месяц — period_ms; претензия — claim_ms после выезда;
 * жильё брошено — end_grace_ms после конца срока без акта выезда.
 */
export interface LeaseTiming { checkin_ms: number; period_ms: number; claim_ms: number; end_grace_ms: number }

/** План договора. Залог — хозяину только по акту выезда (долг и ущерб, подписанные жильцом), по решению арбитра или если жильё брошено. */
export function leasePlan(months: number, t: LeaseTiming): PlanPublic {
  const checkedIn = { cosigned: { fact: 'checked_in', by: 'landlord', with: 'tenant', near: true } };
  const movedOut = { cosigned: { fact: 'moved_out', by: 'landlord', with: 'tenant', near: true } };
  const disputed = { any: [{ fact: 'disputed', by: 'tenant' }, { fact: 'disputed', by: 'landlord' }] };
  const calm = { all: [movedOut, { after: { fact: 'moved_out', by: 'landlord', ms: t.claim_ms } }, { not: disputed }] };
  const abandoned = { all: [{ deadline: { ms: t.checkin_ms + months * t.period_ms + t.end_grace_ms } }, checkedIn, { not: movedOut }, { not: disputed }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  return {
    payer: 'tenant',
    payouts: [
      // первый месяц — хозяину, когда жилец заселился (встреча под акт заселения)
      { to: 'landlord', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'rent' }], release: { any: [checkedIn, ruling] } },
      // из залога: долг и ущерб по акту выезда (обычно 0); брошенное жильё — весь; иначе — по решению арбитра
      { to: 'landlord', from_deposit: 'tenant', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'deposit' }, { fact: 'moved_out', by: 'landlord', field: 'deduction' }], release: { any: [calm, abandoned, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [calm, abandoned] } },
    ],
    refund_all: { all: [{ not: checkedIn }, { not: disputed }, { any: [{ deadline: { ms: t.checkin_ms } }, { fact: 'cancel', by: 'tenant' }] }] },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}

/**
 * План платежа за месяц: деньги хозяину сразу при блокировке, от хозяина ничего не зависит. Платёж — отдельная сделка
 * со ссылкой на договор (terms.lease, terms.month): подписанная хозяином квитанция за этот месяц.
 */
export function monthPlan(): PlanPublic {
  return { payer: 'tenant', payouts: [{ to: 'landlord', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'landlord' } } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
/** Когда платить месяц k (с нуля; 0-й оплачен при заключении). */
export const dueAt = (from: string, t: LeaseTiming, k: number) => Date.parse(from) + k * t.period_ms;
/** Предупреждение о выезде — факт жильца `notice` в сети; время — из подписанного факта. */
export const noticeAt = (facts: { event: string; role: string; at: string }[]) => facts.find(f => f.event === 'notice' && f.role === 'tenant')?.at ?? null;

// ---------- акты ----------

/** Акт заселения или выезда: хеши фото, счётчики, ключи; при выезде — сколько месяцев начато, оплачено, долг, ущерб. */
export interface Act {
  kind: 'checkin' | 'moveout'; unit: string; photos: string[]; meters: Record<string, number>; keys: number; at: string;
  months_due?: number; months_paid?: number; debt?: number; damage?: number; damage_note?: string;
  /** Скрытое удержание из залога, которое уйдёт в сеть с фактом выезда: хеш и его открытие. */
  sums?: { deduction: SumOpening };
}
/** Хеш акта; акт выезда — вместе с хешем удержания: подпись жильца покрывает и то, что уйдёт в сеть (ADR 0107). */
export const actHash = (a: Act): string => a.sums ? sumsAbout(actId(a), Object.fromEntries(Object.entries(a.sums).map(([k, s]) => [k, s.cm]))) : actId(a);
export const actId = (a: Act): string => hashId(a as unknown as Json);
/**
 * Досрочный выезд (ADR 0042) — правила хозяина в котировке: предупредить за notice_ms (факт жильца `notice` в сети);
 * без предупреждения — неустойка penalty_months месяцев. Нет правил — платятся только начатые месяцы.
 */
export interface EarlyExit { notice_ms: number; penalty_months: number }
/**
 * Долг при выезде: каждый начатый месяц срока — по цене; при досрочном выезде по правилам хозяина — месяцы до конца
 * предупреждения или неустойка; не больше срока договора. Уже оплаченные вычитаются.
 */
export function moveoutDebt(o: { from: string; at: string; months: number; period_ms: number; paid: number; rent: number; early?: EarlyExit; notice_at?: string | null }) {
  const span = (t: number) => Math.ceil((t - Date.parse(o.from)) / o.period_ms);
  const started = Math.min(o.months, Math.max(1, span(Date.parse(o.at))));
  const due = !o.early || started >= o.months ? started
    : o.notice_at ? Math.min(o.months, Math.max(started, span(Date.parse(o.notice_at) + o.early.notice_ms)))
    : Math.min(o.months, started + o.early.penalty_months);
  return { months_due: due, months_paid: o.paid, debt: Math.max(0, due - o.paid) * o.rent };
}

// ---------- право сдавать ----------

/** Документ о собственности: подписан реестром недвижимости (организация с title_registry), владелец — хозяин, на это жильё. */
export function checkTitle(title: unknown, o: { landlord: Did; unit: string; view: TrustView; now?: Date }): { ok: true; address: string } | { ok: false; errors: string[] } {
  const v = verifyDocumentPresentation(title, o.landlord, o.view, o.now ? { now: o.now } : {});
  if (!v.ok) return v;
  if (v.document.type !== TITLE_TYPE) return { ok: false, errors: ['это не документ о собственности'] };
  if (!v.signers.some(s => s.kind === 'organization' && s.claims.title_registry === true)) return { ok: false, errors: ['документ подписан не реестром недвижимости'] };
  if (v.fields.property !== o.unit) return { ok: false, errors: ['документ — на другое жильё'] };
  return { ok: true, address: String(v.fields.description) };
}

// ---------- котировки хозяина ----------

/** Договор: цена месяца и залог запечатаны для жильца и хозяина (price); право сдавать — title. */
export interface LandlordQuoteTerms {
  unit: string; from: string; months: number; price: Json; timing: LeaseTiming; title: DocumentPresentation;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
  /** Правила досрочного выезда — подписаны в котировке. */
  early_exit?: EarlyExit;
  /** Продление (ADR 0042): новый договор того же жильца на то же жильё, начало — конец прежнего. */
  renew_of?: string;
  /** С торгов (ADR 0084): лот; цена месяца — ставка победителя, его задаток зачтён в первый месяц (price.credit). */
  auction?: string;
}
/** Платёж за месяц k по договору lease. */
export interface MonthQuoteTerms { lease: string; month: number; deal_key: Did; pay_to: ShieldedAddress }
/** credit — задаток торгов, зачтённый в первый месяц: при заключении блокируется rent − credit. */
export interface PricePart { rent: Money; deposit: Money; credit?: Money }
/** Сколько блокируется за первый месяц при заключении. */
export const firstRent = (p: PricePart) => p.rent.amount - (p.credit?.amount ?? 0);
export interface LeasePayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }

// ---------- арбитр (обязателен) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkLeaseArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as LandlordQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`котировка арбитра: ${v.errors.join('; ')}`);
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('нужны котировки всех общих арбитров');
  if (!pick) throw new Error('без арбитра не сдаём, а подходящего общего нет');
  if (offer.roles.arbiter !== pick) throw new Error('арбитр должен быть выбран жребием среди общих');
  if (!mine.includes(pick)) throw new Error('арбитр не из нашего списка');
  return fees.get(pick)!;
}
