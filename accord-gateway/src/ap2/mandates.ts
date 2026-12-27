// AP2 v0.2: мандаты (Checkout, Payment; открытые и закрытые), ограничения открытых мандатов, квитанции.
// Имена полей и vct — как в спецификации AP2 (ap2-protocol.org, v0.2). Проверка — детерминированный код, без ИИ.

export const VCT = {
  checkout: 'mandate.checkout.1', checkoutOpen: 'mandate.checkout.open.1',
  payment: 'mandate.payment.1', paymentOpen: 'mandate.payment.open.1',
} as const;

/** Способ оплаты шлюза: деньги эмитентов в сети Accord (свой type, точка расширения AP2 «Payment Instrument»). */
export const INSTRUMENT_TYPE = 'accord.money';
export interface PaymentInstrument { id: string; type: string; description?: string }
export interface Merchant { id: string; name: string; website?: string }
export interface Amount { amount: number; currency: string }
export interface Item { id: string; title: string }

/** Оплата, которую сфера просит подтвердить: кому, сколько, за что. Из неё шлюз собирает Checkout и Payment Mandate. */
export interface PaymentRequest {
  payee: Merchant;
  /** Сколько блокируется в эскроу (с залогом, если он есть), целое в минимальных единицах. */
  amount: Amount;
  items: (Item & { quantity: number })[];
}

/** Checkout — объект в духе UCP (id, merchant, line_items, currency, totals); подписывается шлюзом в Checkout JWT. */
export interface Checkout {
  id: string; status: 'ready_for_complete'; currency: string; merchant: Merchant;
  line_items: { id: string; item: Item; quantity: number }[];
  totals: { type: 'total'; amount: number }[];
  links: never[];
}

export function checkoutOf(id: string, p: PaymentRequest): Checkout {
  return { id, status: 'ready_for_complete', currency: p.amount.currency, merchant: p.payee,
    line_items: p.items.map((it, i) => ({ id: `li_${i + 1}`, item: { id: it.id, title: it.title }, quantity: it.quantity })),
    totals: [{ type: 'total', amount: p.amount.amount }], links: [] };
}

export type Constraint = { type: string } & Record<string, unknown>;
export interface OpenCheckoutMandate { vct: typeof VCT.checkoutOpen; constraints: Constraint[]; cnf: { jwk: unknown }; iat?: number; exp?: number }
export interface OpenPaymentMandate {
  vct: typeof VCT.paymentOpen; constraints: Constraint[]; cnf: { jwk: unknown }; iat?: number; exp?: number;
  payee?: Merchant; payment_amount?: Amount; payment_instrument?: PaymentInstrument; execution_date?: string;
}
export interface ClosedCheckoutMandate { vct: typeof VCT.checkout; checkout_jwt: string; checkout_hash: string; iat?: number; exp?: number }
export interface ClosedPaymentMandate {
  vct: typeof VCT.payment; transaction_id: string; payee: Merchant; payment_amount: Amount; payment_instrument: PaymentInstrument;
  execution_date?: string; iat?: number; exp?: number;
}

/** Ограничения, которые шлюз умеет проверять. Неизвестное — отказ unresolved_constraint (AP2: «unknown MUST fail»). */
export const CHECKOUT_CONSTRAINTS = ['checkout.allowed_merchants', 'checkout.line_items'] as const;
export const PAYMENT_CONSTRAINTS = ['payment.amount_range', 'payment.budget', 'payment.allowed_payees', 'payment.allowed_payment_instruments',
  'payment.agent_recurrence', 'payment.execution_date', 'payment.reference'] as const;
const FREQ = ['ON_DEMAND', 'DAILY', 'WEEKLY', 'BIWEEKLY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY'];

/** Ошибка AP2 с кодом для квитанции. */
export class Ap2Error extends Error {
  constructor(readonly code: 'invalid_credential' | 'unresolved_constraint' | 'invalid_mandate' | 'mandates_not_supported', message: string) { super(message); }
}

const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const merchantOk = (m: unknown): m is Merchant => !!m && typeof (m as Merchant).id === 'string' && typeof (m as Merchant).name === 'string';
/** Продавец совпадает: по id, а если id нет — по имени и сайту (как в SDK AP2). */
export const sameMerchant = (a: Partial<Merchant>, b: Partial<Merchant>): boolean =>
  a.id && b.id ? a.id === b.id : !!a.name && !!a.website && a.name === b.name && a.website === b.website;
