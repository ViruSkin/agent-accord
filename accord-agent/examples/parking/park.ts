// Parking at the driver's agent (profile parking/v0, ADR 0109): a quote with a tariff, the cap for the whole stay in escrow, entry
// and exit are meetings at the gate. The agent calculates the bill itself by the tariff from the quote and confirms only that; the excess
// comes back at once. If an exit is recorded without confirmation, the agent checks the bill on the event and disputes it if it is wrong.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arbiterQuoteFee, commonArbiters, request, createEnvelope, HttpChannel, openDispute, type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type Fact, type MeetingToken, type ProximityLink } from 'accord-core';
import { sumOpens, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, parkingPlan, drawArbiter, capOf, feeOf, markHash, type Mark, type QuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
/** Park for a principal under their power of attorney and from their allowance (ADR 0096, 0097). */
export interface OnBehalf { principal: Did; allowance: string }
export interface Checked {
  parking: Did; url: string; quote: Quote; terms: QuoteTerms;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}
/** The arbiter is drawn by lot from the common ones, by everyone's quotes. */
async function withArbiter(agent: Agent, parking: { did: Did; url: string }, quote: Quote, choice: ArbiterChoice): Promise<Checked> {
  const t = quote.terms as unknown as QuoteTerms, mine = choice.trusted.map(a => a.did), myCap = choice.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = choice.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, { amount: t.cap, currency: t.tariff.currency })); } catch { /* the arbiter did not answer — go on without it */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('no common arbiter has a suitable fee');
  return { parking: parking.did, url: parking.url, quote, terms: t,
    arbiter: { did: pick, url: choice.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! }, arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}
async function conclude(agent: Agent, c: Checked, chain: ChainRef, cap: number, currency: string, extra: Record<string, Json>, onBehalf?: OnBehalf): Promise<HashId> {
  await agent.connectChain({ url: chain.url, chain: chain.chain });
  const payer = agent.payer(onBehalf), ref = `parking:${c.quote.id}`, at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: QuoteTerms['pay_to'] };
  const terms = { ...extra, parking_url: c.url, arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes as unknown as Json, arbiter_fee_cap: c.arbiter_fee_cap as unknown as Json, arbiter_url: c.arbiter.url,
    payment: { mode: 'chain-escrow', chain: chain.did, chain_url: chain.url, currency, plan: parkingPlan(c.terms.plan),
      keys: { driver: agent.dealKey(ref), parking: c.terms.deal_key, arbiter: at.deal_key }, pay_to: { driver: payer.pay_to, parking: c.terms.pay_to, arbiter: at.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { driver: agent.did, parking: c.parking, arbiter: c.arbiter.did }, terms, quotes: [c.quote, c.arbiter.quote], urls: { [c.parking]: c.url, [c.arbiter.did]: c.arbiter.url }, ...payer.as(PROFILE, 'driver') });
  if (!res.ok) throw new Error(`the parking did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await payer.fund(res.id, [{ cap, to: c.terms.pay_to }]);
  if (!f.ok) throw new Error(`the money was not locked: ${f.error}`);
  return res.id;
}
const termsOf = (agent: Agent, id: HashId) => {
  const o = agent.deals.agreement(id)?.offer;
  if (!o || o.profile !== PROFILE) throw new Error('no such deal');
  return { offer: o, parking: o.roles.parking!, url: String((o.terms as Record<string, Json>).parking_url), terms: o.quotes.find(q => q.issuer === o.roles.parking)!.terms as unknown as QuoteTerms };
};
async function ask<T>(agent: Agent, id: HashId, type: string): Promise<T> {
  const d = termsOf(agent, id);
  return (await request(new HttpChannel(d.url), agent.keys, createEnvelope(agent.keys, { to: d.parking, type, body: { agreement: id } }), type)).body as unknown as T;
}
const factOf = (agent: Agent, id: HashId, event: string, role: string) => (agent.party?.deal(id)?.facts ?? []).find(f => f.event === event && f.role === role);

/** The clocks of the gate and the phone may differ slightly; by more, the mark is not about the current entry or exit. */
const CLOCK_MS = 60_000;

/** Quote: the tariff, how long one can park; stay — how long the person plans to stay, max — the most they are ready to pay. */
export async function quoteParking(agent: Agent, parking: { did: Did; url: string }, o: { lot: string; stay_ms: number; max: number; arbiters: ArbiterChoice }): Promise<Checked & { expected: number }> {
  const quote = await agent.deals.requestQuote(parking.did, parking.url, { lot: o.lot });
  const t = quote.terms as unknown as QuoteTerms, f = t.tariff;
  if (t.lot !== o.lot) throw new Error('the quote is for another parking lot');
  if (![f.free_ms, f.per_step, f.day_max].every(x => Number.isSafeInteger(x) && x >= 0) || ![f.step_ms, f.day_ms].every(x => Number.isSafeInteger(x) && x > 0)) throw new Error('tariff: fields');
  if (t.cap !== capOf(f, t.plan.max_ms)) throw new Error('the cap does not follow the tariff');
  if (o.stay_ms > t.plan.max_ms) throw new Error('parking for that long is not allowed here');
  const expected = feeOf(f, o.stay_ms);
  if (expected > o.max) throw new Error(`the stay will cost ${expected}, more than the person is ready to pay`);
  return { ...await withArbiter(agent, parking, quote, o.arbiters), expected };
}
/** Take a space: the cap goes into escrow. Not arrived in time or changed their mind — everything back. */
export const bookParking = (agent: Agent, c: Checked, o: { chain: ChainRef; onBehalf?: OnBehalf }) => conclude(agent, c, o.chain, c.terms.cap, c.terms.tariff.currency, { lot: c.terms.lot }, o.onBehalf);

/** The time of our entry, from the mark we ourselves confirmed (on disk: the stay survives an agent restart). */
const file = (a: Agent) => join(a.dir, 'parking.json');
const entries = (a: Agent): Record<string, string> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const since = (agent: Agent, id: HashId): string | undefined => entries(agent)[id];

/** Check a mark before confirming: the right parking lot, the time is now; on exit, our entry and the bill by the tariff, and that same bill goes to the network. */
export function checkMark(agent: Agent, id: HashId, m: Mark, kind: Mark['kind'], now = Date.now()) {
  const { terms } = termsOf(agent, id);
  if (m.kind !== kind || m.lot !== terms.lot) throw new Error('wrong mark');
  if (!(Math.abs(Date.parse(m.at) - now) <= CLOCK_MS)) throw new Error('the mark does not have the current time');
  if (kind === 'entry') return;
  if (m.since !== since(agent, id)) throw new Error('the mark does not have our entry time');
  const want = Math.min(terms.cap, feeOf(terms.tariff, Date.parse(m.at) - Date.parse(m.since!)));
  if (m.fee !== want) throw new Error(`the bill does not add up: ${m.fee}, by the tariff ${want}`);
  if (!sumOpens(m.sum, want)) throw new Error('the amount going to the network is not the one in the bill');
}
/** The mark the gate asks to sign (its hash) — checked; the entry time is remembered for the bill. */
export async function confirmMark(agent: Agent, id: HashId, kind: Mark['kind'], hash: string): Promise<Mark> {
  const { mark } = await ask<{ mark: Mark | null }>(agent, id, MT.mark);
  if (!mark) throw new Error('the gate did not give a mark');
  checkMark(agent, id, mark, kind);
  if (markHash(mark) !== hash) throw new Error('the gate asks to sign a different mark');
  if (kind === 'entry') writeFileSync(file(agent), JSON.stringify({ ...entries(agent), [id]: mark.at }, null, 2) + '\n');
  return mark;
}
/** At the gate: the device itself checks the mark and confirms the meeting for it. */
export async function atGate(agent: Agent, id: HashId, kind: Mark['kind'], link: ProximityLink): Promise<MeetingToken | null> {
  let why: Error | null = null;
  const token = await agent.answerMeeting(link, async q => {
    if (q.escrow !== id || q.peerRole !== 'parking' || !q.about) return false;
    try { await confirmMark(agent, id, kind, q.about); return true; } catch (e) { why = e as Error; return false; }
  });
  if (!token) throw why ?? new Error('the meeting at the gate did not take place');
  return token;
}

/** A dispute goes to the arbiter: the disputed fact stops the payouts, the deposit is the arbiter fee (the loser pays), and a statement. */
export async function disputeParking(agent: Agent, id: HashId, reason: string) {
  const { offer } = termsOf(agent, id), t = offer.terms as Record<string, Json>, arb = offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: arbiterQuoteFee(q), to: (t.payment as unknown as { pay_to: Record<string, QuoteTerms['pay_to']> }).pay_to.arbiter! }], 'driver');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

export type ParkingNotice = { id: HashId; kind: 'left_unconfirmed' | 'overcharge' | 'limit_near'; reason: string };
const MAX_DELAY = 2 ** 31 - 1;
/**
 * Watch parking stays by network events. An exit recorded without our confirmation — the bill is checked at once: by the tariff —
 * tell the person (they can object), not by the tariff — a dispute. The parking limit is near — a one-shot trigger
 * warn_ms before it: overstaying costs the whole cap.
 */
export function watchParking(agent: Agent, tell: (n: ParkingNotice) => void, o: { warn_ms: number; dispute?: (id: HashId, reason: string) => Promise<unknown> }): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const drop = (id: string) => { clearTimeout(timers.get(id)); timers.delete(id); };
  const off = agent.party!.on((e: DealEvent) => {
    const id = e.escrow as HashId;
    if (agent.deals.agreement(id)?.offer.profile !== PROFILE) return;
    if (e.kind === 'closed') { drop(id); return; }
    const f = e.kind === 'fact' ? e.change.fact as unknown as Fact : null;
    if (f?.role !== 'parking') return;
    const { terms } = termsOf(agent, id);
    if (f.event === 'entered') {
      const end = (agent.party!.deal(id)?.funded_at ?? Date.now()) + terms.plan.hold_ms + terms.plan.max_ms;
      const arm = () => { const left = end - o.warn_ms - Date.now(); timers.set(id, setTimeout(() => left > MAX_DELAY ? arm() : tell({ id, kind: 'limit_near', reason: `parking is paid until ${new Date(end).toISOString()}: leave or dispute` }), Math.max(0, Math.min(left, MAX_DELAY)))); };
      arm();
    }
    if (f.event !== 'left') return;
    drop(id);
    if ((f.data as { cosign?: unknown }).cosign !== undefined) return;
    const got = agent.party!.amount(String((f.data as { fee?: unknown }).fee))?.value;
    const wrong = (reason: string) => (o.dispute ?? ((i, r) => disputeParking(agent, i, r)))(id, reason).then(() => tell({ id, kind: 'overcharge', reason }), err => tell({ id, kind: 'overcharge', reason: `${reason}; the dispute was not opened: ${(err as Error).message}` }));
    ask<{ mark: Mark | null }>(agent, id, MT.mark).then(({ mark }) => {
      if (!mark || markHash(mark) !== (f.data as { about?: unknown }).about || mark.fee !== got) return wrong('the bill in the network is not the one in the mark');
      try { checkMark(agent, id, mark, 'exit'); } catch (err) { return wrong((err as Error).message); }
      return tell({ id, kind: 'left_unconfirmed', reason: `an exit was recorded without your confirmation at ${mark.at}, bill ${mark.fee}: if you disagree, dispute it` });
    }).catch(err => wrong((err as Error).message));
  });
  return () => { off(); for (const id of [...timers.keys()]) drop(id); };
}
