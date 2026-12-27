// Профиль property/v0 (accord-protocol/spec/domains/property, ADR 0078): переход права — продажа имущества, право на
// которое записывает реестр (жильё, земля, машины, лодки). Деньги покупателя — в эскроу; цена продавцу, пошлина и сбор
// реестру уходят по факту реестра registered (старый документ о собственности отозван, новый — у покупателя);
// отказ или срок без регистрации — всё назад. Передача вещи — сдача на месте (ADR 0076). Одинаков у сторон: копии
// в accord-node/examples/property и accord-agent/examples/property.
import { arbiterQuoteFee, hashId, withEarnest, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, verifyDocumentPresentation, documentDigest,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure, type TrustView } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'property/v0';
/** Документ о собственности — один на все сферы: им же показывают право сдавать и принимать гостей. */
export const TITLE_TYPE = 'property.title';
/** Утверждение в паспорте организации-реестра. */
export const REGISTRY_CLAIM = 'title_registry';
/** Поля документа о собственности, которые владелец показывает. */
export const TITLE_FIELDS = ['property', 'kind', 'description'];
export type Kind = 'realty' | 'land' | 'vehicle' | 'vessel';
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Обременение: залог (по заявлению залогодержателя) или арест (по ордеру суда). */
/** Обременение: залог, арест, обращение взыскания (по ордеру суда залогодержатель вправе продать — ADR 0083). */
export interface Encumbrance { kind: 'pledge' | 'arrest' | 'foreclosure'; by: Did; note: string; at: string }
/** Выписка из реестра — в котировке реестра: действующий документ (отпечаток), ключ владельца, обременения. */
export interface Statement { property: string; kind: Kind; description: string; owner: Did; title: string; encumbrances: Encumbrance[]; at: string }

/** Сроки от блокировки оплаты: регистрация (из котировки реестра) и передача вещи (из котировки продавца). */
export interface SaleTiming { register_ms: number; handover_ms: number }
/** Номера выплат плана: погашение залога — только с банком (ADR 0080), задаток и встречный — в предварительном договоре. */
export const LINE = { price: 0, fee: 1, duty: 2, arbiter: 3, payoff: 4 } as const;
/** Факт банка: сумма погашения залога заблокирована на его строке — реестр может снять залог при регистрации. */
export const PAYOFF_LOCKED = 'payoff_locked';
/** Номера выплат после основных: погашение залога продавца, кредит банка покупателя (ADR 0081), задаток и встречный. */
export function extraLines(s: { payoff?: unknown }, credit = false) {
  let n = 4;
  const payoff = s.payoff ? n++ : undefined, loan = credit ? n++ : undefined;
  return { payoff, loan, earnest: n, counter: n + 1 };
}
export const earnestLines = (s: { payoff?: unknown }, credit = false) => { const x = extraLines(s, credit); return { earnest: x.earnest, counter: x.counter }; };
/** Роли сделки: банк продавца (lender) и банк покупателя (creditor) — по необходимости. */
export const saleRoles = (o: { lender?: boolean; creditor?: boolean }) => ['arbiter', 'buyer', ...(o.creditor ? ['creditor'] : []), ...(o.lender ? ['lender'] : []), 'registry', 'seller'].join(',');
/** Предварительный договор: задаток (засчитывается в цену), срок оплаты остатка и срок встречного задатка продавца. */
export interface EarnestOffer { amount: number; due_ms: number; counter_ms: number }

/**
 * План. Цена продавцу — когда есть регистрация и передача (или регистрация, а к сроку передачи покупатель не заявил
 * спора); сбор и пошлина реестру — по регистрации. Отказ реестра или срок без регистрации — всё назад (если вещь уже
 * передана — после срока передачи, чтобы продавец успел заявить спор). Спор решает арбитр: суммы price, fee, duty.
 */