const sameAmount = (a: Amount, b: Amount) => a.amount === b.amount && a.currency === b.currency;

/** Проверить форму ограничений до подписи открытого мандата: человек подписывает только то, что шлюз потом сможет проверить. */
export function checkConstraints(kind: 'checkout' | 'payment', list: unknown): Constraint[] {
  if (!Array.isArray(list)) throw new Ap2Error('invalid_mandate', 'constraints — не массив');
  const known: readonly string[] = kind === 'checkout' ? CHECKOUT_CONSTRAINTS : PAYMENT_CONSTRAINTS;
  for (const c of list as Constraint[]) {
    if (!c || typeof c.type !== 'string') throw new Ap2Error('invalid_mandate', 'ограничение без type');
    if (!known.includes(c.type)) throw new Ap2Error('unresolved_constraint', `ограничение ${c.type} шлюз не проверяет`);
    const bad = (m: string) => { throw new Ap2Error('invalid_mandate', `${c.type}: ${m}`); };
    switch (c.type) {
      case 'checkout.allowed_merchants': case 'payment.allowed_payees':
        if (!Array.isArray(c.allowed) || !c.allowed.length || !c.allowed.every(merchantOk)) bad('allowed — непустой список { id, name }'); break;
      case 'checkout.line_items':
        if (!Array.isArray(c.items) || !c.items.length || !(c.items as Record<string, unknown>[]).every(r => typeof r.id === 'string' && isInt(r.quantity) && (r.quantity as number) > 0
          && (r.acceptable_items === undefined || (Array.isArray(r.acceptable_items) && (r.acceptable_items as Item[]).every(i => typeof i?.id === 'string'))))) bad('items — список { id, quantity, acceptable_items }'); break;
      case 'payment.amount_range':
        if (typeof c.currency !== 'string' || (c.max !== undefined && !isInt(c.max)) || (c.min !== undefined && !isInt(c.min)) || c.max === undefined) bad('нужны currency и max (целое, минимальные единицы)'); break;
      case 'payment.budget':
        if (typeof c.currency !== 'string' || typeof c.max !== 'number' || !(c.max > 0)) bad('нужны currency и max (в основных единицах, как в AP2)'); break;
      case 'payment.allowed_payment_instruments':
        if (!Array.isArray(c.allowed) || !(c.allowed as PaymentInstrument[]).every(i => typeof i?.id === 'string')) bad('allowed — список { id, type }'); break;
      case 'payment.agent_recurrence':
        if (!FREQ.includes(String(c.frequency)) || (c.max_occurrences !== undefined && !(isInt(c.max_occurrences) && (c.max_occurrences as number) > 0))) bad('frequency из списка AP2, max_occurrences — целое'); break;
      case 'payment.execution_date':
        if ((c.not_before !== undefined && typeof c.not_before !== 'string') || (c.not_after !== undefined && typeof c.not_after !== 'string')) bad('not_before / not_after — даты ISO 8601'); break;
      case 'payment.reference':
        if (typeof c.conditional_transaction_id !== 'string') bad('нужен conditional_transaction_id'); break;
    }
  }
  const types = (list as Constraint[]).map(c => c.type);
  // AP2: повторяющиеся платежи — только вместе с потолком суммы и бюджетом
  if (types.includes('payment.agent_recurrence') && !(types.includes('payment.amount_range') && types.includes('payment.budget')))
    throw new Ap2Error('invalid_mandate', 'payment.agent_recurrence требует payment.amount_range и payment.budget');
  return list as Constraint[];
}

