// Profile care/v0 (accord-protocol/spec/domains/care, ADR 0172): a nursery or a nanny. The money for a period is locked at once, and only the days the
// child was really there are paid. The child is taken and given back by a meeting of two devices under an act; it is given only to the parent or to
// whoever holds the parent's power of attorney that is not revoked at that very moment. The network learns nothing of the child or of the people.
// The same for both sides: copies in accord-node/examples/childcare and accord-agent/examples/childcare.
import { canonicalString, hashId, type ArbiterFeeCap, type Did, type HashId, type Json, type MeetingToken, type Offer, type Quote } from 'accord-core';
import { checkLot, type ArbiterRules, type ArbiterSeat, type PlanPublic, type ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'care/v0';
/** Registry claim in the passport of a nursery or a nanny. */
export const CARER_CLAIM = 'childcare_license';
/** The role in a power of attorney: may bring and take the child. */
export const GUARDIAN = 'guardian';
export const PAYOUT = { fee: 0, arbiter: 1 } as const;
export const MT = { come: 'care.come', act: 'care.act' } as const;
export interface Money { amount: number; currency: string }
export interface Day { from: string; to: string }
/** What a day costs: day — the child was there, or was awaited without notice; absent — said in time; late_step — for each late_ms begun after the end of the day. */
export interface Tariff { day: number; absent: number; late_step: number; late_ms: number; max_late: number }
export interface PlanParams { bill_ms: number; claim_ms: number }
export interface CareTerms { days: Day[]; tariff: Tariff; notice_ms: number; currency: string; plan: PlanParams; until: number; credential: Json;
  arbiters: Did[]; arbiter_fee_cap: ArbiterFeeCap; require_arbiter: true; deal_key: Did; pay_to: ShieldedAddress }
/** Sealed for the carer in the agreement: who the child is and what must be known about it. */
export interface Child { name: string; born: string; notes?: string }

export type Kind = 'in' | 'out';
/** The act of a hand-over: who brought or took the child. Its hash is in the signature of that person and in the carer's fact. */
export interface CareAct { kind: Kind; day: number; who: Did; at: string }
export const actHash = (deal: HashId, a: CareAct): string => hashId({ care: { deal, kind: a.kind, day: a.day, who: a.who, at: a.at } });
export interface SignedAct { act: CareAct; token: MeetingToken }

export const limitOf = (t: Pick<CareTerms, 'days' | 'tariff'>) => t.days.length * (Math.max(t.tariff.day, t.tariff.absent) + t.tariff.max_late);

export function carePlan(until: number, p: PlanParams): PlanPublic {
  const disputed = { any: [{ fact: 'disputed', by: 'parent' }, { fact: 'disputed', by: 'carer' }] }, bill = { fact: 'bill', by: 'carer' }, ruling = { fact: 'ruling', by: 'arbiter' };
  const accepted = { all: [bill, { fact: 'accepted', by: 'parent' }, { not: disputed }] }, silent = { all: [bill, { after: { fact: 'bill', by: 'carer', ms: p.claim_ms } }, { not: disputed }] };
  // no bill in time — nothing is owed
  const unbilled = { all: [{ not: bill }, { not: disputed }, { any: [{ time: { at: until + p.bill_ms } }, { all: [{ not: { fact: 'in', by: 'carer' } }, { any: [{ fact: 'cancel', by: 'parent' }, { fact: 'cancel', by: 'carer' }] }] }] }] };
  return { payer: 'parent',
    payouts: [
      { to: 'carer', amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'price' }, { fact: 'bill', by: 'carer', field: 'price' }], release: { any: [accepted, silent, ruling] } },
      { to: 'arbiter', from_deposits: true, release: ruling, cancel: { any: [accepted, silent] } },
    ],
    refund_all: unbilled, dispute_event: 'disputed', forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } } as PlanPublic;
}
/** The facts of the days as they are on the network. */
export interface DayFact { event: string; role: string; at: number; data: { day?: number; about?: string } | null }
/** The bill by the facts: both sides count it the same way. */
export function billOf(t: Pick<CareTerms, 'days' | 'tariff' | 'notice_ms'>, facts: DayFact[]): { total: number; days: { day: number; price: number; why: 'there' | 'absent' | 'awaited' | 'none' }[] } {
  const of = (event: string, role: string, day: number) => facts.find(f => f.event === event && f.role === role && f.data?.day === day);
  const days = t.days.map((d, day) => {
    const came = of('in', 'carer', day), left = of('out', 'carer', day), said = of('absent', 'parent', day), x = t.tariff;
    if (came && left) return { day, why: 'there' as const, price: x.day + Math.min(x.max_late, Math.ceil(Math.max(0, left.at - Date.parse(d.to)) / x.late_ms) * x.late_step) };
    // the child has come and nobody has given it back: the day is not paid until that is cleared up
    if (came) return { day, why: 'none' as const, price: 0 };
    if (said && said.at <= Date.parse(d.from) - t.notice_ms) return { day, why: 'absent' as const, price: x.absent };
    return of('awaited', 'carer', day) ? { day, why: 'awaited' as const, price: x.day } : { day, why: 'none' as const, price: 0 };
  });
  return { days, total: days.reduce((s, d) => s + d.price, 0) };
}
export const same = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);
export interface Payment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
export const DEFAULT_FEE_CAP: ArbiterFeeCap = { bp: 1_000, max: 100_000 };
export function checkArbiter(offer: Offer, myQuote: Quote, mine: Did[]): ArbiterSeat {
  const seat = checkLot(offer, [myQuote.terms as unknown as ArbiterRules], mine, DEFAULT_FEE_CAP);
  if (!seat) throw new Error('we do not work without an arbiter, and there is no suitable common one');
  return seat;
}
