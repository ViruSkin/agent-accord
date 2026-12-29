// A claim after a deal is closed (spec 06 §Claim, ADR 0138): a small deal of its own in front of the arbiters both sides agreed to in the first deal.
// The other side does not sign it: it has already signed the lot. Its place in the claim is held by its key from the first deal.
import { ARBITER_ROLE, RULING_EVENT, AccordError, actsByKey, canonicalString, offerId, principalsOf, verifyAgreement, verifyOffer, type Agreement, type Did, type Json, type Offer, type Quote, type Sealed } from 'accord-core';
import type { PlanPublic } from './state.ts';
import type { ShieldedAddress } from './wallet.ts';
import { seatOf, type ArbiterSeat } from './seat.ts';

export const CLAIM_PROFILE = 'claim/v1';
/** arbiter → the other side: a claim against it, { deal: the claim, answer_until }. */
export const MT_CLAIM = 'arbiter.claim';
export const CLAIM_PAYOUT = { arbiter: 0, claimant: 1 } as const;
/** The money for the fee goes back if there is no ruling in this time. */
export const CLAIM_TERM_MS = 60 * 86_400_000;

/** What is asked for; sealed for the other side and the arbiters. */
export interface ClaimAsk { amount: number; currency: string; statement: string }
interface Payment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export interface ClaimTerms { /** The first deal, whole. */ deal: Agreement; /** The other side's role in it. */ role: string; ask: Sealed; /** Where the other side answers. */ respondent_url: string | null;
  /** The author is not named in the first deal, but holds the key of a role in it (ADR 0150): their signature by it. */ acting?: string;
  arbiter_quotes: Quote[]; arbiter_urls: Record<Did, string>; payment: Payment }

export function claimPlan(term_ms: number, draw: { role: string; keys: Did[] }): PlanPublic {
  const ruling = { fact: RULING_EVENT, by: ARBITER_ROLE };
  return { payer: 'claimant', dispute_event: 'disputed', draw, payouts: [
    { to: ARBITER_ROLE, release: ruling },
    { to: 'claimant', from_deposit: 'respondent', amount_from: { ...ruling, field: 'claimant' }, release: ruling },
  ], refund_all: { all: [{ deadline: { ms: term_ms } }, { not: ruling }] } } as unknown as PlanPublic;
}

export interface Claim { id: string; offer: Offer; terms: ClaimTerms; claimant: Did; respondent: Did; /** The first deal. */ about: string; seat: ArbiterSeat; term_ms: number }
/** Check a claim: the first deal is signed by both, the arbiters are the ones from it, the other side's key is its key in it. Throws AccordError. */
export function checkClaim(a: unknown): Claim {
  const no = (m: string) => new AccordError('bad_request', `claim: ${m}`), same = (x: unknown, y: unknown) => canonicalString(x ?? null) === canonicalString(y ?? null);
  const v = verifyOffer((a as Agreement | null)?.offer);
  if (!v.ok) throw no(v.errors.join('; '));
  const offer = v.offer, t = offer.terms as unknown as ClaimTerms | null, { claimant, respondent, ...others } = offer.roles;
  if (offer.profile !== CLAIM_PROFILE || !claimant || !respondent || claimant === respondent || Object.keys(others).length || offer.author !== claimant) throw no('roles: claimant (the author) and respondent');
  const d = verifyAgreement(t?.deal);
  if (!d.ok || !d.complete) throw no('the first deal is not signed by all its sides');
  if (d.offer.profile === CLAIM_PROFILE) throw no('a claim about a claim: the ruling is final');
  const first = d.offer.terms as unknown as { arbiter_quotes?: Quote[]; payment?: Payment }, p = t!.payment;
  // the author is a side itself, the principal of one (spec 04 §What the principal is told), or holds the key of its role
  const roles = Object.entries(d.offer.roles), own = roles.filter(([, x]) => x === claimant).map(([r]) => r), acts = principalsOf(t!.deal), named = own.length ? own : roles.filter(([r]) => acts[r] === claimant).map(([r]) => r);
  const mine = named.length || !t!.acting ? named : roles.filter(([r]) => r !== t!.role && actsByKey(first.payment?.keys[r], t!.acting, { deal: d.id, did: claimant })).map(([r]) => r);
  if (!mine.length || mine.some(r => d.offer.roles[r] === respondent) || d.offer.roles[t!.role] !== respondent) throw no('both must be sides of the first deal');
  if (!first.payment?.plan?.draw) throw no('the first deal has no arbiters');
  let seat: ArbiterSeat | null;
  try { seat = seatOf(offer); } catch (e) { throw no((e as Error).message); }
  if (!seat || !same(seat.draw, first.payment.plan.draw) || !same(t!.arbiter_quotes, first.arbiter_quotes)) throw no('the arbiters must be exactly those of the first deal');
  const term_ms = ((p.plan.refund_all as unknown as { all?: { deadline?: { ms?: number } }[] })?.all?.[0]?.deadline?.ms) ?? 0;
  if (!Number.isSafeInteger(term_ms) || term_ms <= 0 || !same(p.plan, claimPlan(term_ms, seat.draw))) throw no('the plan is not the one of a claim');
  if (p.mode !== 'chain-escrow' || p.chain !== first.payment.chain || p.currency !== first.payment.currency) throw no('the network and the currency must be those of the first deal');
  if (Object.keys(p.keys).sort().join() !== 'arbiter,claimant,respondent' || p.keys.respondent !== first.payment.keys[t!.role] || p.pay_to.claimant?.did === undefined) throw no('keys: the other side is named by its key in the first deal');
  // whoever complains, the money goes to whoever paid (ADR 0147)
  const paid = mine.map(r => first.payment!.pay_to?.[r]).filter(Boolean);
  if (paid.length && !paid.some(x => same(x, p.pay_to.claimant))) throw no('pay_to: what is ruled goes to the address in the first deal');
  return { id: offerId(offer), offer, terms: t!, claimant, respondent, about: d.id, seat, term_ms };
}
export const isClaim = (offer: Offer | null | undefined): boolean => offer?.profile === CLAIM_PROFILE;
/** The body of a claim: what the author signs. */
export function claimTerms(o: { deal: Agreement; role: string; ask: Sealed; respondent_url: string | null; key: Did; pay_to: ShieldedAddress; term_ms?: number; acting?: string }): { terms: Json; seat: ArbiterSeat } {
  const first = o.deal.offer.terms as unknown as { arbiter_quotes?: Quote[]; arbiter_urls?: Record<Did, string>; payment?: Payment }, seat = seatOf(o.deal.offer), theirs = first.payment?.keys[o.role];
  if (!seat || !first.payment || !theirs) throw new Error('this deal had no arbiter: nobody can judge a claim about it');
  const p = first.payment, terms: ClaimTerms = { deal: o.deal, role: o.role, ask: o.ask, respondent_url: o.respondent_url, ...(o.acting ? { acting: o.acting } : {}), arbiter_quotes: first.arbiter_quotes!, arbiter_urls: first.arbiter_urls ?? {},
    payment: { mode: 'chain-escrow', chain: p.chain, chain_url: p.chain_url, currency: p.currency, plan: claimPlan(o.term_ms ?? CLAIM_TERM_MS, seat.draw),
      keys: { claimant: o.key, respondent: theirs, arbiter: seat.did }, pay_to: { claimant: o.pay_to, arbiter: seat.pay_to } } };
  return { terms: terms as unknown as Json, seat };
}
