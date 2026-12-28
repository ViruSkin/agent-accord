// A pledge to a campaign at the backer's agent (profile fund/v0, ADR 0089): the organizer's quote — the campaign as in the catalog,
// the network group in the quote; a pledge is a separate deal with the hidden condition "at least the pledged amount in the campaign currency". The outcome
// comes from the network: reached — the money goes to the organizer; not reached — everything comes back by itself. Until the decision you can change your mind.
// Post-campaign award: when the target is reached and the organizer has named an executor (award), the agent itself checks the executor's passport and
// the campaign's pooled deal (plan and keys follow the profile) and moves the pledge there with a hidden move (ADR 0094, 0095): the network does not see
// which pledges make up the contract; the organizer receives no money. If the award does not follow the profile, the pledge returns to its owner within the move period.
import { verifyCredentialBundle, type Did, type Json, type Quote, type HashId } from 'accord-core';
import { hex, randomField, isFieldHex, moveCommit, decryptFor, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, pledgePlan, contractPlan, contractId, contractKeys, contractTerms, type Award, type AwardData, type AwardSecret, type FundQuoteTerms, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedCampaign { organizer: Did; url: string; quote: Quote; terms: FundQuoteTerms }
export type PledgeOutcome = { result: 'reached' } | { result: 'refunded'; reason: string };
/** Award: the pledge was moved into the contract with the executor; no executor named in time — back; named not by the profile — we do not move it. */
export type ContractOutcome = { result: 'moved'; contract: string; executor: Did } | { result: 'refunded' } | { result: 'rejected'; errors: string[] };

/** A quote for a hit (fund.campaign): target, minimum pledge and deadline as in the catalog. */
export async function quoteCampaign(agent: Agent, hit: Hit): Promise<CheckedCampaign> {
  if (!hit.url) throw new Error("the organizer's address is unknown");
  const listed = hit.record.body as unknown as { code: string; target: Money; min_pledge: Money; withdraw_until: string; decide_at: string; award_until?: string; finish_by?: string };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { campaign: listed.code } as unknown as Json);
  const t = quote.terms as unknown as FundQuoteTerms, c = t.campaign;
  if (c.code !== listed.code || c.target.amount !== listed.target.amount || c.target.currency !== listed.target.currency) throw new Error('the quote is not for this campaign or has a different target');
  if (c.min_pledge !== listed.min_pledge.amount) throw new Error('the minimum pledge is not as in the catalog');
  if (Math.abs(c.decide_at - Date.parse(listed.decide_at)) > 60_000 || c.decide_at <= Date.now()) throw new Error('the campaign deadline is not as in the catalog');
  if (Math.abs(c.withdraw_until - Date.parse(listed.withdraw_until)) > 60_000 || !(c.withdraw_until < c.decide_at)) throw new Error('the withdrawal deadline is not as in the catalog');
  const near = (a: number | undefined, b: string | undefined) => a === undefined ? b === undefined : b !== undefined && Math.abs(a - Date.parse(b)) <= 60_000;
  if (!near(c.award?.until, listed.award_until) || !near(c.award?.finish_by, listed.finish_by)) throw new Error('the post-campaign award is not as in the catalog');
  if (c.award && !(c.decide_at < c.award.until && c.award.until < c.award.finish_by)) throw new Error('the award deadlines must come after the decision');
  if (!/^sha256:[0-9a-f]{64}$/.test(t.group)) throw new Error('the quote has no network group');
  return { organizer: hit.author, url: hit.url, quote, terms: t };
}

