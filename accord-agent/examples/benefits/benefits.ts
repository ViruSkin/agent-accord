// State payments at the person's agent (profile benefits/v0, ADR 0124): the agent checks the agency first and only then shows it the document,
// only the required fields. It comes for every period itself by a one-shot trigger; a refusal reaches the person with the reason.
import { atTime, seal, selectDisclosures, verifyCredentialBundle, type Did, type HashId, type Json } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import { PROFILE, benefitPlan, periodAt, periodStart, sameJson, type BenefitTerms, type Program } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
/** Where to go for a payment: the program as the person knows it (published by the state), the agency and what its passport must say. */
export interface ProgramAt { program: Program; agency: Did; url: string; kind: string }

/** The payment for the current period: resolves when it is in the network and ours. */
export async function claimBenefit(agent: Agent, at: ProgramAt, o: { chain: ChainRef; wait_ms?: number; now?: number }): Promise<{ id: HashId; period: number }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const { program: p, agency } = at, url = await agent.at(agency, at.url), period = periodAt(p, o.now ?? Date.now());
  const quote = await agent.deals.requestQuote(agency, url, { program: p.code, period }), t = quote.terms as unknown as BenefitTerms;
  if (!sameJson(t.program, p) || t.period !== period) throw new Error('the agency offers other terms than the program');
  // personal documents go only to an agency whose passport says it is one
  const v = verifyCredentialBundle(t.credential, agency, (await agent.trust()).view);
  if (!v.ok || v.claims.organization !== true || v.claims.agency !== at.kind) throw new Error('this is not the agency of the program');
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('there is no passport');
  const doc = agent.documents.list(p.right.type).find(h => Date.parse(h.document.expires_at) > Date.now() && h.document.sigs.some(s => p.right.issuers.includes(s.by)));
  if (!doc) throw new Error(`a document ${p.right.type} is required`);
  const claim = { credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) }, right: agent.documents.present(doc.document.id, p.right.fields) };
  const ref = `benefit:${quote.id}`;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { person: agent.did, agency }, quotes: [quote], urls: { [agency]: url },
    terms: { program: p.code, period, claim: await seal(claim as unknown as Json, [agency]),
      payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: p.unit, plan: benefitPlan(), keys: { person: agent.dealKey(ref), agency: t.deal_key }, pay_to: { person: agent.payTo(), agency: t.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(res.refusals.map(x => x.reason).join('; '));
  const id = res.id;
  agent.party!.bind(ref, id);
  const ours = () => (agent.party!.deal(id)?.lines ?? []).some(l => l?.opening && !l.wrong && agent.paysUs(l.opening.recipient.owner) && l.opening.cap === p.amount && l.opening.currency === p.unit);
  await new Promise<void>((ok, fail) => {
    let off = () => {};
    const cancel = atTime(Date.now() + (o.wait_ms ?? 60_000), () => { off(); fail(new Error('the agency has not paid')); });
    const look = (e?: DealEvent) => { if ((!e || e.escrow === id) && ours()) { cancel(); off(); ok(); } };
    off = agent.onDeals(look); look();
  });
  return { id, period };
}

/** Come for the payment in every period until stopped. The person learns of a refusal at once. Returns how to stop. */
export function watchBenefit(agent: Agent, at: ProgramAt, o: { chain: ChainRef; wait_ms?: number; onPaid?: (period: number) => void; onProblem: (period: number, reason: string) => void }): () => void {
  let cancel = () => {};
  const arm = (k: number) => {
    cancel = atTime(periodStart(at.program, k), () => {
      arm(k + 1);
      void claimBenefit(agent, at, { ...o, now: periodStart(at.program, k) }).then(() => o.onPaid?.(k), e => { if (!/already received/.test((e as Error).message)) o.onProblem(k, (e as Error).message); });      // after a restart the period may be paid already
    });
  };
  arm(Math.max(0, periodAt(at.program, Date.now())));
  return () => cancel();
}
