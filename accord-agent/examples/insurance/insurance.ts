// Insurance at the person's agent (profile insurance/v0, ADR 0170): before buying — the license, the rules, the reserve on the network; after that —
// whether our policy is in the insurer's statement in full. What an independent participant posts is claimed at that very moment, without the person;
// damage is claimed with the assessor's document. The agent counts the sum itself: less than that, a refusal or silence is a dispute.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atTime, seal, seatParts, verifyCredentialBundle, withSeat, writeJson, type Did, type HashId, type Json, type Quote } from 'accord-core';
import { gatherLot, type ArbiterSeat, type ClientEvent, type DealEvent, type LotTerms, type ReserveTrust, type TrustedArbiters } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/agent.ts';
import { checkReserve, watchPromise } from '../../src/reserve.ts';
import { DAMAGE_DOC, DEFAULT_FEE_CAP, INSURER_CLAIM, MAX_PARTS, PAYOUT, PROFILE, coverOf, owed, payoutPlan, policyPlan, rulesError, type DamageFields, type PayoutTerms, type PolicyTerms, type Rule } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedPolicy { insurer: Did; url: string; quote: Quote; terms: PolicyTerms; seat: ArbiterSeat; lot: LotTerms; trust: ReserveTrust }
interface Held { url: string; funded_at: number; covered_at: number; cancelled?: number; paid: Record<string, number>; trust: ReserveTrust }

const file = (a: Agent) => join(a.dir, 'policies.json');
const load = (a: Agent): Record<string, Held> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const patch = (a: Agent, id: string, f: (h: Held | undefined) => Held) => { const all = load(a); all[id] = f(all[id]); writeJson(file(a), all); };
const termsOf = (a: Agent, id: string) => a.deals.agreement(id as HashId)!.offer.quotes[0]!.terms as unknown as PolicyTerms;
const total = (h: Held) => Object.values(h.paid).reduce((s, x) => s + x, 0);

/** A quote for a policy. rules — what must be insured at least; witnesses — whose facts and documents we trust. */
export async function quotePolicy(agent: Agent, insurer: { did: Did; url: string }, o: { product: string; ask: Record<string, Json>; kinds: string[]; min_limit: number; max_premium: number; witnesses: Did[]; reserves: ReserveTrust; arbiters: TrustedArbiters }): Promise<CheckedPolicy> {
  const quote = await agent.deals.requestQuote(insurer.did, insurer.url, { product: o.product, ask: o.ask }), t = quote.terms as unknown as PolicyTerms;
  const v = verifyCredentialBundle(t.credential, insurer.did, (await agent.trust()).view);
  if (!v.ok || v.claims[INSURER_CLAIM] !== true) throw new Error('the insurer has no license');
  if (t.what !== 'policy' || rulesError(t.rules) || !o.kinds.every(k => t.rules.some(r => r.kind === k))) throw new Error('the policy does not insure against what we asked');
  if (!t.rules.every(r => 'posted' in r ? o.witnesses.includes(r.posted.by) : r.assessors.every(a => o.witnesses.includes(a)))) throw new Error('the policy relies on somebody we do not trust');
  if (t.premium.currency !== t.limit.currency || t.limit.amount < o.min_limit) throw new Error(`the limit ${t.limit.amount} is too small`);
  const p = t.plan;
  if (p.parts < 1 || p.parts > MAX_PARTS || ![p.period_ms, p.cover_ms, p.claim_ms].every(x => Number.isSafeInteger(x) && x > 0)) throw new Error('the periods are not acceptable');
  if (t.premium.amount * p.parts > o.max_premium) throw new Error(`the policy costs ${t.premium.amount * p.parts}, more than ${o.max_premium}`);
  await checkReserve(agent, { owner: insurer.did, stake: t.reserve, currency: t.limit.currency, extra: t.limit.amount, trust: o.reserves });
  const { seat, terms: lot } = await gatherLot(agent.deals, PROFILE, t.limit, o.arbiters, [t], DEFAULT_FEE_CAP);
  if (!seat) throw new Error('no common arbiter has a suitable fee');
  return { insurer: insurer.did, url: insurer.url, quote, terms: t, seat, lot, trust: o.reserves };
}