/** Pledge: agreement and locking of the pledge with a hidden condition. outcome — the campaign's outcome for this pledge. */
export async function pledge(agent: Agent, c: CheckedCampaign, o: { amount: number; chain: ChainRef }): Promise<{ id: HashId; withdraw_until: number; outcome: Promise<PledgeOutcome>; contract: Promise<ContractOutcome> | null }> {
  const cp = c.terms.campaign;
  if (!Number.isSafeInteger(o.amount) || o.amount < cp.min_pledge) throw new Error(`the pledge must be at least ${cp.min_pledge}`);
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `fund:${c.quote.id}`, salt = hex(randomField());
  const terms = {
    campaign: cp.code, organizer_url: c.url, pledge: { amount: o.amount, salt },
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: cp.target.currency, plan: pledgePlan(c.terms.group, cp.withdraw_until, cp.award),
      keys: { backer: agent.dealKey(ref), organizer: c.terms.deal_key }, pay_to: { backer: agent.payTo(), organizer: c.terms.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { backer: agent.did, organizer: c.organizer }, terms, quotes: [c.quote], urls: { [c.organizer]: c.url } });
  if (!res.ok) throw new Error(`the pledge was not accepted: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  let cancelled = false;
  const outcome = new Promise<PledgeOutcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'cancel') cancelled = true;
      if (e.kind === 'group') { off(); resolve(e.change.outcome === 'reached' ? { result: 'reached' } : { result: 'refunded', reason: 'target not reached' }); }
      else if (e.kind === 'closed' && (e.change.closure as { refunded?: boolean } | null)?.refunded) { off(); resolve({ result: 'refunded', reason: cancelled ? 'withdrawn before the decision' : 'refund' }); }
    }, { replay: true });
  });
  const contract = cp.award ? follow(agent, { id, ref, amount: o.amount, award: cp.award, group: c.terms.group }) : null;
  const f = await agent.deals.fund(id, [{ cap: o.amount, to: c.terms.pay_to }], { min: o.amount, salt });
  if (!f.ok) throw new Error(`the pledge was not locked: ${f.error}`);
  return { id, withdraw_until: cp.withdraw_until, outcome, contract };
}

/**
 * Award: wait for "reached" and the organizer's award; check the executor (an organization passport from a trusted registry) and
 * the contract (id, plan and keys follow the profile, the hash is as in the award); move the whole pledge into the contract. If something does not match, do not
 * move it: by award.until the pledge returns by itself.
 */
function follow(agent: Agent, o: { id: HashId; ref: string; amount: number; award: Award; group: string }): Promise<ContractOutcome> {
  const party = agent.party!;
  return new Promise<ContractOutcome>(resolve => {
    let reached = false, award: AwardData | null = null, busy = false;
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== o.id) return;
      const f = e.change.fact as { event?: string; role?: string; data?: unknown } | undefined;
      if (e.kind === 'group' && e.change.outcome === 'reached') reached = true;
      if (e.kind === 'fact' && f?.event === 'award' && f.role === 'organizer') award = f.data as AwardData;
      // closed by a refund (including while we were away); a closure after the line left for the tree is not a refund: the party handles it
      if (e.kind === 'closed') { if (busy) return; off(); return resolve((e.change.closure as { refunded?: boolean } | null)?.refunded ? { result: 'refunded' } : { result: 'rejected', errors: ['the deal was closed without a move'] }); }
      // on the award the network moved the pledge line into the note tree: move it into the contract or, if the award does not follow the profile, take it back
      if (e.kind !== 'hidden' || !e.line?.hidden || busy) return;
      busy = true;
      const line = e.line.index;
      void (async () => {
        const secret = award?.sealed ? await decryptFor<AwardSecret>(award.sealed, party.keyFor(o.id)) : null;
        const errs = !reached ? ['the campaign did not reach its target'] : !secret ? ['the award is not for us'] : await awardErrors(agent, o, secret, award!.moves?.[0]?.commit);
        // not moving: within the move period the party itself takes the pledge back (Party, survives a restart)
        if (errs.length) { off(); return resolve({ result: 'rejected', errors: errs }); }
        const x = secret!.executor;
        party.bind(o.ref, secret!.escrow);
        const r = await party.moveHidden({ escrow: o.id, line }, { escrow: secret!.escrow, terms: secret!.terms, salt: secret!.salt, plan: contractPlan(o.award.finish_by), keys: contractKeys(secret!.organizer_key, x.key) },
          [{ payout: 0, cap: o.amount, to: x.pay_to }]);
        off();
        resolve(r.ok ? { result: 'moved', contract: secret!.escrow, executor: x.did } : { result: 'rejected', errors: [`move: ${r.error}`] });
      })();
    }, { replay: true });
  });
}

/** Award by the profile: the executor's passport (an organization), the contract is the campaign's pooled deal, the hashes of the terms and the destination match, the deadline has not passed. */
async function awardErrors(agent: Agent, o: { award: Award; group: string }, a: AwardSecret, commit: string | undefined): Promise<string[]> {
  const errs: string[] = [];
  if (Date.now() >= o.award.until) errs.push('the deadline for choosing an executor has passed');
  const x = a?.executor;
  if (!x?.did || !x.key || !x.pay_to) return [...errs, 'the award has no executor'];
  const v = verifyCredentialBundle(x.credential, x.did, (await agent.trust()).view);
  if (!v.ok) errs.push(`executor's passport: ${v.errors.join('; ')}`);
  else if (typeof v.claims.legal_name !== 'string') errs.push('the executor is not an organization');
  if (x.pay_to.did !== x.did) errs.push("the payout address is not the executor's");
  if (a.escrow !== contractId(o.group)) errs.push("the contract in the award is not this campaign's pooled deal");
  else if (!a.organizer_key || a.terms !== contractTerms(o.award.finish_by, contractKeys(a.organizer_key, x.key))) errs.push('the plan or the keys of the contract do not follow the profile');
  else if (!isFieldHex(a.salt) || commit !== hex(moveCommit(a.escrow, a.terms, BigInt(a.salt)))) errs.push('the destination hash in the fact is not this contract');
  return errs;
}

/** Change one's mind before the withdrawal deadline: the pledge comes back. Later a withdrawal does not return the pledge, so the agent does not send it. */
export async function withdrawPledge(agent: Agent, id: HashId, until: number) {
  if (Date.now() >= until) throw new Error('the withdrawal deadline has passed');
  return agent.deals.fact(id, 'cancel', {}, 'backer');
}
