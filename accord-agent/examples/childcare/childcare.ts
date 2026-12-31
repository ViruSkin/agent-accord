// A nursery or a nanny at the parent's agent (profile care/v0, ADR 0172): the license, the places and the price; whom the child is given to — by a power
// of attorney that can be taken back at once; every hand-over is checked at that very moment, and the bill is counted by the facts of the days.
import { answerMeeting, createEnvelope, meetingErrors, presentPower, request, seal, seatParts, verifyCredentialBundle, withSeat, type Did, type DocumentPresentation, type HashId, type Json, type MeetingToken, type PowerFields, type ProximityLink, type Quote } from 'accord-core';
import { sameJson } from 'accord-core';
import { documentRevocation, gatherLot, type ArbiterSeat, type DealEvent, type LotTerms, type TrustedArbiters } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { CARER_CLAIM, DEFAULT_FEE_CAP, GUARDIAN, MT, PAYOUT, PROFILE, actHash, billOf, carePlan, limitOf, type CareAct, type CareTerms, type Child, type Day, type DayFact, type Kind, type Payment, type SignedAct } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Place { did: Did; url: string }
export interface CheckedCare { carer: Place; quote: Quote; terms: CareTerms; seat: ArbiterSeat; lot: LotTerms }

export async function quoteCare(agent: Agent, carer: Place, o: { days: Day[]; max: number; currency: string; arbiters: TrustedArbiters }): Promise<CheckedCare> {
  const quote = await agent.deals.requestQuote(carer.did, carer.url, { days: o.days } as unknown as Json), t = quote.terms as unknown as CareTerms, x = t.tariff;
  const v = verifyCredentialBundle(t.credential, carer.did, (await agent.trust()).view);
  if (!v.ok || v.claims[CARER_CLAIM] !== true) throw new Error('there is no license to look after children');
  if (!sameJson(t.days, o.days) || t.currency !== o.currency || t.until !== Date.parse(o.days.at(-1)!.to)) throw new Error('the quote is not for these days');
  if (![x.day, x.absent, x.late_step, x.max_late, t.notice_ms, t.plan.bill_ms, t.plan.claim_ms].every(n => Number.isSafeInteger(n) && n >= 0) || x.late_ms < 1 || x.absent > x.day) throw new Error('the prices are not acceptable');
  if (limitOf(t) > o.max) throw new Error(`up to ${limitOf(t)} would be locked, more than ${o.max}`);
  const { seat, terms: lot } = await gatherLot(agent.deals, PROFILE, { amount: limitOf(t), currency: t.currency }, o.arbiters, [t], DEFAULT_FEE_CAP);
  if (!seat) throw new Error('no common arbiter has a suitable fee');
  return { carer, quote, terms: t, seat, lot };
}
/** The contract for the period: the most it may cost is locked, only what the days have cost is paid. */
export async function enroll(agent: Agent, c: CheckedCare, o: { chain: ChainRef; child: Child }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const t = c.terms, ref = `care:${c.quote.id}`, seat = seatParts(c.seat);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { parent: agent.did, carer: c.carer.did }, quotes: [c.quote], urls: { [c.carer.did]: c.carer.url },
    terms: { ...c.lot, child: await seal(o.child as unknown as Json, [c.carer.did, agent.did]), payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.currency, plan: withSeat(carePlan(t.until, t.plan), c.seat),
      keys: { parent: agent.dealKey(ref), carer: t.deal_key, ...seat.keys }, pay_to: { parent: agent.payTo(), carer: t.pay_to, ...seat.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(`the child was not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: limitOf(t), to: t.pay_to }]);
  if (!f.ok) throw new Error(`the money was not locked: ${f.error}`);
  return res.id;
}

/** What somebody needs to bring or take the child: the deal, the carer and the power. The parent needs no power. */
export interface Pass { deal: HashId; carer: Did; url: string; carer_key: Did; power?: DocumentPresentation }
const offerOf = (agent: Agent, id: HashId) => agent.deals.agreement(id)!.offer;
const termsOf = (agent: Agent, id: HashId) => offerOf(agent, id).quotes[0]!.terms as unknown as CareTerms;
const myPass = (agent: Agent, id: HashId): Pass => { const o = offerOf(agent, id); return { deal: id, carer: o.roles.carer!, url: agent.deals.urlOf(id, o.roles.carer!)!, carer_key: (o.terms as unknown as { payment: Payment }).payment.keys.carer! }; };
/** Allow a person to bring and take the child until a term. Take it back: agent.revokePower(id) — from that moment the child is not given. */
export function allow(agent: Agent, deal: HashId, person: Did, ttlMs: number): { id: string; pass: Pass } {
  const h = agent.grantPower(person, { profiles: ['care'], roles: [GUARDIAN] }, { ttlMs });
  return { id: h.document.id, pass: { ...myPass(agent, deal), power: presentPower(h) } };
}

/** At the door, on the device of whoever has come: say who we are, then confirm the meeting for exactly this act. */
export async function comeFor(agent: Agent, whose: HashId | Pass, kind: Kind, link: ProximityLink): Promise<MeetingToken | null> {
  const p = typeof whose === 'string' ? myPass(agent, whose) : whose;
  const res = await request(agent.reach(p.carer, p.url, p.deal), agent.keys, createEnvelope(agent.keys, { to: p.carer, type: MT.come, body: { agreement: p.deal, kind, ...(p.power ? { power: p.power as unknown as Json } : {}) } }), MT.come);
  const act = (res.body as unknown as { act: CareAct }).act;
  if (act.who !== agent.did || act.kind !== kind) throw new Error('this is not our act');
  return answerMeeting(link, { deals: [{ escrow: p.deal, role: GUARDIAN, key: agent.keys, peers: { carer: p.carer_key } }], confirm: r => r.about === actHash(p.deal, act) });
}
/** The child stays at home on this day: said in time, it costs less. */
export async function sayAbsent(agent: Agent, id: HashId, day: number) {
  const r = await agent.deals.fact(id, 'absent', { day }, 'parent');
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}
const factsOf = (agent: Agent, id: HashId): DayFact[] => (agent.party!.deal(id)?.facts ?? []).map(f => ({ event: f.event, role: f.role, at: Date.parse(f.at), data: f.data as DayFact['data'] }));
export const billFor = (agent: Agent, id: HashId) => billOf(termsOf(agent, id), factsOf(agent, id));

/** Who has signed this act, and whether we have allowed it; the reason, if not. */
async function checkAct(agent: Agent, id: HashId, about: string): Promise<{ act: CareAct; bad: string | null }> {
  const p = myPass(agent, id), res = await request(agent.reach(p.carer, p.url, id), agent.keys, createEnvelope(agent.keys, { to: p.carer, type: MT.act, body: { agreement: id, about } }), MT.act);
  const s = (res.body as unknown as { signed: SignedAct | null }).signed;
  if (!s || actHash(id, s.act) !== about) throw new Error('the carer does not show who has come');
  const errs = meetingErrors(s.token, { key: s.act.who, escrow: id, now: Date.now(), about, peer: p.carer_key });
  if (errs.length || s.token.role !== GUARDIAN) return { act: s.act, bad: 'the hand-over is not signed by the person it names' };
  if (s.act.who === agent.did) return { act: s.act, bad: null };
  for (const h of agent.powersGranted()) {
    const f = Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as unknown as PowerFields;
    if (h.document.holder !== s.act.who || !f.roles.includes(GUARDIAN)) continue;
    const gone = await documentRevocation(agent.party!.client, h.document);
    if (!gone) return { act: s.act, bad: null };
  }
  return { act: s.act, bad: 'we have not allowed this person' };
}
export interface CareNews { id: HashId; kind: 'in' | 'out' | 'alarm' | 'awaited' | 'paid' | 'overcharge'; day?: number; who?: Did; text: string }
/**
 * Watch by network events: who has brought and taken the child — a stranger is an alarm at that very moment; the right bill is accepted at once, a wrong
 * one is disputed.
 */
export function watchCare(agent: Agent, id: HashId, tell: (n: CareNews) => void): () => void {
  return agent.onDeals((e: DealEvent) => {
    if (e.escrow !== id || e.kind !== 'fact') return;
    const f = e.change.fact as unknown as { event: string; role: string; data: { day?: number; about?: string; price?: string } }, day = f.data?.day;
    if (f.role !== 'carer') return;
    if (f.event === 'in' || f.event === 'out') {
      const kind = f.event;
      void checkAct(agent, id, String(f.data.about)).then(x => tell(x.bad ? { id, kind: 'alarm', day: day!, who: x.act.who, text: x.bad } : { id, kind, day: day!, who: x.act.who, text: kind === 'in' ? 'brought' : 'taken' }),
        err => tell({ id, kind: 'alarm', day: day!, text: (err as Error).message }));
    }
    if (f.event === 'awaited') tell({ id, kind: 'awaited', day: day!, text: 'the child was awaited and has not come' });
    if (f.event === 'bill' && e.first) {
      const got = agent.party!.amount(String(f.data.price))?.value, want = billFor(agent, id).total;
      if (got === want) void agent.deals.fact(id, 'accepted', {}, 'parent').then(() => tell({ id, kind: 'paid', text: `the bill is right and paid` }), () => {});
      else void disputeCare(agent, id, `billed ${got ?? 'a hidden amount'}, by the days ${want}`).then(() => tell({ id, kind: 'overcharge', text: `billed ${got}, by the days ${want}: disputed` }), err => tell({ id, kind: 'overcharge', text: (err as Error).message }));
    }
  });
}
export async function disputeCare(agent: Agent, id: HashId, reason: string) {
  const seat = agent.arbiterSeat(id)!, f = await agent.deals.fact(id, 'disputed', {}, 'parent');
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to }], 'parent');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return agent.openDispute(id, reason);
}