/** Позиции заказа подходят под требования: распределение количеств — поток в двудольном графе (как max-flow в SDK AP2). */
function lineItemsFit(cart: Checkout['line_items'], reqs: { id: string; quantity: number; acceptable_items?: Item[] }[]): string[] {
  const qty = new Map<string, number>();
  for (const li of cart) qty.set(li.item.id, (qty.get(li.item.id) ?? 0) + li.quantity);
  const skus = [...qty.keys()];
  const ok = (sku: string, j: number) => !reqs[j]!.acceptable_items?.length || reqs[j]!.acceptable_items!.some(i => i.id === sku);
  const lost = skus.filter(s => !reqs.some((_, j) => ok(s, j)));
  if (lost.length) return lost.map(s => `позиция ${s} не разрешена мандатом`);
  // остаточная сеть: исток → sku (qty) → требование (∞) → сток (quantity)
  const S = 0, n = skus.length, m = reqs.length, T = n + m + 1, N = T + 1;
  const cap = Array.from({ length: N }, () => new Array<number>(N).fill(0));
  skus.forEach((s, i) => { cap[S]![i + 1] = qty.get(s)!; reqs.forEach((_, j) => { if (ok(s, j)) cap[i + 1]![n + 1 + j] = Number.MAX_SAFE_INTEGER; }); });
  reqs.forEach((r, j) => { cap[n + 1 + j]![T] = r.quantity; });
  let flow = 0;
  for (;;) {
    const prev = new Array<number>(N).fill(-1); prev[S] = S;
    const q = [S];
    while (q.length && prev[T] === -1) { const u = q.shift()!; for (let v = 0; v < N; v++) if (prev[v] === -1 && cap[u]![v]! > 0) { prev[v] = u; q.push(v); } }
    if (prev[T] === -1) break;
    let f = Number.MAX_SAFE_INTEGER;
    for (let v = T; v !== S; v = prev[v]!) f = Math.min(f, cap[prev[v]!]![v]!);
    for (let v = T; v !== S; v = prev[v]!) { cap[prev[v]!]![v]! -= f; cap[v]![prev[v]!]! += f; }
    flow += f;
  }
  const want = [...qty.values()].reduce((a, b) => a + b, 0);
  return flow === want ? [] : [`количества не укладываются в мандат: разрешено распределить ${flow} из ${want}`];
}

/** Нарушения ограничений открытого Checkout Mandate для заказа. */
export function checkCheckout(open: OpenCheckoutMandate, checkout: Checkout): string[] {
  const v: string[] = [];
  for (const c of open.constraints) {
    if (c.type === 'checkout.allowed_merchants') { if (!(c.allowed as Merchant[]).some(a => sameMerchant(a, checkout.merchant))) v.push(`продавец ${checkout.merchant.name} не в списке мандата`); }
    else if (c.type === 'checkout.line_items') v.push(...lineItemsFit(checkout.line_items, c.items as never));
    else v.push(`неизвестное ограничение ${c.type}`);
  }
  return v;
}

/** Сколько уже списано по открытому Payment Mandate (учёт шлюза); last_at — когда был последний платёж (для частоты). */
export interface MandateUsage { total_amount: number; total_uses: number; last_at?: string | null; prev_at?: string | null }

/** Период повтора AP2 в днях или месяцах; ON_DEMAND — без ограничения частоты. */
const PERIOD: Record<string, { days?: number; months?: number }> = { DAILY: { days: 1 }, WEEKLY: { days: 7 }, BIWEEKLY: { days: 14 }, MONTHLY: { months: 1 }, QUARTERLY: { months: 3 }, ANNUALLY: { months: 12 } };
/**
 * Самая ранняя календарная дата (UTC, YYYY-MM-DD) следующего платежа после платежа в last. По датам, а не по
 * миллисекундам: аренду за месяц можно платить в тот же день следующего месяца в любое время суток. 31 января + месяц —
 * последний день февраля.
 */
export function nextAllowedDate(last: string, frequency: string): string | null {
  const p = PERIOD[frequency];
  if (!p) return null;
  const d = new Date(last);
  if (p.days) return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + p.days)).toISOString().slice(0, 10);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + p.months!;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay))).toISOString().slice(0, 10);
}

