// AP2 v0.2: mandates (Checkout, Payment; open and closed), constraints of open mandates, receipts.
// Field names and vct are as in the AP2 specification (ap2-protocol.org, v0.2). Checks are deterministic code, without AI.

export const VCT = {
  checkout: 'mandate.checkout.1', checkoutOpen: 'mandate.checkout.open.1',
  payment: 'mandate.payment.1', paymentOpen: 'mandate.payment.open.1',
} as const;

/** The gateway's payment method: issuers' money on the Accord network (our own type, the AP2 "Payment Instrument" extension point). */
export const INSTRUMENT_TYPE = 'accord.money';
export interface PaymentInstrument { id: string; type: string; description?: string }
export interface Merchant { id: string; name: string; website?: string }
export interface Amount { amount: number; currency: string }
export interface Item { id: string; title: string }

/** A payment a sphere asks to confirm: to whom, how much, for what. The gateway builds the Checkout and Payment Mandate from it. */
export interface PaymentRequest {
  payee: Merchant;
  /** How much is locked in escrow (with the deposit, if any), an integer in minor units. */
  amount: Amount;
  items: (Item & { quantity: number })[];
}

/** Checkout — an object in the spirit of UCP (id, merchant, line_items, currency, totals); the gateway signs it as a Checkout JWT. */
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

/** Constraints the gateway can check. An unknown one is refused with unresolved_constraint (AP2: "unknown MUST fail"). */
export const CHECKOUT_CONSTRAINTS = ['checkout.allowed_merchants', 'checkout.line_items'] as const;
export const PAYMENT_CONSTRAINTS = ['payment.amount_range', 'payment.budget', 'payment.allowed_payees', 'payment.allowed_payment_instruments',
  'payment.agent_recurrence', 'payment.execution_date', 'payment.reference'] as const;
const FREQ = ['ON_DEMAND', 'DAILY', 'WEEKLY', 'BIWEEKLY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY'];

/** An AP2 error with a code for the receipt. */
export class Ap2Error extends Error {
  constructor(readonly code: 'invalid_credential' | 'unresolved_constraint' | 'invalid_mandate' | 'mandates_not_supported', message: string) { super(message); }
}

const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const merchantOk = (m: unknown): m is Merchant => !!m && typeof (m as Merchant).id === 'string' && (m as Merchant).id !== '' && typeof (m as Merchant).name === 'string';
/** The merchant matches: by id, and if there is no id, by name and website (as in the AP2 SDK). */
export const sameMerchant = (a: Partial<Merchant>, b: Partial<Merchant>): boolean =>
  a.id && b.id ? a.id === b.id : !!a.name && !!a.website && a.name === b.name && a.website === b.website;
const sameAmount = (a: Amount, b: Amount) => a.amount === b.amount && a.currency === b.currency;

/** Check the form of the constraints before an open mandate is signed: the person signs only what the gateway will be able to check later. */
export function checkConstraints(kind: 'checkout' | 'payment', list: unknown): Constraint[] {
  if (!Array.isArray(list)) throw new Ap2Error('invalid_mandate', 'constraints is not an array');
  const known: readonly string[] = kind === 'checkout' ? CHECKOUT_CONSTRAINTS : PAYMENT_CONSTRAINTS;
  for (const c of list as Constraint[]) {
    if (!c || typeof c.type !== 'string') throw new Ap2Error('invalid_mandate', 'a constraint without a type');
    if (!known.includes(c.type)) throw new Ap2Error('unresolved_constraint', `constraint ${c.type}: the gateway does not check it`);
    const bad = (m: string) => { throw new Ap2Error('invalid_mandate', `${c.type}: ${m}`); };
    switch (c.type) {
      case 'checkout.allowed_merchants': case 'payment.allowed_payees':
        if (!Array.isArray(c.allowed) || !c.allowed.length || !c.allowed.every(merchantOk)) bad('allowed must be a non-empty list of { id, name }'); break;
      case 'checkout.line_items':
        if (!Array.isArray(c.items) || !c.items.length || !(c.items as Record<string, unknown>[]).every(r => typeof r.id === 'string' && isInt(r.quantity) && (r.quantity as number) > 0
          && (r.acceptable_items === undefined || (Array.isArray(r.acceptable_items) && (r.acceptable_items as Item[]).every(i => typeof i?.id === 'string'))))) bad('items must be a list of { id, quantity, acceptable_items }'); break;
      case 'payment.amount_range':
        if (typeof c.currency !== 'string' || (c.max !== undefined && !isInt(c.max)) || (c.min !== undefined && !isInt(c.min)) || c.max === undefined) bad('currency and max are required (an integer, minor units)'); break;
      case 'payment.budget':
        if (typeof c.currency !== 'string' || typeof c.max !== 'number' || !(c.max > 0)) bad('currency and max are required (in major units, as in AP2)'); break;
      case 'payment.allowed_payment_instruments':
        if (!Array.isArray(c.allowed) || !(c.allowed as PaymentInstrument[]).every(i => typeof i?.id === 'string')) bad('allowed must be a list of { id, type }'); break;
      case 'payment.agent_recurrence':
        if (!FREQ.includes(String(c.frequency)) || (c.max_occurrences !== undefined && !(isInt(c.max_occurrences) && (c.max_occurrences as number) > 0))) bad('frequency must be from the AP2 list, max_occurrences an integer'); break;
      case 'payment.execution_date':
        if ((c.not_before !== undefined && typeof c.not_before !== 'string') || (c.not_after !== undefined && typeof c.not_after !== 'string')) bad('not_before / not_after must be ISO 8601 dates'); break;
      case 'payment.reference':
        if (typeof c.conditional_transaction_id !== 'string') bad('conditional_transaction_id is required'); break;
    }
  }
  const types = (list as Constraint[]).map(c => c.type);
  // AP2: recurring payments only together with an amount cap and a budget
  if (types.includes('payment.agent_recurrence') && !(types.includes('payment.amount_range') && types.includes('payment.budget')))
    throw new Ap2Error('invalid_mandate', 'payment.agent_recurrence requires payment.amount_range and payment.budget');
  return list as Constraint[];
}

