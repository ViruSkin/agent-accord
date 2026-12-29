// A claim after a deal is closed (spec 06 §Claim, ADR 0138) for AI agents: the AI writes it down, the person confirms the words and the arbiter's fee.
import { z } from 'zod';
import { offerId, type HashId, type Json } from 'accord-core';
import { fileClaim, pursueClaim } from '../../accord-agent/src/index.ts';
import { isClaim, type ClaimTerms } from '../../accord-chain/src/index.ts';
import type { Gateway } from './gateway.ts';
import { askHuman, type Tool } from './tools.ts';

const NEXT = 'The arbiter tells the other side and gives it a few days to answer. The ruling arrives as an escrow.fact ruling event on the claim, then escrow.closed. If the other side lost and did not pay, a review of role "respondent" of the claim (accord_review) lets others see it.';

export function claimTools(gw: Gateway): Tool[] {
  const a = gw.agent;
  return [{
    name: 'accord_claim', title: 'Claim after a deal is closed',
    description: 'The deal is closed, but the other side does not keep what it promised in it (does not accept a return, does not honour a warranty): a claim to an arbiter from that deal; the other side\'s consent is not needed. While a deal is open, open a dispute in it instead. The person pays the arbiter\'s fee; it can be made a part of the amount. Called again for the same deal, it goes on with a claim that was interrupted.',
    input: z.object({ agreement: z.string(), role: z.string().describe('the other side\'s role in the deal, see accord_deals'),
      amount: z.number().int().positive().describe('how much to ask for, in minor units'), statement: z.string().min(1).describe('what was promised and what happened, in the person\'s words') }),
    async run(x) {
      const id = String(x.agreement) as HashId, role = String(x.role), amount = Number(x.amount), statement = String(x.statement);
      const deal = a.deals.agreement(id);
      if (!deal) throw new Error('no such deal');
      if (isClaim(deal.offer)) throw new Error('this is a claim itself: its ruling is final');
      if (!a.party?.deal(id)?.closed) throw new Error('the deal is still open: open a dispute in it');
      const to = deal.offer.roles[role], seat = a.arbiterSeat(id);
      if (!to || to === a.did) throw new Error(`the deal has no other side "${role}"`);
      if (!seat) throw new Error('this deal had no arbiter: nobody can judge a claim about it');
      for (const c of a.deals.agreements()) {
        if (!isClaim(c.agreement.offer)) continue;
        const t = c.agreement.offer.terms as unknown as ClaimTerms, d = a.party.deal(c.id);
        if (offerId(t.deal.offer) !== id || t.role !== role || !d) continue;      // not on the network — it never began
        if (d.facts.some(f => f.event === 'ruling')) throw new Error(`an arbiter has already ruled on this: claim ${c.id}`);
        if (!d.closed) return askHuman(gw, `Go on with the claim against ${gw.who(to)}`, { claim: c.id, agreement: id } as unknown as Json, async () =>
          ({ claim: c.id, case: (await pursueClaim(a, c.id)).status, next: NEXT }));
      }
      const { currency } = (deal.offer.terms as unknown as { payment: { currency: string } }).payment, fee = seat.fee.amount, url = a.deals.urlOf(id, to);
      return askHuman(gw, `Claim ${amount / 100} ${currency} from ${gw.who(to)}; the arbiter's fee is ${fee / 100} ${currency}`,
        { agreement: id, against: gw.who(to), amount, currency, arbiter_fee: fee, statement, ...(url ? {} : { note: 'the address of the other side is not known: the arbiter cannot tell it about the claim' }) }, async () => {
          const r = await fileClaim(a, { deal: id, role, amount, statement, ...(url ? { url } : {}) });
          return { claim: r.id, case: r.case.status, next: NEXT };
        });
    },
  }];
}