function saleConds(t: SaleTiming) {
  const registered = { fact: 'registered', by: 'registry' };
  const refused = { fact: 'refused', by: 'registry' };
  const handed = { cosigned: { fact: 'handed', by: 'seller', with: 'buyer', near: true } };
  const disputed = { any: [{ fact: 'disputed', by: 'buyer' }, { fact: 'disputed', by: 'seller' }] };
  const ruling = { fact: 'ruling', by: 'arbiter' };
  const off = { any: [{ all: [refused, { not: registered }] }, { all: [{ deadline: { ms: t.register_ms } }, { not: registered }] }] };
  const done = { all: [registered, handed, { not: disputed }] };
  const silent = { all: [registered, { deadline: { ms: t.handover_ms } }, { not: disputed }] };
  const back = { any: [{ all: [off, { not: handed }, { not: disputed }] }, { all: [off, { deadline: { ms: t.handover_ms } }, { not: disputed }] }] };
  return { registered, refused, handed, disputed, ruling, off, done, silent, back };
}
export function propertyPlan(t: SaleTiming, lender = false, credit = false): PlanPublic {
  const { registered, disputed, ruling, off, done, silent, back } = saleConds(t);
  return {
    payer: 'buyer',
    payouts: [
      { to: 'seller', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'price' }], release: { any: [done, silent, ruling] }, cancel: back },
      { to: 'registry', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'fee' }], release: { any: [registered, ruling] }, cancel: off },
      { to: 'registry', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'duty' }], release: { any: [registered, ruling] }, cancel: off },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { all: [{ not: disputed }, { any: [done, silent, back] }] } },
      // погашение залога — банку, тем же фактом реестра, что снимает залог и записывает переход (ADR 0080)
      ...(lender ? [{ to: 'lender', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'payoff' }], release: { any: [registered, ruling] }, cancel: off }] : []),
      // кредит банка покупателя (ADR 0081): часть цены продавцу — залогом банка, на тех же условиях, что и цена
      ...(credit ? [{ to: 'seller', from_deposit: 'creditor', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'loan' }], release: { any: [done, silent, ruling] }, cancel: back }] : []),
    ],
    refund_all: { fact: 'refund', by: 'seller' },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
export const timingOk = (t: SaleTiming) => Number.isSafeInteger(t?.register_ms) && Number.isSafeInteger(t?.handover_ms) && t.register_ms > 0 && t.handover_ms > t.register_ms;

/** Акт передачи: объект, что передано (ключи, документы), фото; у машины — пробег. Встреча покупателя — под его хеш. */
export interface Act { property: string; items: string[]; photos: string[]; mileage_km?: number; at: string }
export const actHash = (a: Act): string => hashId(a as unknown as Json);

/**
 * Документ о собственности, показанный продавцом: владелец — продавец, подписан реестром (title_registry), на этот
 * объект. Возвращает подписавший реестр и отпечаток документа (сверить с выпиской).
 */
export function checkTitle(title: unknown, o: { seller: Did; property: string; view: TrustView }): { ok: true; registry: Did; digest: string; fields: Record<string, Json> } | { ok: false; errors: string[] } {
  const t = verifyDocumentPresentation(title, o.seller, o.view);
  if (!t.ok) return { ok: false, errors: t.errors };
  if (t.document.type !== TITLE_TYPE) return { ok: false, errors: ['это не документ о собственности'] };
  const reg = t.signers.find(s => s.kind === 'organization' && s.claims[REGISTRY_CLAIM] === true);
  if (!reg) return { ok: false, errors: ['документ подписан не реестром прав'] };
  if (t.fields.property !== o.property) return { ok: false, errors: ['документ — на другой объект'] };
  return { ok: true, registry: reg.did, digest: documentDigest(t.document), fields: t.fields };
}

// ---------- котировки ----------

/** Котировка реестра: выписка, пошлина (доля цены по закону) и сбор, срок регистрации, что открыть о покупателе. */
export interface RegistryQuoteTerms {
  statement: Statement; price: Money; fee: Money; duty: Money; term_ms: number; requires: { fields: string[] };
  credential: BundleT; deal_key: Did; pay_to: ShieldedAddress;
}
/** Котировка продавца: объект, цена, срок передачи, документ о собственности, реестр, арбитры. */
export interface SellerQuoteTerms {
  property: string; kind: Kind; description: string; price: Money; handover_ms: number;
  title: Json; registry: { did: Did; url: string };
  /** Предварительный договор с задатком — если покупатель его просил и продавец согласен. */
  earnest?: EarnestOffer;
  /** Вещь в залоге: банк-залогодержатель, долг гасится из цены (ADR 0080). */
  payoff?: { lender: Did; url: string };
  /** Рассрочка от продавца (ADR 0085): часть цены — в долг под залог вещи у продавца, график погашения. */
  installments?: { amount: Money; schedule: CreditSchedule };
  credential: BundleT; arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
}
/** Котировка банка: сумма погашения залога по этому объекту, заёмщик (продавец), паспорт банка. */
export interface LenderQuoteTerms { property: string; borrower: Did; payoff: Money; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress }
/**
 * График погашения (ADR 0082): платёж k — в момент start + (k+1)·period_ms, где start — время факта регистрации.
 * principal[k] — часть долга в платеже, amounts[k] — весь платёж (с процентами).
 */
