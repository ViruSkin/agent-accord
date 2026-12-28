// A client ordering works (ADR 0036, profile works/v0): the contractor's estimate with a permit check, an arbiter drawn by lot, payment for the stages in
// network escrow, a check of the act and the result files before accepting a stage, stopping the work, a dispute over a stage. Long works
// (more than 4 stages): the whole sum is locked at once; the continuation is a separate deal, and the line is moved there (ADR 0094).
import { seal, unseal, arbiterQuoteFee, commonArbiters, openDispute, verifyCredentialBundle, request, createEnvelope, HttpChannel, fromB64u,
  type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type MeetingToken, type ProximityLink } from 'accord-core';
import type { Agent } from '../../src/index.ts';
import { PROFILE, MAX_STAGES, LONG_HEAD, nextMax, continueTerms, PERMIT, DEFAULT_FEE_CAP, contractPlan, arbiterPayout, earnestOk, stageLines, drawArbiter, actHash, fileOk, ev, pricesOk,
  type Trade, type Act, type Money, type ContractorQuoteTerms, type PricePart } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedWorks {
  contractor: Did; url: string; quote: Quote; terms: ContractorQuoteTerms; price: PricePart; claims: Record<string, Json>;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/** The contractor's estimate: stages, prices (sealed to us), the contractor's passport with a permit; the arbiter is drawn by lot from the common ones. */
export async function quoteWorks(agent: Agent, c: { author: Did; url: string | null }, o: { trade: Trade; job: string; arbiters: ArbiterChoice; change_of?: HashId; continues?: HashId; preliminary?: boolean; tender?: { lot: string; price: number } }): Promise<CheckedWorks> {
  if (!c.url) throw new Error("the contractor's address is unknown");
  const pid = o.change_of ?? o.continues, parent = pid ? agent.deals.agreement(pid) : null;
  if (pid && (!parent || parent.offer.roles.contractor !== c.author)) throw new Error('a change order or a continuation is only for our own work with this contractor');
  const quote = await agent.deals.requestQuote(c.author, c.url, { trade: o.trade, job: o.job, ...(o.change_of ? { change_of: o.change_of } : {}), ...(o.continues ? { continues: o.continues } : {}),
    ...(o.preliminary ? { preliminary: true } : {}), ...(o.tender ? { lot: o.tender.lot } : {}) });
  const t = quote.terms as unknown as ContractorQuoteTerms;
  if ((t.tender ?? null) !== (o.tender?.lot ?? null)) throw new Error('the estimate is not for our tender');
  const head = t.next ? LONG_HEAD : MAX_STAGES - (t.warranty ? 1 : 0);
  if (t.trade !== o.trade || !Array.isArray(t.stages) || t.stages.length < 1 || t.stages.length > head) throw new Error('the estimate is not for this work');
  if (t.next && (!Array.isArray(t.next) || t.next.length < 1 || t.next.length > nextMax(t.warranty) || t.tender || t.change_of)) throw new Error(`long works have up to ${nextMax(t.warranty)} continuation stages and cannot come from a tender`);
  if ((t.change_of ?? null) !== (o.change_of ?? null) || (t.continues ?? null) !== (o.continues ?? null)) throw new Error('the estimate is for the wrong work');
  const v = verifyCredentialBundle(t.credential, c.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`contractor's passport: ${v.errors.join('; ')}`);
  const permit = PERMIT[o.trade];
  if (permit && v.claims[permit] !== true) throw new Error('the contractor has no permit for these works');
  const price = await unseal(t.prices as never, agent.keys) as unknown as PricePart;
  if (!pricesOk(price, t.stages, t.next)) throw new Error('the stage prices do not add up to the total');
  if (o.tender && price.total.amount !== o.tender.price) throw new Error('the estimate total is not the price of the winning bid');
  if (!!o.preliminary !== !!t.earnest || !earnestOk(t, price)) throw new Error(o.preliminary ? 'the contractor did not offer a preliminary agreement with clear earnest money' : 'earnest money was not requested');
  for (const ss of [t.stages, t.next ?? []]) for (let k = 1; k < ss.length; k++) if (ss[k]!.due_ms <= ss[k - 1]!.due_ms) throw new Error('the stage deadlines must increase');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, price.total)); } catch { /* unavailable — go on without it */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q, price.total.amount)] as const));
  // a change order and a continuation go to the same arbiter as the main work
  const pick = parent ? (fees.has(parent.offer.roles.arbiter!) ? parent.offer.roles.arbiter! : null) : drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id }).pick;
  if (!pick) throw new Error('no common arbiter has a suitable fee: the work is impossible without an arbiter');
  return { contractor: c.author, url: c.url, quote, terms: t, price, claims: v.claims,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/** Order: an agreement by the stage plan, payment for all stages is locked in network escrow at once. */
export async function orderWorks(agent: Agent, w: CheckedWorks, o: { chain: ChainRef }): Promise<HashId> {
  const { id } = await proposeWorks(agent, w, o);
  // preliminary agreement — only the earnest money now, the stages come as the balance by the deadline
  const f = await agent.deals.fund(id, w.terms.earnest ? [{ cap: w.terms.earnest.amount, to: w.terms.pay_to }] : stageLines(w.price).map(cap => ({ cap, to: w.terms.pay_to })));
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  return id;
}

/**
 * Continuation of long works: the contractor's estimate for the continuation has the same stages and prices as in the first deal; an agreement;
 * the contractor names it with the continue fact in the first deal — we check the hash of the plan and keys and move the continuation
 * line there in full (ADR 0094). The money does not leave escrow.
 */
export async function continueWorks(agent: Agent, id: HashId, o: { arbiters: ArbiterChoice; chain: ChainRef }): Promise<HashId> {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such order');
  const pt = a.offer.quotes.find(q => q.issuer === a.offer.roles.contractor)!.terms as unknown as ContractorQuoteTerms;
  if (!pt.next) throw new Error('this work has no continuation');
  const pp = await unseal((a.offer.terms as Record<string, Json>).prices as never, agent.keys) as unknown as PricePart;
  const w = await quoteWorks(agent, { author: a.offer.roles.contractor!, url: String((a.offer.terms as Record<string, Json>).contractor_url) }, { trade: pt.trade, job: pt.job, arbiters: o.arbiters, continues: id });
  if (JSON.stringify(w.terms.stages) !== JSON.stringify(pt.next) || JSON.stringify(w.price.stages) !== JSON.stringify(pp.next)
    || JSON.stringify(w.terms.warranty ?? null) !== JSON.stringify(pt.warranty ?? null) || (w.price.retention?.amount ?? 0) !== (pp.retention?.amount ?? 0)) throw new Error('the continuation estimate does not have the stages, prices and warranty of the first deal');
  const party = agent.party!;
  const line = (party.deal(id)?.lines ?? []).findIndex(l => l?.payout === arbiterPayout(pt) - 1 && l.state === 'locked' && !!l.opening);
  if (line < 0) throw new Error('there is no continuation line');
  const { id: next, payment } = await proposeWorks(agent, w, o);
  // the contractor names the continuation with the continue fact (a network event; it may have come before our subscription, so we also look right away)
  const m = await new Promise<{ escrow: string; terms: string }>(resolve => {
    const find = () => ((party.deal(id)?.facts ?? []).filter(x => x.event === 'continue' && x.role === 'contractor').at(-1)?.data as { moves?: { escrow: string; terms: string }[] } | undefined)?.moves?.[0];
    const off = agent.onDeals(e => { if (e.escrow !== id || e.kind !== 'fact') return; const x = find(); if (x) { off(); resolve(x); } });
    const x = find(); if (x) { off(); resolve(x); }
  });
  if (m.escrow !== next) throw new Error('the contractor named the wrong continuation deal');
  if (m.terms !== continueTerms(payment)) throw new Error('the plan or the keys of the continuation in the fact are not ours');
  const r = await party.move({ escrow: id, line }, { escrow: next, plan: payment.plan as never, keys: payment.keys }, stageLines(w.price).map((cap, k) => ({ payout: k, cap, to: w.terms.pay_to })));
  if (!r.ok) throw new Error(`move into the continuation: ${r.error}`);
  return next;
}

/** Agreement on an estimate (without payment): the client's key by the quote reference. */
async function proposeWorks(agent: Agent, w: CheckedWorks, o: { chain: ChainRef }): Promise<{ id: HashId; ref: string; payment: { plan: unknown; keys: Record<string, Did> } }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `works:${w.quote.id}`;
  const at = w.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: ContractorQuoteTerms['pay_to'] };
  const terms = {
    trade: w.terms.trade, job: w.terms.job, contractor_url: w.url, ...(w.terms.change_of ? { change_of: w.terms.change_of } : {}), ...(w.terms.continues ? { continues: w.terms.continues } : {}),
    prices: await seal(w.price as unknown as Json, [agent.did, w.contractor]),
    arbiter_pool: w.arbiter_pool, arbiter_quotes: w.arbiter_quotes as unknown as Json, arbiter_fee_cap: w.arbiter_fee_cap as unknown as Json, arbiter_url: w.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: w.price.total.currency, plan: contractPlan(w.terms, w.price.total.amount),
      keys: { client: agent.dealKey(ref), contractor: w.terms.deal_key, arbiter: at.deal_key }, pay_to: { client: agent.payTo(), contractor: w.terms.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { client: agent.did, contractor: w.contractor, arbiter: w.arbiter.did }, terms,
    quotes: [w.quote, w.arbiter.quote], urls: { [w.contractor]: w.url, [w.arbiter.did]: w.arbiter.url } });
  if (!res.ok) throw new Error(`the contractor did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const pay = (terms as unknown as { payment: { plan: unknown; keys: Record<string, Did> } }).payment;
  return { id: res.id, ref, payment: { plan: pay.plan, keys: pay.keys } };
}

/** Preliminary agreement: pay the balance — the stages (the first one less the earnest money) and the retention, by the deadline from the estimate. */
export async function payWorksRest(agent: Agent, id: HashId) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such order');
  const t = a.offer.quotes.find(q => q.issuer === a.offer.roles.contractor)!.terms as unknown as ContractorQuoteTerms;
  if (!t.earnest) throw new Error('this is not a preliminary agreement');
  const price = await unseal((a.offer.terms as Record<string, Json>).prices as never, agent.keys) as unknown as PricePart;
  const d = await agent.deals.deposit(id, stageLines(price, t.earnest).map((cap, k) => ({ payout: k, cap, to: t.pay_to })), 'client');
  if (!d.ok) throw new Error(`the balance was not paid in: ${d.error}`);
}
/** Withdraw from a preliminary agreement before paying the balance: the earnest money stays with the contractor. */
export async function withdrawWorks(agent: Agent, id: HashId, reason: string) {
  const r = await agent.deals.fact(id, 'withdraw', { reason });
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}

/** Acts and result files kept by the contractor (only for the client of this deal). */
export async function fetchActs(agent: Agent, id: HashId): Promise<{ acts: (Act | null)[]; files: Record<string, Uint8Array> }> {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such order');
  const url = String((a.offer.terms as Record<string, Json>).contractor_url);
  const r = await request(new HttpChannel(url), agent.keys, createEnvelope(agent.keys, { to: a.offer.roles.contractor!, type: 'works.act', body: { agreement: id } }), 'works.act');
  const b = r.body as unknown as { acts: (Act | null)[]; files: Record<string, string> };
  return { acts: b.acts, files: Object.fromEntries(Object.entries(b.files).map(([k, v]) => [k, fromB64u(v)])) };
}

/** Whether a stage is delivered and under which act (the hash from the done_k fact). */
export function reported(agent: Agent, id: HashId, stage: number): string | null {
  const facts = agent.party?.deal(id)?.facts ?? [];
  const f = [...facts].reverse().find(x => x.event === ev('done', stage) && x.role === 'contractor');
  return f ? String((f.data as { about?: unknown } | null)?.about ?? '') : null;
}

/**
 * Accept a stage: the act is the one submitted to the network (hash), and every result file matches the act. Otherwise a refusal: the agent will not
 * accept anything other than what was delivered. Acceptance releases the payout for the stage.
 */
export async function acceptStage(agent: Agent, id: HashId, stage: number) {
  const about = reported(agent, id, stage);
  if (!about) throw new Error(`stage ${stage + 1} has not been delivered yet`);
  const { acts, files } = await fetchActs(agent, id);
  const act = acts[stage];
  if (!act || actHash(act) !== about) throw new Error("the contractor's act is not the one submitted to the network");
  for (const f of act.files) if (!files[f.id] || !fileOk(act, f.name, files[f.id]!)) throw new Error(`file ${f.name} does not match the act`);
  const r = await agent.deals.fact(id, ev('accepted', stage), { about });
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
  return { act, files: act.files.map(f => ({ name: f.name, data: files[f.id]! })) };
}

/**
 * On-site handover (ADR 0076): the contractor is nearby and has the stage act. The agent fetches the act, checks the files and confirms the meeting
 * over the near channel only for the hash of this act, which accepts the stage. null — the meeting is not confirmed.
 */
export async function acceptOnSite(agent: Agent, id: HashId, stage: number, link: ProximityLink): Promise<MeetingToken | null> {
  const a = agent.deals.agreement(id);
  const t = a?.offer.quotes.find(q => q.issuer === a.offer.roles.contractor)?.terms as unknown as ContractorQuoteTerms | undefined;
  if (!t?.stages[stage]?.on_site) throw new Error('this stage is not handed over on site');
  const { acts, files } = await fetchActs(agent, id);
  const act = acts[stage];
  if (!act) throw new Error('there is no stage act yet');
  for (const f of act.files) if (!files[f.id] || !fileOk(act, f.name, files[f.id]!)) throw new Error(`file ${f.name} does not match the act`);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'contractor' && q.about === h);
}

/** Stop the work: undelivered stages are cancelled and the money for them comes back. Delivered stages are paid as usual. */
export async function stopWorks(agent: Agent, id: HashId, reason: string) {
  const r = await agent.deals.fact(id, 'stop', { reason });
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}

/** A dispute goes to the arbiter: the disputed fact freezes what is not yet paid, the deposit is the arbiter fee (the loser pays), and a statement. */
export async function disputeWorks(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such order');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, ContractorQuoteTerms['pay_to']> });
  const ct = a.offer.quotes.find(x => x.issuer === a.offer.roles.contractor)!.terms as unknown as ContractorQuoteTerms;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(id, [{ payout: arbiterPayout(ct), cap: fee, to: pay.pay_to.arbiter! }], 'client');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

/** A claim within the warranty period: the retention is frozen, and the contractor must fix the defect within fix_ms, otherwise it comes back to us. */
export async function claimDefect(agent: Agent, id: HashId, what: string) {
  const r = await agent.deals.fact(id, 'defect', { what });
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}
/** The fix is accepted: the retention goes to the contractor. */
export async function acceptFix(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'fix_accepted');
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}