/** The order's items fit the requirements: distributing the quantities is a flow in a bipartite graph (like max-flow in the AP2 SDK). */
function lineItemsFit(cart: Checkout['line_items'], reqs: { id: string; quantity: number; acceptable_items?: Item[] }[]): string[] {
  const qty = new Map<string, number>();
  for (const li of cart) qty.set(li.item.id, (qty.get(li.item.id) ?? 0) + li.quantity);
  const skus = [...qty.keys()];
  const ok = (sku: string, j: number) => !reqs[j]!.acceptable_items?.length || reqs[j]!.acceptable_items!.some(i => i.id === sku);
  const lost = skus.filter(s => !reqs.some((_, j) => ok(s, j)));
  if (lost.length) return lost.map(s => `item ${s} is not allowed by the mandate`);
  // residual network: source → sku (qty) → requirement (∞) → sink (quantity)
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
  return flow === want ? [] : [`the quantities do not fit the mandate: allowed to allocate ${flow} of ${want}`];
}

/** Violations of an open Checkout Mandate's constraints for an order. */
export function checkCheckout(open: OpenCheckoutMandate, checkout: Checkout): string[] {
  const v: string[] = [];
  for (const c of open.constraints) {
    if (c.type === 'checkout.allowed_merchants') { if (!(c.allowed as Merchant[]).some(a => sameMerchant(a, checkout.merchant))) v.push(`merchant ${checkout.merchant.name} is not in the mandate's list`); }
    else if (c.type === 'checkout.line_items') v.push(...lineItemsFit(checkout.line_items, c.items as never));
    else v.push(`unknown constraint ${c.type}`);
  }
  return v;
}

/**
 * How much has already been charged under an open Payment Mandate (kept by the gateway); last_at — when the last completed payment was,
 * in_flight — payments whose outcome is not known yet (payment number → time): each is released on its own if it fails.
 */
export interface MandateUsage { total_amount: number; total_uses: number; last_at?: string | null; in_flight?: Record<string, string> }
/** The last payment for the frequency: payments in progress count too. */
export const lastUse = (u: MandateUsage): string | null => [u.last_at, ...Object.values(u.in_flight ?? {})].reduce<string | null>((m, t) => t && (!m || t > m) ? t : m, null);