const factOf = (agent: Agent, id: string, event: string) => agent.party!.deal(id)?.facts.find(f => f.event === event && f.role === 'insurer');
/** Buy: the whole premium is locked, the periods are paid as they begin. Resolves when the insurer has confirmed the cover. */
export async function insure(agent: Agent, c: CheckedPolicy, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const t = c.terms, ref = `policy:${c.quote.id}`, seat = seatParts(c.seat);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { insured: agent.did, insurer: c.insurer }, quotes: [c.quote], urls: { [c.insurer]: c.url },
    terms: { ...c.lot, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.premium.currency, plan: withSeat(policyPlan(t.plan), c.seat),
      keys: { insured: agent.dealKey(ref), insurer: t.deal_key, ...seat.keys }, pay_to: { insured: agent.payTo(), insurer: t.pay_to, ...seat.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(`the insurer did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  const f = await agent.deals.fund(id, Array.from({ length: t.plan.parts }, () => ({ cap: t.premium.amount, to: t.pay_to })));
  if (!f.ok) throw new Error(`the premium was not locked: ${f.error}`);
  await new Promise<void>((ok, fail) => {
    let off = () => {};
    const look = () => { if (factOf(agent, id, 'covered')) { off(); ok(); } else if (agent.party!.deal(id)?.closed || factOf(agent, id, 'cancel')) { off(); fail(new Error('the insurer did not take the policy: the premium is back')); } };
    off = agent.onDeals(look); look();
  });
  patch(agent, id, () => ({ url: c.url, funded_at: agent.party!.deal(id)!.funded_at!, covered_at: Date.now(), paid: {}, trust: c.trust }));
  return id;
}

export type ClaimResult = { ok: true; amount: number; deal: HashId } | { ok: false; reason: string; expected: number };
/** Claim by the rule kind; with a document for a rule with assessors. The agent knows what is owed and does not take less. */
export async function claim(agent: Agent, id: HashId, kind: string, o: { chain: ChainRef; document?: string; wait_ms?: number }): Promise<ClaimResult> {
  const t = termsOf(agent, id), h = load(agent)[id]!, rule = t.rules.find(r => r.kind === kind), insurer = agent.deals.agreement(id)!.offer.roles.insurer!;
  if (!rule) throw new Error('the policy does not insure against this');
  let ref: string, proof: { at: number; value: number };
  if ('posted' in rule) {
    const f = await agent.party!.client.proven(['posted', rule.posted.by, rule.posted.topic]) as unknown as { values: Record<string, number>; at: number } | null;
    if (!f) throw new Error('nothing has been posted yet');
    ref = rule.posted.topic; proof = { at: f.at, value: f.values[rule.posted.field] ?? 0 };
  } else {
    const d = agent.documents.list(DAMAGE_DOC).find(x => x.document.id === o.document);
    if (!d) throw new Error('the document of the assessor is needed');
    const f = Object.fromEntries(d.disclosures.map(x => [x.name, x.value])) as unknown as DamageFields;
    ref = d.document.id; proof = { at: Date.parse(f.at), value: f.damage.amount };
  }
  const want = h.paid[ref] !== undefined ? { amount: 0, reason: 'this has already been paid' } : owed(t, rule, proof, coverOf(t.plan, h.funded_at, h.covered_at, h.cancelled), total(h));
  if (!want.amount) return { ok: false, reason: want.reason!, expected: 0 };
  try {
    const url = await agent.at(insurer, h.url, id);
    const body = { policy: id, kind, ...('posted' in rule ? {} : { document: agent.documents.present(ref, ['policy', 'kind', 'at', 'damage']) }) };
    const quote = await agent.deals.requestQuote(insurer, url, { claim: await seal(body as unknown as Json, [insurer]) } as unknown as Json), q = quote.terms as unknown as PayoutTerms;
    if (q.what !== 'payout' || q.policy !== id || q.ref !== ref || q.amount.currency !== t.limit.currency || q.amount.amount < want.amount) return { ok: false, reason: `the insurer offers ${q.amount?.amount} instead of ${want.amount}`, expected: want.amount };
    const key = `claim:${quote.id}`;
    const res = await agent.deals.propose({ profile: PROFILE, roles: { insured: agent.did, insurer }, quotes: [quote], urls: { [insurer]: url },
      terms: { payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: q.amount.currency, plan: payoutPlan(), keys: { insured: agent.dealKey(key), insurer: q.deal_key }, pay_to: { insured: agent.payTo(), insurer: q.pay_to } } } as unknown as Json });
    if (!res.ok) return { ok: false, reason: res.refusals.map(x => x.reason).join('; '), expected: want.amount };
    agent.party!.bind(key, res.id);
    const ours = () => (agent.party!.deal(res.id)?.lines ?? []).some(l => l?.opening && !l.wrong && agent.paysUs(l.opening.recipient.owner) && l.opening.cap >= want.amount && l.opening.currency === q.amount.currency);
    const paid = await new Promise<boolean>(done => {
      let off = () => {};
      const cancel = atTime(Date.now() + (o.wait_ms ?? 60_000), () => { off(); done(false); });
      const look = (e?: DealEvent) => { if ((!e || e.escrow === res.id) && ours()) { cancel(); off(); done(true); } };
      off = agent.onDeals(look); look();
    });
    if (!paid) return { ok: false, reason: 'the insurer agreed and has not paid', expected: want.amount };
    patch(agent, id, x => ({ ...x!, paid: { ...x!.paid, [ref]: q.amount.amount } }));
    return { ok: true, amount: q.amount.amount, deal: res.id };
  } catch (e) { return { ok: false, reason: (e as Error).message, expected: want.amount }; }
}
/** Give the policy up: the period paid for lasts to its end, the premium for the rest comes back at once. */
export async function giveUp(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'cancel', {}, 'insured');
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
  patch(agent, id, h => ({ ...h!, cancelled: Date.now() }));
}
/** A dispute about a claim: one for the policy. The arbiter names the sum, it is paid from the insurer's deposit. */
export async function disputeClaim(agent: Agent, id: HashId, reason: string) {
  const seat = agent.arbiterSeat(id)!, t = termsOf(agent, id), f = await agent.deals.fact(id, 'disputed', {}, 'insured');
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter(t.plan), cap: seat.fee.amount, to: seat.pay_to }], 'insured');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return agent.openDispute(id, reason);
}

export interface PolicyNews { id: HashId; kind: 'paid' | 'refused' | 'reserve'; amount?: number; text: string }
/** Watch a policy: the facts that are posted are claimed by the event itself; the promise is checked in every statement. Returns how to stop. */
export function watchPolicy(agent: Agent, id: HashId, o: { chain: ChainRef }, tell: (n: PolicyNews) => void): () => void {
  const t = termsOf(agent, id), a = agent.deals.agreement(id)!.offer, posted = t.rules.filter((r): r is Extract<Rule, { posted: unknown }> => 'posted' in r);
  const go = (r: Rule) => claim(agent, id, r.kind, o).then(x => { if (x.ok) tell({ id, kind: 'paid', amount: x.amount, text: `${r.kind}: the insurance has paid` }); else if (x.expected) tell({ id, kind: 'refused', amount: x.expected, text: x.reason }); }, e => tell({ id, kind: 'refused', text: (e as Error).message }));
  // posted while the agent was away
  for (const r of posted) if (!load(agent)[id]!.paid[r.posted.topic]) void agent.party!.client.proven(['posted', r.posted.by, r.posted.topic]).then(f => { if (f) return go(r); }).catch(() => {});
  const off = agent.party!.client.on((e: ClientEvent) => {
    if (e.kind !== 'posted') return;
    const r = posted.find(x => x.posted.by === e.by && x.posted.topic === e.topic);
    if (r) void go(r);
  });
  const stop = watchPromise(agent, { owner: a.roles.insurer!, url: load(agent)[id]!.url, stake: t.reserve, deal: id, currency: t.limit.currency, trust: load(agent)[id]!.trust },
    () => { const h = load(agent)[id]!; return !agent.isOver(id) && coverOf(t.plan, h.funded_at, h.covered_at, h.cancelled).until > Date.now() ? t.limit.amount - total(h) : null; }, text => tell({ id, kind: 'reserve', text }));
  return () => { off(); stop(); };
}
