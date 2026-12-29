// A claim after a deal is closed (spec 06 §Claim, ADR 0138): the money is with the other side, but it does not keep what it promised in the deal —
// does not take the goods back, does not repair under the warranty. The arbiters are those of the deal; the other side cannot refuse them any more.
import { createOffer, offerId, principalsOf, seal, unseal, type ArbiterCase, type HashId, type Json } from 'accord-core';
import { checkClaim, claimTerms, isClaim, type ClaimAsk } from '../../accord-chain/src/index.ts';
import type { Agent } from './agent.ts';
import type { OnBehalf } from './device.ts';

/** role — the other side's role in the deal; amount — what we ask for (the arbiter's fee may be a part of it); url — where to find the other side;
 * from — pay the fee from the allowance of the principal who paid for the deal (without it — our own money): or from the joint purse
 * that paid, by its rules (ADR 0151): what is left of the fee goes back there. */
export interface ClaimInput { deal: HashId; role: string; amount: number; statement: string; url?: string; data?: Json; term_ms?: number; from?: ClaimPayer }

/** purse — the present purse behind the address in the deal. */
export type ClaimPayer = OnBehalf | { purse: string };

/** Make a claim: the arbiter's fee is locked, the network draws the arbiter, the arbiter gets the case and tells the other side. */
export async function fileClaim(agent: Agent, o: ClaimInput): Promise<{ id: HashId; case: ArbiterCase }> {
  const deal = agent.agreementOf(o.deal), party = agent.party;
  if (isClaim(deal.offer)) throw new Error('no such deal');
  if (!party) throw new Error('the agent is not connected to the Accord Network');
  const to = deal.offer.roles[o.role];
  if (!to || to === agent.did) throw new Error(`the deal has no other side "${o.role}"`);
  if (!Number.isSafeInteger(o.amount) || o.amount <= 0) throw new Error('amount: an integer > 0');
  if (o.from && 'purse' in o.from) { if (agent.purses.idOf(agent.backTo(o.deal).owner) !== o.from.purse) throw new Error('the purse can pay only for a claim about its own purchase'); }
  else if (o.from && !Object.entries(principalsOf(deal)).some(([r, d]) => d === (o.from as OnBehalf).principal && deal.offer.roles[r] === agent.did)) throw new Error('the allowance can pay only for a claim about a purchase of the same principal');
  const acting = agent.acting(o.deal), ref = `claim:${crypto.randomUUID()}`, currency = (deal.offer.terms as { payment?: { currency?: string } }).payment?.currency ?? '';
  const quotes = (deal.offer.terms as { arbiter_quotes?: { issuer: typeof to }[] }).arbiter_quotes ?? [];
  const ask: ClaimAsk = { amount: o.amount, currency, statement: o.statement };
  const { terms } = claimTerms({ deal, role: o.role, ask: await seal(ask as unknown as Json, [agent.did, to, ...quotes.map(q => q.issuer)]), respondent_url: o.url ?? null, key: agent.dealKey(ref), pay_to: agent.backTo(o.deal), ...(acting ? { acting } : {}), ...(o.term_ms ? { term_ms: o.term_ms } : {}) });
  const claim = { offer: createOffer(agent.keys, { profile: 'claim/v1', roles: { claimant: agent.did, respondent: to }, terms, ttlMs: 10 * 60_000 }), acceptances: [] }, id = offerId(claim.offer);
  checkClaim(claim);
  party.bind(ref, id);
  agent.deals.keep(claim);
  if (!agent.paysUs(agent.backTo(o.deal).owner)) agent.onBehalf.prepare(id, o.from && 'principal' in o.from ? o.from.principal : null);
  return { id, case: await pursueClaim(agent, id, o.data, o.from) };
}

/** Bring a claim to the arbiter; after a failure it is called again and goes on from where it stopped. */
export async function pursueClaim(agent: Agent, id: HashId, data: Json = null, from?: ClaimPayer): Promise<ArbiterCase> {
  const a = agent.deals.agreement(id), party = agent.party;
  if (!a || !party) throw new Error(a ? 'the agent is not connected to the Accord Network' : 'no such claim');
  const c = checkClaim(a), net = await party.client.proven(['pescrow', id]) as unknown as { facts: { fact: { event: string } }[] } | null;
  if (!net) {
    const r = await agent.payer(from && 'purse' in from ? { purse: from.purse, title: 'claim: the fee of the arbiter' } : from).fund(id, [{ cap: c.seat.fee.amount, to: c.seat.pay_to }]);
    if (!r.ok) throw new Error(`the arbiter's fee is not locked: ${r.error}`);
  }
  agent.onBehalf.paid(id, true);                                   // a claim about a purchase for a principal: they are told of it too
  await agent.purses.claimed(id);                                  // the members of a purse whose money it is
  if (!net?.facts.some(f => f.fact.event === 'disputed')) {
    const r = await agent.deals.fact(id, 'disputed', {}, 'claimant');
    if (!r.ok) throw new Error(`the claim is not on the network: ${r.error}`);
  }
  return agent.openDispute(id, (await unseal(c.terms.ask, agent.keys) as unknown as ClaimAsk).statement, data);
}
