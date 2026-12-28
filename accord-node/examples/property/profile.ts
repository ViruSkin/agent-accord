// Profile property/v0 (accord-protocol/spec/domains/property, ADR 0078): transfer of title — a sale of property whose ownership is
// recorded by a registry (homes, land, cars, boats). The buyer's money is in escrow; the price to the seller and the state fee and charge
// to the registry are paid on the registry's fact registered (the old title document is revoked, the new one is with the buyer);
// a refusal or no registration in time — everything back. The item is passed by on-site handover (ADR 0076). The same for both sides: copies
// in accord-node/examples/property and accord-agent/examples/property.
import { arbiterQuoteFee, hashId, withEarnest, commonArbiters, pickArbiter, verifyQuote, canonicalBytes, toB64u, verifyDocumentPresentation, documentDigest,
  type Did, type Json, type Offer, type Quote, type ArbiterFeeCap, type Credential, type Disclosure, type TrustView } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'property/v0';
/** The title document is the same for all spheres: it also shows the right to let and to host guests. */
export const TITLE_TYPE = 'property.title';
/** Claim in the passport of a registry organization. */
export const REGISTRY_CLAIM = 'title_registry';
/** Title document fields that the owner shows. */
export const TITLE_FIELDS = ['property', 'kind', 'description'];
export type Kind = 'realty' | 'land' | 'vehicle' | 'vessel';
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** Encumbrance: a pledge (on the lender's application) or an arrest (on a court warrant). */
/** Encumbrance: a pledge, an arrest, a foreclosure (on a court warrant the lender may sell — ADR 0083). */
export interface Encumbrance { kind: 'pledge' | 'arrest' | 'foreclosure'; by: Did; note: string; at: string }
/** Registry statement — in the registry's quote: the valid document (digest), the owner's key, encumbrances. */
export interface Statement { property: string; kind: Kind; description: string; owner: Did; title: string; encumbrances: Encumbrance[]; at: string }

/** Terms from the payment lock: registration (from the registry's quote) and handover of the item (from the seller's quote). */
export interface SaleTiming { register_ms: number; handover_ms: number }
/** Plan payout numbers: pledge payoff — only with a bank (ADR 0080), earnest money and counter-earnest — in a preliminary agreement. */
export const LINE = { price: 0, fee: 1, duty: 2, arbiter: 3, payoff: 4 } as const;
/** The bank's fact: the pledge payoff amount is locked on its line — the registry may lift the pledge at registration. */
export const PAYOFF_LOCKED = 'payoff_locked';
/** Payout numbers after the main ones: payoff of the seller's pledge, the buyer's bank credit (ADR 0081), earnest money and counter-earnest. */
export function extraLines(s: { payoff?: unknown }, credit = false) {
  let n = 4;
  const payoff = s.payoff ? n++ : undefined, loan = credit ? n++ : undefined;
  return { payoff, loan, earnest: n, counter: n + 1 };
}
export const earnestLines = (s: { payoff?: unknown }, credit = false) => { const x = extraLines(s, credit); return { earnest: x.earnest, counter: x.counter }; };
/** Deal roles: the seller's bank (lender) and the buyer's bank (creditor) — when needed. */
export const saleRoles = (o: { lender?: boolean; creditor?: boolean }) => ['arbiter', 'buyer', ...(o.creditor ? ['creditor'] : []), ...(o.lender ? ['lender'] : []), 'registry', 'seller'].join(',');
/** Preliminary agreement: earnest money (counts towards the price), term for paying the rest and term for the seller's counter-earnest. */
export interface EarnestOffer { amount: number; due_ms: number; counter_ms: number }

/**
 * Plan. The price goes to the seller when there are registration and handover (or registration, and by the handover deadline the buyer has not opened
 * a dispute); the charge and the state fee go to the registry on registration. Registry refusal or no registration in time — everything back (if the item is already
 * handed over — after the handover deadline, so that the seller has time to open a dispute). The arbiter settles a dispute: amounts price, fee, duty.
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
      // pledge payoff — to the bank, by the same registry fact that lifts the pledge and records the transfer (ADR 0080)
      ...(lender ? [{ to: 'lender', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'payoff' }], release: { any: [registered, ruling] }, cancel: off }] : []),
      // the buyer's bank credit (ADR 0081): part of the price to the seller — as the bank's deposit, on the same conditions as the price
      ...(credit ? [{ to: 'seller', from_deposit: 'creditor', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'loan' }], release: { any: [done, silent, ruling] }, cancel: back }] : []),
    ],
    refund_all: { fact: 'refund', by: 'seller' },
    dispute_event: 'disputed',
    forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' },
  } as PlanPublic;
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));
export const timingOk = (t: SaleTiming) => Number.isSafeInteger(t?.register_ms) && Number.isSafeInteger(t?.handover_ms) && t.register_ms > 0 && t.handover_ms > t.register_ms;

/** Handover act: the object, what is handed over (keys, documents), photos; for a car — mileage. The buyer's meeting is under its hash. */
export interface Act { property: string; items: string[]; photos: string[]; mileage_km?: number; at: string }
export const actHash = (a: Act): string => hashId(a as unknown as Json);

/**
 * The title document shown by the seller: the holder is the seller, signed by a registry (title_registry), for this
 * object. Returns the signing registry and the document digest (to check against the statement).
 */
export function checkTitle(title: unknown, o: { seller: Did; property: string; view: TrustView }): { ok: true; registry: Did; digest: string; fields: Record<string, Json> } | { ok: false; errors: string[] } {
  const t = verifyDocumentPresentation(title, o.seller, o.view);
  if (!t.ok) return { ok: false, errors: t.errors };
  if (t.document.type !== TITLE_TYPE) return { ok: false, errors: ['this is not a title document'] };
  const reg = t.signers.find(s => s.kind === 'organization' && s.claims[REGISTRY_CLAIM] === true);
  if (!reg) return { ok: false, errors: ['the document is not signed by a title registry'] };
  if (t.fields.property !== o.property) return { ok: false, errors: ['the document is for another object'] };
  return { ok: true, registry: reg.did, digest: documentDigest(t.document), fields: t.fields };
}

// ---------- quotes ----------

/** Registry quote: statement, state fee (a share of the price by law) and charge, registration term, what to disclose about the buyer. */
export interface RegistryQuoteTerms {
  statement: Statement; price: Money; fee: Money; duty: Money; term_ms: number; requires: { fields: string[] };
  credential: BundleT; deal_key: Did; pay_to: ShieldedAddress;
}
/** Seller's quote: object, price, handover term, title document, registry, arbiters. */
export interface SellerQuoteTerms {
  property: string; kind: Kind; description: string; price: Money; handover_ms: number;
  title: Json; registry: { did: Did; url: string };
  /** Preliminary agreement with earnest money — if the buyer asked for it and the seller agreed. */
  earnest?: EarnestOffer;
  /** The item is pledged: the bank holding the pledge, the debt is paid off from the price (ADR 0080). */
  payoff?: { lender: Did; url: string };
  /** Seller installments (ADR 0085): part of the price on credit, with the item pledged to the seller, repayment schedule. */
  installments?: { amount: Money; schedule: CreditSchedule };
  credential: BundleT; arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true;
  deal_key: Did; pay_to: ShieldedAddress;
  /** Until when the deal must be open in the network (the first payment): later the object is on sale again. */
  pay_by?: string;
}
/** Bank quote: the pledge payoff amount for this object, the borrower (seller), the bank's passport. */
export interface LenderQuoteTerms { property: string; borrower: Did; payoff: Money; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress }
/**
 * Repayment schedule (ADR 0082): payment k is due at start + (k+1)·period_ms, where start is the time of the registration fact.
 * principal[k] — the part of the debt in the payment, amounts[k] — the whole payment (with interest).
 */
export interface CreditSchedule { period_ms: number; principal: number[]; amounts: number[] }
/** Quote of the buyer's bank: credit for part of the price with this item pledged, the borrower is the buyer (ADR 0081), schedule. */
export interface CreditQuoteTerms { property: string; borrower: Did; amount: Money; schedule: CreditSchedule; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress }
/** Schedule: the debt in equal parts, interest rate_bp per period on the remaining debt. */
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
/** When payment k is due. */
export const installmentDue = (start: number, s: CreditSchedule, k: number) => start + (k + 1) * s.period_ms;
/** Early repayment — the remaining debt without interest. */
export const creditRest = (s: CreditSchedule, paid: number[]) => s.principal.reduce((a, p, k) => a + (paid.includes(k) ? 0 : p), 0);
/** A credit payment is a separate agreement that refers to the purchase deal (spec 05 §Recurring payments): the money goes to the bank at once. */
export function installmentPlan(): PlanPublic {
  return { payer: 'borrower', payouts: [{ to: 'creditor', release: { deadline: { ms: 0 } } }], refund_all: { fact: 'refund', by: 'creditor' } } as PlanPublic;
}
// ---------- foreclosure (ADR 0083) ----------

/** Action of the court warrant to the registry: the lender may sell the item itself. */
export const FORECLOSE = 'foreclose';
/**
 * Quote for a foreclosure sale: the bank sells, the owner is the borrower (by the registry). From the price the debt goes to the bank,
 * the rest — to the former owner at their address from the purchase deal (the registry checks it). The court warrant is in the quote.
 */
export interface ForeclosureQuoteTerms {
  property: string; kind: Kind; description: string; price: Money; debt: Money; owner: Did; owner_pay_to: ShieldedAddress;
  warrant: Json; registry: { did: Did; url: string }; credential: BundleT; deal_key: Did; pay_to: ShieldedAddress;
  /** From an auction: the winner's bid deposit is credited to the debt (ADR 0084) — the debt line and the buyer's deposit are smaller by this amount. */
  credit?: Money;
}
/** Payout numbers of a foreclosure sale. */
export const FLINE = { debt: 0, surplus: 1, fee: 2, duty: 3 } as const;
/**
 * Foreclosure sale plan: at opening the buyer locks the registry charge, the rest (debt to the bank, remainder to the owner,
 * state fee) — as one deposit. "Paid" means the network has proved that the buyer's deposit is at least the price and the state fee: this protects the owner's
 * remainder, although nobody but the owner sees its line. The money moves on registration; refusal or timeout — everything back. The handover
 * of the item is enforcement of the warrant, outside the deal.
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
      // the remainder — to the former owner: the line address is theirs, the key is in keys.owner so that they see the deal
      { to: 'seller', from_deposit: 'buyer', release: got, cancel: off },
      { to: 'registry', release: registered, cancel: off },
      { to: 'registry', from_deposit: 'buyer', release: got, cancel: off },
    ],
    refund_all: { fact: 'refund', by: 'seller' },
  } as PlanPublic;
}
export const foreclosureSalePlan = (f: ForeclosureQuoteTerms, r: RegistryQuoteTerms) => foreclosurePlan({ register_ms: r.term_ms, price: f.price.amount, duty: r.duty.amount, ...(f.credit ? { credit: f.credit.amount } : {}) });
/** The debt the buyer pays in a foreclosure sale: minus the credited bid deposit. */
export const debtDue = (f: ForeclosureQuoteTerms) => f.debt.amount - (f.credit?.amount ?? 0);

/** Bank quote for a payment: number k by the schedule or the whole remaining debt (rest). */
export interface InstallmentQuoteTerms { credit: string; k: number | 'rest'; amount: Money; deal_key: Did; pay_to: ShieldedAddress }
export interface SalePayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const timingOf = (s: SellerQuoteTerms, r: RegistryQuoteTerms): SaleTiming => ({ register_ms: r.term_ms, handover_ms: s.handover_ms });
/** The price line to the seller: the price without the pledge payoff and without the earnest money. */
export const sellerPart = (s: SellerQuoteTerms, payoff = 0, loan = 0) => s.price.amount - payoff - loan - (s.earnest?.amount ?? 0);
/** How much the payer locks at once (without earnest money — everything) and how much they pay as the rest (with earnest money). */
export const restOf = (s: SellerQuoteTerms, r: RegistryQuoteTerms) => s.price.amount - (s.earnest?.amount ?? 0) + r.fee.amount + r.duty.amount;
export function earnestOk(s: SellerQuoteTerms): boolean {
  const e = s.earnest;
  return !e || (Number.isSafeInteger(e.amount) && e.amount > 0 && e.amount < s.price.amount && Number.isSafeInteger(e.counter_ms) && Number.isSafeInteger(e.due_ms) && e.counter_ms > 0 && e.counter_ms < e.due_ms);
}
/**
 * Deal plan. With earnest money (ADR 0079) it is a preliminary agreement: earnest money to the seller towards the price, the rest by a deadline, the seller's
 * counter-earnest; fulfilled for the seller means registration and handover (or the handover deadline without a dispute); nobody's fault means
 * the registry's refusal or timeout.
 */
export function salePlan(s: SellerQuoteTerms, r: RegistryQuoteTerms, credit = false): PlanPublic {
  if (credit && s.earnest) throw new Error('credit and earnest money in one deal are not supported yet');
  const t = timingOf(s, r), base = propertyPlan(t, !!s.payoff, credit);
  if (!s.earnest) return base;
  const c = saleConds(t);
  return withEarnest(base as never, { to: 'seller', due_ms: s.earnest.due_ms, counter_ms: s.earnest.counter_ms, rest: restOf(s, r), counter: s.earnest.amount,
    success: { any: [c.done, c.silent] } as never, void: c.off as never }) as unknown as PlanPublic;
}

// ---------- arbiter (required) ----------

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
    if (!v.ok) throw new Error(`arbiter quote: ${v.errors.join('; ')}`);
    if (fees.has(q.issuer)) throw new Error('two quotes from one arbiter');
    fees.set(q.issuer, arbiterQuoteFee(q));
  }
  const { pool, pick } = drawArbiter({ lists: [qt.arbiters, (t.arbiter_pool ?? []) as Did[]], caps: [qt.arbiter_fee_cap, (t.arbiter_fee_cap ?? DEFAULT_FEE_CAP) as unknown as ArbiterFeeCap], fees, seed: myQuote.id });
  if (pool.some(d => !fees.has(d))) throw new Error('quotes from all common arbiters are required');
  if (!pick) throw new Error('we do not sell without an arbiter, and there is no suitable common one');
  if (offer.roles.arbiter !== pick) throw new Error('the arbiter must be drawn by lot among the common ones');
  if (!mine.includes(pick)) throw new Error('the arbiter is not on our list');
  return fees.get(pick)!;
}