/** An AP2 recurrence period in days or months; ON_DEMAND — no frequency limit. */
const PERIOD: Record<string, { days?: number; months?: number }> = { DAILY: { days: 1 }, WEEKLY: { days: 7 }, BIWEEKLY: { days: 14 }, MONTHLY: { months: 1 }, QUARTERLY: { months: 3 }, ANNUALLY: { months: 12 } };
/**
 * The earliest calendar date (UTC, YYYY-MM-DD) of the next payment after a payment at last. By dates, not by
 * milliseconds: a monthly rent can be paid on the same day of the next month at any time of day. 31 January + a month is
 * the last day of February.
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

/** Violations: the fields preset in an open Payment Mandate are unchanged in the closed one, the constraints are met. */
export function checkPayment(open: OpenPaymentMandate, closed: ClosedPaymentMandate, usage: MandateUsage, openCheckoutRef: string | null, now: Date = new Date()): string[] {
  const v: string[] = [];
  if (open.payee && !sameMerchant(open.payee, closed.payee)) v.push('the payee is not the one set in the mandate');
  if (open.payment_amount && !sameAmount(open.payment_amount, closed.payment_amount)) v.push('the amount is not the one set in the mandate');
  if (open.payment_instrument && open.payment_instrument.id !== closed.payment_instrument.id) v.push('the payment method is not the one set in the mandate');
  if (open.execution_date !== undefined && open.execution_date !== closed.execution_date) v.push('the execution date is not the one set in the mandate');
  const a = closed.payment_amount;
  for (const c of open.constraints) {
    switch (c.type) {
      case 'payment.amount_range':
        if (a.currency !== c.currency) v.push(`currency ${a.currency}, but the mandate has ${String(c.currency)}`);
        if (c.min !== undefined && a.amount < (c.min as number)) v.push(`amount ${a.amount} is less than ${String(c.min)}`);
        if (c.max !== undefined && a.amount > (c.max as number)) v.push(`amount ${a.amount} is more than ${String(c.max)}`);
        break;
      case 'payment.budget': {
        if (a.currency !== c.currency) { v.push(`budget currency ${String(c.currency)}, but the payment is in ${a.currency}`); break; }
        const limit = Math.round((c.max as number) * 100), total = usage.total_amount + a.amount;
        if (total > limit) v.push(`budget: total ${total} is more than ${limit} (already spent ${usage.total_amount})`);
        break;
      }
      case 'payment.allowed_payees': if (!(c.allowed as Merchant[]).some(m => sameMerchant(m, closed.payee))) v.push(`payee ${closed.payee.name} is not in the mandate's list`); break;
      case 'payment.allowed_payment_instruments': if (!(c.allowed as PaymentInstrument[]).some(i => i.id === closed.payment_instrument.id)) v.push('the payment method is not allowed by the mandate'); break;
      case 'payment.agent_recurrence': {
        if (c.max_occurrences !== undefined && usage.total_uses >= (c.max_occurrences as number)) v.push(`the mandate has already been used ${usage.total_uses} times out of ${String(c.max_occurrences)}`);
        const last = lastUse(usage), next = last ? nextAllowedDate(last, String(c.frequency)) : null;
        if (next && now.toISOString().slice(0, 10) < next) v.push(`frequency ${String(c.frequency)}: the next payment not before ${next}`);
        break;
      }
      case 'payment.execution_date': {
        const d = closed.execution_date;
        if (d && c.not_before && d < (c.not_before as string)) v.push('the execution date is earlier than allowed');
        if (d && c.not_after && d > (c.not_after as string)) v.push('the execution date is later than allowed');
        break;
      }
      case 'payment.reference': if (openCheckoutRef !== c.conditional_transaction_id) v.push('the payment mandate was issued for a different checkout mandate'); break;
      default: v.push(`unknown constraint ${c.type}`);
    }
  }
  return v;
}

/** A reusable mandate: with agent_recurrence — several payments within the budget; without it — one (AP2 §Autonomous). */
export const reusable = (open: OpenPaymentMandate): boolean => open.constraints.some(c => c.type === 'payment.agent_recurrence');

/**
 * For the person, in words: what an open mandate allows. who — how to name a merchant: the match is by id, and the name in the mandate comes
 * from the AI, so it alone must not be shown.
 */
export function describeOpen(co: OpenCheckoutMandate, po: OpenPaymentMandate, who: (m: Merchant) => string): string[] {
  const money = (x: number, cur: string) => `${x / 100} ${cur}`;
  const out: string[] = [];
  for (const c of co.constraints) {
    if (c.type === 'checkout.allowed_merchants') out.push(`only from: ${(c.allowed as Merchant[]).map(who).join(', ')}`);
    if (c.type === 'checkout.line_items') out.push(`only these items: ${(c.items as { quantity: number; acceptable_items?: Item[] }[]).map(r => `${r.acceptable_items?.length ? r.acceptable_items.map(i => i.title ?? i.id).join(' or ') : 'any'} × ${r.quantity}`).join('; ')}`);
  }
  for (const c of po.constraints) {
    if (c.type === 'payment.amount_range') out.push(`per payment: at most ${money(c.max as number, String(c.currency))}${c.min ? `, at least ${money(c.min as number, String(c.currency))}` : ''}`);
    if (c.type === 'payment.budget') out.push(`in total at most ${String(c.max)} ${String(c.currency)}`);
    if (c.type === 'payment.allowed_payees') out.push(`pay only: ${(c.allowed as Merchant[]).map(who).join(', ')}`);
    if (c.type === 'payment.allowed_payment_instruments') out.push(`payment method only: ${((c.allowed ?? []) as { type?: string; description?: string; id?: string }[]).map(i => i.description ?? i.type ?? i.id).join(', ')}`);
    if (c.type === 'payment.agent_recurrence') out.push(`repeat: ${String(c.frequency)}${c.max_occurrences ? `, at most ${String(c.max_occurrences)} times` : ''}`);
    if (c.type === 'payment.execution_date') out.push(`pay ${c.not_before ? `from ${String(c.not_before)} ` : ''}${c.not_after ? `until ${String(c.not_after)}` : ''}`);
  }
  if (!reusable(po)) out.push('once');
  return out;
}
