// Parcels at a person's agent (profile parcel/v0, ADR 0113). The sender's agent puts together a way of one to three legs, checks that everybody has put up the
// declared value and only then hands the parcel over. The recipient's agent accepts the deal for a parcel it expects and signs the last act.
import { arbiterQuoteFee, commonArbiters, createEnvelope, HttpChannel, openDispute, replyTo, request, seal, AccordError, type ArbiterFeeCap, type DealBehavior, type Did, type Fact, type HashId, type Json, type MessageHandler, type Offer, type ProximityLink, type Quote } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, MT, DEFAULT_FEE_CAP, MAX_LEGS, parcelPlan, payoutsOf, handsOf, legRole, drawArbiter, samePlan, actHash, takeErrors, type Act, type LegQuoteTerms, type ParcelTerms, type RecipientQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface Peer { did: Did; url: string }
export interface Way { legs: (Peer & { from: string; to: string })[]; recipient: Peer; weight_g: number; value: number; max: number; pickup_ms: number; door?: string }
export interface CheckedWay { way: Way; legs: { quote: Quote; terms: LegQuoteTerms }[]; recipient: { quote: Quote; terms: RecipientQuoteTerms }; total: number; currency: string; arbiter: { did: Did; url: string; quote: Quote }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap }

const offerOf = (agent: Agent, id: string): Offer => {
  const o = agent.deals.agreement(id as HashId)?.offer ?? agent.provided().deal(id as HashId)?.agreement.offer;
  if (o?.profile !== PROFILE) throw new Error('no such parcel');
  return o;
};
const termsOf = (o: Offer) => o.terms as unknown as ParcelTerms;
const factsOf = (agent: Agent, id: string): Fact[] => agent.party?.deal(id)?.facts ?? [];

// ---------- sender ----------

/** Quotes of all the legs and the recipient's consent; max — the most the person pays for the whole way. */
export async function quoteWay(agent: Agent, way: Way, o: { arbiters: ArbiterChoice }): Promise<CheckedWay> {
  const n = way.legs.length;
  if (n < 1 || n > MAX_LEGS || way.legs.some((l, i) => i > 0 && l.from !== way.legs[i - 1]!.to)) throw new Error(`the way: 1 to ${MAX_LEGS} legs, each from where the previous one ends`);
  const legs = await Promise.all(way.legs.map(async l => {
    const quote = await agent.deals.requestQuote(l.did, l.url, { from: l.from, to: l.to, weight_g: way.weight_g, value: way.value }), t = quote.terms as unknown as LegQuoteTerms;
    if (t.from !== l.from || t.to !== l.to || t.weight_g !== way.weight_g || t.value !== way.value || !Number.isSafeInteger(t.fare) || t.fare <= 0) throw new Error('the quote is for another parcel');
    return { quote, terms: t };
  }));
  const total = legs.reduce((s, l) => s + l.terms.fare, 0), first = legs[0]!.terms;
  if (total > way.max) throw new Error(`the way costs ${total}, more than the person is ready to pay`);
  if (legs.some(l => l.terms.currency !== first.currency || l.terms.claim_ms !== first.claim_ms)) throw new Error('the legs differ in currency or objection period');
  const rq = await agent.deals.requestQuote(way.recipient.did, way.recipient.url, { weight_g: way.weight_g });
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP, arbiter_quotes: Quote[] = [], lists = [...legs.map(l => l.terms.arbiters), mine];
  for (const d of commonArbiters(...lists)) {
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(d, o.arbiters.trusted.find(x => x.did === d)!.url, PROFILE, { amount: total + way.value, currency: first.currency })); } catch { /* did not answer — go on without it */ }
  }
  const { pick } = drawArbiter({ lists, caps: [...legs.map(l => l.terms.arbiter_fee_cap), myCap], fees: new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const)), seed: legs[0]!.quote.id });
  if (!pick) throw new Error('no common arbiter has a suitable fee');
  return { way, legs, recipient: { quote: rq, terms: rq.terms as unknown as RecipientQuoteTerms }, total, currency: first.currency,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)! }, arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