/** Нарушения: заданные заранее поля открытого Payment Mandate неизменны в закрытом, ограничения выполнены. */
export function checkPayment(open: OpenPaymentMandate, closed: ClosedPaymentMandate, usage: MandateUsage, openCheckoutRef: string | null, now: Date = new Date()): string[] {
  const v: string[] = [];
  if (open.payee && !sameMerchant(open.payee, closed.payee)) v.push('получатель не тот, что задан в мандате');
  if (open.payment_amount && !sameAmount(open.payment_amount, closed.payment_amount)) v.push('сумма не та, что задана в мандате');
  if (open.payment_instrument && open.payment_instrument.id !== closed.payment_instrument.id) v.push('способ оплаты не тот, что задан в мандате');
  if (open.execution_date !== undefined && open.execution_date !== closed.execution_date) v.push('дата исполнения не та, что задана в мандате');
  const a = closed.payment_amount;
  for (const c of open.constraints) {
    switch (c.type) {
      case 'payment.amount_range':
        if (a.currency !== c.currency) v.push(`валюта ${a.currency}, а в мандате ${String(c.currency)}`);
        if (c.min !== undefined && a.amount < (c.min as number)) v.push(`сумма ${a.amount} меньше ${String(c.min)}`);
        if (c.max !== undefined && a.amount > (c.max as number)) v.push(`сумма ${a.amount} больше ${String(c.max)}`);
        break;
      case 'payment.budget': {
        if (a.currency !== c.currency) { v.push(`валюта бюджета ${String(c.currency)}, а платёж в ${a.currency}`); break; }
        const limit = Math.round((c.max as number) * 100), total = usage.total_amount + a.amount;
        if (total > limit) v.push(`бюджет: всего ${total} больше ${limit} (уже потрачено ${usage.total_amount})`);
        break;
      }
      case 'payment.allowed_payees': if (!(c.allowed as Merchant[]).some(m => sameMerchant(m, closed.payee))) v.push(`получатель ${closed.payee.name} не в списке мандата`); break;
      case 'payment.allowed_payment_instruments': if (!(c.allowed as PaymentInstrument[]).some(i => i.id === closed.payment_instrument.id)) v.push('способ оплаты не разрешён мандатом'); break;
      case 'payment.agent_recurrence': {
        if (c.max_occurrences !== undefined && usage.total_uses >= (c.max_occurrences as number)) v.push(`мандат уже использован ${usage.total_uses} раз из ${String(c.max_occurrences)}`);
        const next = usage.last_at ? nextAllowedDate(usage.last_at, String(c.frequency)) : null;
        if (next && now.toISOString().slice(0, 10) < next) v.push(`частота ${String(c.frequency)}: следующий платёж не раньше ${next}`);
        break;
      }
      case 'payment.execution_date': {
        const d = closed.execution_date;
        if (d && c.not_before && d < (c.not_before as string)) v.push('дата исполнения раньше разрешённой');
        if (d && c.not_after && d > (c.not_after as string)) v.push('дата исполнения позже разрешённой');
        break;
      }
      case 'payment.reference': if (openCheckoutRef !== c.conditional_transaction_id) v.push('мандат оплаты выдан под другой мандат заказа'); break;
      default: v.push(`неизвестное ограничение ${c.type}`);
    }
  }
  return v;
}

/** Повторяемый мандат: с agent_recurrence — несколько платежей в пределах бюджета; без него — один (AP2 §Autonomous). */
export const reusable = (open: OpenPaymentMandate): boolean => open.constraints.some(c => c.type === 'payment.agent_recurrence');

/** Человеку — словами: что разрешает открытый мандат. */
export function describeOpen(co: OpenCheckoutMandate, po: OpenPaymentMandate): string[] {
  const money = (x: number, cur: string) => `${x / 100} ${cur}`;
  const out: string[] = [];
  for (const c of co.constraints) {
    if (c.type === 'checkout.allowed_merchants') out.push(`только у: ${(c.allowed as Merchant[]).map(m => m.name).join(', ')}`);
    if (c.type === 'checkout.line_items') out.push(`только позиции: ${(c.items as { quantity: number; acceptable_items?: Item[] }[]).map(r => `${r.acceptable_items?.length ? r.acceptable_items.map(i => i.title ?? i.id).join(' или ') : 'любая'} × ${r.quantity}`).join('; ')}`);
  }
  for (const c of po.constraints) {
    if (c.type === 'payment.amount_range') out.push(`за раз не больше ${money(c.max as number, String(c.currency))}${c.min ? `, не меньше ${money(c.min as number, String(c.currency))}` : ''}`);
    if (c.type === 'payment.budget') out.push(`всего не больше ${String(c.max)} ${String(c.currency)}`);
    if (c.type === 'payment.allowed_payees') out.push(`платить только: ${(c.allowed as Merchant[]).map(m => m.name).join(', ')}`);
    if (c.type === 'payment.allowed_payment_instruments') out.push(`способ оплаты только: ${((c.allowed ?? []) as { type?: string; description?: string; id?: string }[]).map(i => i.description ?? i.type ?? i.id).join(', ')}`);
    if (c.type === 'payment.agent_recurrence') out.push(`повторять: ${String(c.frequency)}${c.max_occurrences ? `, не больше ${String(c.max_occurrences)} раз` : ''}`);
    if (c.type === 'payment.execution_date') out.push(`платить ${c.not_before ? `с ${String(c.not_before)} ` : ''}${c.not_after ? `до ${String(c.not_after)}` : ''}`);
  }
  if (!reusable(po)) out.push('один раз');
  return out;
}