export interface CreditSchedule { period_ms: number; principal: number[]; amounts: number[] }
/** Котировка банка покупателя: кредит на часть цены под залог этой вещи, заёмщик — покупатель (ADR 0081), график. */
export interface CreditQuoteTerms { property: string; borrower: Did; amount: Money; schedule: CreditSchedule; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress }
/** График: долг равными частями, проценты rate_bp за период на остаток долга. */
export function makeSchedule(amount: number, n: number, rate_bp: number, period_ms: number): CreditSchedule {
  const base = Math.floor(amount / n), principal = Array.from({ length: n }, (_, k) => k === n - 1 ? amount - base * (n - 1) : base);
  let left = amount;
  const amounts = principal.map(p => { const x = p + Math.floor(left * rate_bp / 10_000); left -= p; return x; });
  return { period_ms, principal, amounts };
}
export function scheduleOk(s: CreditSchedule | undefined, amount: number): boolean {
  return !!s && Number.isSafeInteger(s.period_ms) && s.period_ms > 0 && Array.isArray(s.principal) && s.principal.length >= 1 && s.principal.length === s.amounts?.length
    && s.principal.every((p, k) => Number.isSafeInteger(p) && p > 0 && Number.isSafeInteger(s.amounts[k]) && s.amounts[k]! >= p) && s.principal.reduce((a, b) => a + b, 0) === amount;
}
/** Когда платить k-й платёж. */
export const installmentDue = (start: number, s: CreditSchedule, k: number) => start + (k + 1) * s.period_ms;
/** Досрочное погашение — остаток долга без процентов. */
export const creditRest = (s: CreditSchedule, paid: number[]) => s.principal.reduce((a, p, k) => a + (paid.includes(k) ? 0 : p), 0);
/** Платёж по кредиту — отдельное соглашение со ссылкой на сделку покупки (spec 05 §Регулярные платежи): деньги банку сразу. */
export function installmentPlan(): PlanPublic {
  return { payer: 'borrower', payouts: [{ to: 'creditor', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'creditor' } } as PlanPublic;
}
// ---------- обращение взыскания (ADR 0083) ----------

/** Действие ордера суда реестру: залогодержатель вправе продать вещь сам. */
export const FORECLOSE = 'foreclose';
/**
 * Котировка продажи по обращению взыскания: продаёт банк, владелец — заёмщик (по реестру). Из цены банку — долг,
 * остальное — бывшему владельцу на его адрес из сделки покупки (реестр сверяет). Ордер суда — в котировке.
 */
export interface ForeclosureQuoteTerms {
  property: string; kind: Kind; description: string; price: Money; debt: Money; owner: Did; owner_pay_to: ShieldedAddress;
  warrant: Json; registry: { did: Did; url: string }; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress;
  /** С торгов: задаток победителя зачтён в долг (ADR 0084) — строка долга и залог покупателя меньше на эту сумму. */
  credit?: Money;
}
/** Номера выплат продажи по взысканию. */
export const FLINE = { debt: 0, surplus: 1, fee: 2, duty: 3 } as const;
/**
 * План продажи по взысканию: при открытии покупатель блокирует сбор реестра, остальное (долг банку, остаток владельцу,
 * пошлину) — одним залогом. «Оплачено» — сеть доказала залог покупателя не меньше цены и пошлины: так остаток владельца
 * защищён, хотя его строку не видит никто, кроме него. Деньги — по регистрации; отказ или срок — всё назад. Передача
 * вещи — исполнение ордера, вне сделки.
 */
export function foreclosurePlan(t: { register_ms: number; price: number; duty: number; credit?: number }): PlanPublic {
  const registered = { fact: 'registered', by: 'registry' }, refused = { fact: 'refused', by: 'registry' };
  const paid = { deposited: { by: 'buyer', min: t.price - (t.credit ?? 0) + t.duty } };
  const off = { any: [{ all: [refused, { not: registered }] }, { all: [{ deadline: { ms: t.register_ms } }, { not: registered }] }] };
  const got = { all: [registered, paid] };
  return {
    payer: 'buyer',
    payouts: [
      { to: 'seller', from_deposit: 'buyer', release: got, cancel: off },
      // остаток — бывшему владельцу: адрес строки — его, ключ в keys.owner, чтобы он видел сделку
      { to: 'seller', from_deposit: 'buyer', release: got, cancel: off },
      { to: 'registry', release: registered, cancel: off },
      { to: 'registry', from_deposit: 'buyer', release: got, cancel: off },
    ],
    refund_all: { fact: 'refund', by: 'seller' },
  } as PlanPublic;
}
export const foreclosureSalePlan = (f: ForeclosureQuoteTerms, r: RegistryQuoteTerms) => foreclosurePlan({ register_ms: r.term_ms, price: f.price.amount, duty: r.duty.amount, ...(f.credit ? { credit: f.credit.amount } : {}) });
/** Долг, который покупатель вносит по продаже со взысканием: за вычетом зачтённого задатка. */
export const debtDue = (f: ForeclosureQuoteTerms) => f.debt.amount - (f.credit?.amount ?? 0);

/** Котировка банка на платёж: k-й по графику или остаток целиком (rest). */
export interface InstallmentQuoteTerms { credit: string; k: number | 'rest'; amount: Money; deal_key: Did; pay_to: ShieldedAddress }
export interface SalePayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const timingOf = (s: SellerQuoteTerms, r: RegistryQuoteTerms): SaleTiming => ({ register_ms: r.term_ms, handover_ms: s.handover_ms });
/** Строка цены продавцу: цена без погашения залога и без задатка. */
export const sellerPart = (s: SellerQuoteTerms, payoff = 0, loan = 0) => s.price.amount - payoff - loan - (s.earnest?.amount ?? 0);
/** Сколько плательщик блокирует сразу (без задатка — всё) и сколько вносит остатком (с задатком). */
export const restOf = (s: SellerQuoteTerms, r: RegistryQuoteTerms) => s.price.amount - (s.earnest?.amount ?? 0) + r.fee.amount + r.duty.amount;
export function earnestOk(s: SellerQuoteTerms): boolean {
  const e = s.earnest;
  return !e || (Number.isSafeInteger(e.amount) && e.amount > 0 && e.amount < s.price.amount && Number.isSafeInteger(e.counter_ms) && Number.isSafeInteger(e.due_ms) && e.counter_ms > 0 && e.counter_ms < e.due_ms);
}
/**
 * План сделки. С задатком (ADR 0079) — предварительный договор: задаток продавцу в счёт цены, остаток к сроку, встречный
 * задаток продавца; исполнено для продавца — регистрация и передача (или срок передачи без спора); ни по чьей вине —
 * отказ или срок реестра.
 */
export function salePlan(s: SellerQuoteTerms, r: RegistryQuoteTerms, credit = false): PlanPublic {
  if (credit && s.earnest) throw new Error('кредит и задаток в одной сделке — пока нет');
  const t = timingOf(s, r), base = propertyPlan(t, !!s.payoff, credit);
  if (!s.earnest) return base;
  const c = saleConds(t);
  return withEarnest(base as never, { to: 'seller', due_ms: s.earnest.due_ms, counter_ms: s.earnest.counter_ms, rest: restOf(s, r), counter: s.earnest.amount,
    success: { any: [c.done, c.silent] } as never, void: c.off as never }) as unknown as PlanPublic;
}

// ---------- арбитр (обязателен) ----------

export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 500, max: 200_000 };
export function drawArbiter(input: { lists: Did[][]; caps: ArbiterFeeCap[]; fees: Map<Did, number>; seed: string }): { pool: Did[]; pick: Did | null } {
  const pool = commonArbiters(...input.lists);
  const eligible = pool.filter(d => input.fees.has(d) && input.caps.every(c => input.fees.get(d)! <= c.max));
  return { pool, pick: pickArbiter(eligible, input.seed) };
}
export function checkSaleArbiter(offer: Offer, myQuote: Quote, mine: Did[]): number {
  const t = offer.terms as Record<string, Json>, qt = myQuote.terms as unknown as SellerQuoteTerms;
  const fees = new Map<Did, number>();
  for (const q of (t.arbiter_quotes ?? []) as unknown as Quote[]) {
    const v = verifyQuote(q, { to: offer.author });
    if (!v.ok) throw new Error(`котировка арбитра: ${v.errors.join('; ')}`);
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('нужны котировки всех общих арбитров');
  if (!pick) throw new Error('без арбитра не продаём, а подходящего общего нет');
  if (offer.roles.arbiter !== pick) throw new Error('арбитр должен быть выбран жребием среди общих');
  if (!mine.includes(pick)) throw new Error('арбитр не из нашего списка');
  return fees.get(pick)!;
}