export async function sendParcel(agent: Agent, c: CheckedWay, chain: ChainRef): Promise<HashId> {
  await agent.connectChain({ url: chain.url, chain: chain.chain });
  const payer = agent.payer(), ref = `parcel:${c.legs[0]!.quote.id}`, at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: LegQuoteTerms['pay_to'] };
  const byLeg = <T>(f: (i: number) => T) => Object.fromEntries(c.legs.map((_, i) => [legRole(i), f(i)])) as Record<string, T>;
  const plan = { pickup_ms: c.way.pickup_ms, legs: c.legs.map(l => l.terms.hold_ms), storage_ms: c.legs.at(-1)!.terms.storage_ms, claim_ms: c.legs[0]!.terms.claim_ms };
  const urls = { ...byLeg(i => c.way.legs[i]!.url), recipient: c.way.recipient.url };
  const terms: ParcelTerms = { parcel: { weight_g: c.way.weight_g, value: c.way.value }, plan, urls,
    // the address at the door is for the last leg only
    ...(c.way.door ? { door: await seal({ address: c.way.door }, [c.way.legs.at(-1)!.did]) as unknown as Json } : {}),
    payment: { mode: 'chain-escrow', chain: chain.did, chain_url: chain.url, currency: c.currency, plan: parcelPlan(plan),
      keys: { sender: agent.dealKey(ref), ...byLeg(i => c.legs[i]!.terms.deal_key), recipient: c.recipient.terms.deal_key, arbiter: at.deal_key }, pay_to: { sender: payer.pay_to, ...byLeg(i => c.legs[i]!.terms.pay_to), arbiter: at.pay_to } } };
  const res = await agent.deals.propose({ profile: PROFILE, roles: { sender: agent.did, ...byLeg(i => c.way.legs[i]!.did), recipient: c.way.recipient.did, arbiter: c.arbiter.did },
    terms: { ...terms, arbiter_url: c.arbiter.url, arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes, arbiter_fee_cap: c.arbiter_fee_cap } as unknown as Json,
    quotes: [...c.legs.map(l => l.quote), c.recipient.quote, c.arbiter.quote], urls: { ...Object.fromEntries(c.way.legs.map(l => [l.did, l.url])), [c.way.recipient.did]: c.way.recipient.url, [c.arbiter.did]: c.arbiter.url } });
  if (!res.ok) throw new Error(`not everybody accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await payer.fund(res.id, c.legs.map(l => ({ cap: l.terms.fare, to: l.terms.pay_to })));
  if (!f.ok) throw new Error(`the money was not locked: ${f.error}`);
  return res.id;
}
/** Every leg has put up the declared value, to us: only then can the parcel be given away. */
export function secured(agent: Agent, id: HashId): boolean {
  const t = termsOf(offerOf(agent, id)), n = payoutsOf(t.plan.legs.length), lines = agent.party?.myLines(id) ?? [];   // in the deal's currency only
  return t.plan.legs.every((_, i) => lines.some(l => l.payout === n.value(i) && l.funder === legRole(i) && l.opening?.cap === t.parcel.value && l.opening.recipient.owner === agent.payTo().owner));
}
export const cancelParcel = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel');
/** Hand the parcel over to the first leg: the act goes to it, its device signs it nearby. */
export async function handParcel(agent: Agent, id: HashId, now: Pick<Act, 'seal' | 'weight_g' | 'defects'>, link: ProximityLink) {
  if (!secured(agent, id)) throw new Error('not every leg has put up the declared value');
  const o = offerOf(agent, id), to = legRole(0), act: Act = { parcel: id, from: 'sender', to, ...now, at: new Date().toISOString() }, about = actHash(act);
  await request(new HttpChannel(termsOf(o).urls[to]!), agent.keys, createEnvelope(agent.keys, { to: o.roles[to]!, type: MT.act, body: { agreement: id, act } as unknown as Json }), MT.act);
  const cosign = await agent.meet(id, link, { with: to, role: 'sender', about });
  return agent.deals.fact(id, 'passed', { about, cosign: cosign as unknown as Json }, 'sender');
}
/** Acts of a leg: what it took in and what it handed on — checked against the hashes in the network. */
export async function actsOf(agent: Agent, id: HashId, leg: number): Promise<{ in: Act | null; out: Act | null }> {
  const o = offerOf(agent, id), role = legRole(leg), r = (await request(new HttpChannel(termsOf(o).urls[role]!), agent.keys, createEnvelope(agent.keys, { to: o.roles[role]!, type: MT.act, body: { agreement: id } }), MT.act)).body as unknown as { in: Act | null; out: Act | null };
  const known = (a: Act | null) => a && factsOf(agent, id).some(f => f.role === a.from && (f.data as { about?: unknown } | null)?.about === actHash(a)) ? a : null;
  return { in: known(r.in), out: known(r.out) };
}
/** The recipient did not come or refused: take the parcel back from the last leg. */
export async function takeBack(agent: Agent, id: HashId, link: ProximityLink, inspect: (a: Act) => string[] | Promise<string[]>) {
  const o = offerOf(agent, id), last = legRole(termsOf(o).plan.legs.length - 1);
  const act = ((await request(new HttpChannel(termsOf(o).urls[last]!), agent.keys, createEnvelope(agent.keys, { to: o.roles[last]!, type: MT.act, body: { agreement: id } }), MT.act)).body as unknown as { out: Act | null }).out;
  return sign(agent, id, act, last, 'sender', link, inspect);
}
async function sign(agent: Agent, id: HashId, act: Act | null | undefined, from: string, to: string, link: ProximityLink, inspect: (a: Act) => string[] | Promise<string[]>) {
  if (!act) throw new Error('there is no act');
  const errs = [...takeErrors(id, act, from, to, factsOf(agent, id)), ...await inspect(act)];
  if (errs.length) throw new Error(`not taking the parcel: ${errs.join('; ')}`);
  const token = await agent.answerMeeting(link, q => q.escrow === id && q.peerRole === from && q.about === actHash(act));
  if (!token) throw new Error('the meeting did not take place');
  return act;
}

// ---------- recipient ----------

const incoming = new WeakMap<Agent, Map<string, Act>>();
const inbox = (a: Agent) => { let m = incoming.get(a); if (!m) incoming.set(a, m = new Map()); return m; };
/** The recipient's side: accept a parcel only from whom the person expects one. The recipient pays nothing and answers for nothing. */
export function recipientBehavior(agent: Agent, o: { chains: Did[]; expects: (sender: Did, weight_g: number) => boolean | Promise<boolean> }): DealBehavior {
  return {
    quote: async req => {
      const w = (req.body as { weight_g?: unknown } | null)?.weight_g;
      if (!Number.isSafeInteger(w) || !await o.expects(req.from, w as number)) throw new AccordError('forbidden', 'the person does not expect a parcel from you');
      return { profile: PROFILE, terms: { expects: { weight_g: w }, deal_key: agent.dealKey(`parcel-in:${req.id}`) } as unknown as Json, ttlMs: 10 * 60_000 };
    },
    accept: async (offer, ctx) => {
      const t = termsOf(offer), q = ctx.myQuotes[0]?.terms as unknown as RecipientQuoteTerms | undefined, p = t.payment;
      if (ctx.roles.join() !== 'recipient' || !q || q.expects.weight_g !== t.parcel?.weight_g || p?.keys?.recipient !== q.deal_key) throw new AccordError('forbidden', 'we are only the recipient here, by our quote');
      if (!o.chains.includes(p.chain) || !samePlan(p.plan, parcelPlan(t.plan))) throw new AccordError('forbidden', `the plan does not follow profile ${PROFILE}`);
    },
  };
}
export function recipientHandlers(agent: Agent): Record<string, MessageHandler> {
  return { [MT.act]: async env => {
    const b = env.body as { agreement?: unknown; act?: Act } | null, id = String(b?.agreement ?? ''), o = offerOf(agent, id);
    if (!b?.act || o.roles[legRole(termsOf(o).plan.legs.length - 1)] !== env.from) throw new AccordError('forbidden', 'only the last leg sends us an act');
    inbox(agent).set(id, b.act);
    return replyTo(agent.keys, env, { type: MT.act, body: { ok: true } });
  } };
}
/** Collect the parcel — from a courier's hands or from a locker: the person looks at it, the device signs the act nearby. */
export const receiveParcel = (agent: Agent, id: HashId, link: ProximityLink, inspect: (a: Act) => string[] | Promise<string[]>) =>
  sign(agent, id, inbox(agent).get(id), legRole(termsOf(offerOf(agent, id)).plan.legs.length - 1), 'recipient', link, inspect);
/** All is well — the last leg is paid at once, without waiting for the objection period. */
export const acceptParcel = (agent: Agent, id: HashId) => agent.party!.fact(id, offerOf(agent, id).roles.recipient === agent.did ? 'recipient' : 'sender', 'accepted', {});

/** The sender's dispute: the acts show in whose hands the seal broke; the payouts stop, the arbiter decides. */
export async function disputeParcel(agent: Agent, id: HashId, reason: string) {
  const o = offerOf(agent, id), t = o.terms as Record<string, Json>, arb = o.roles.arbiter!, f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: payoutsOf(termsOf(o).plan.legs.length).arbiter, cap: arbiterQuoteFee(o.quotes.find(q => q.issuer === arb)!), to: termsOf(o).payment.pay_to.arbiter! }], 'sender');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

export type ParcelNotice = { id: HashId; kind: 'moved' | 'damaged' | 'ready' | 'delivered' | 'returned' | 'lost'; text: string };
/** Where the parcel is — by network events, for the sender and the recipient; the sender also learns at once in whose hands it was damaged. */
export function watchParcels(agent: Agent, tell: (n: ParcelNotice) => void): () => void {
  return agent.party!.on((e: DealEvent) => {
    let o: Offer;
    try { o = offerOf(agent, e.escrow); } catch { return; }
    const id = e.escrow as HashId, t = termsOf(o), n = t.plan.legs.length, hands = handsOf(n);
    if (e.kind === 'released' && e.line && e.line.payout >= n && e.line.payout < 2 * n && !factsOf(agent, id).some(f => f.event === 'ruling' && f.role === 'arbiter')) tell({ id, kind: 'lost', text: `${legRole(e.line.payout - n)} did not hand the parcel on in time: its value goes to the sender` });
    const f = e.kind === 'fact' ? e.change.fact as unknown as Fact : null;
    if (!f || !e.first) return;
    if (f.event === 'ready' && hands.includes(f.role)) tell({ id, kind: 'ready', text: 'the parcel is waiting for the recipient' });
    if (f.event === 'returned' && f.role === legRole(n - 1)) tell({ id, kind: 'returned', text: 'the parcel is back with the sender' });
    if (f.event !== 'passed' || !hands.includes(f.role)) return;
    const i = hands.indexOf(f.role), to = hands[i + 1]!;
    tell(to === 'recipient' ? { id, kind: 'delivered', text: 'the recipient has the parcel' } : { id, kind: 'moved', text: `the parcel is with ${to}` });
    if (i > 0 && o.roles.sender === agent.did) void actsOf(agent, id, i - 1).then(a => { if (a.out?.defects.length) tell({ id, kind: 'damaged', text: `${f.role} handed it on with: ${a.out.defects.join(', ')}` }); }, () => { /* the leg does not answer — the act stays with the taker */ });
  });
}
