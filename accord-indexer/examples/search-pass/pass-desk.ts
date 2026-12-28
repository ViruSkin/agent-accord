// Example: taking payment for a search subscription through network escrow (profile search-pass/v0, ADR 0055). The indexer quotes
// a plan for the holder's key and agrees only to its own payment plan; as soon as the network shows the payment, it issues the pass and
// reports 'issued' (its payout). All driven by network events, without polling.
import { join } from 'node:path';
import { AccordError, ProviderDeals, isDid, isTime, type Did, type Json, type HashId, type MessageHandler, type DealBehavior } from 'accord-core';
import type { Indexer, SearchAccess } from '../../src/index.ts';
import type { Party, DealEvent } from '../../../accord-chain/src/index.ts';
import { PASS_PROFILE, passPlan, same, type PassQuoteTerms, type PassPayment } from '../../../accord-agent/examples/search-pass/profile.ts';

export class PassDesk {
  readonly deals: ProviderDeals;
  constructor(readonly ix: Indexer, readonly access: SearchAccess, readonly party: Party, readonly o: { chains: Did[]; log?: (s: string) => void }) {
    this.deals = new ProviderDeals(join(ix.dir, 'pass-deals'), ix.keys, this.behavior(), () => this.party);
    this.party.on(e => { void this.onEscrow(e); });
  }

  private terms(id: HashId): PassQuoteTerms | null {
    const d = this.deals.deal(id);
    const q = d?.status === 'concluded' ? d.agreement.offer.quotes.find(x => x.issuer === this.ix.did) : undefined;
    return q ? q.terms as unknown as PassQuoteTerms : null;
  }
  private async onEscrow(e: DealEvent) {
    if (e.kind !== 'line' || e.line?.payout !== 0 || !e.line.opening) return;
    const t = this.terms(e.escrow as HashId);
    if (!t) return;
    if (e.line.opening.cap !== t.plan.price.amount || e.line.opening.currency !== t.plan.price.currency) { this.o.log?.(`payment for ${e.escrow} does not match`); return; }
    // one deal — one pass: a repeated event (after a restart) gives the same one, and 'issued' is reported again if it was not accepted then
    this.access.issue(t.holder, t.plan.id, t.after ?? undefined, e.escrow);
    const r = await this.party.fact(e.escrow as HashId, 'indexer', 'issued', {});
    this.o.log?.(r.ok ? `pass ${t.plan.id} issued` : `'issued' was not accepted: ${r.error}`);
  }

  behavior(): DealBehavior<unknown> {
    return {
      quote: async env => {
        const b = (env.body ?? {}) as { plan?: unknown; holder?: unknown; after?: unknown };
        const plan = typeof b.plan === 'string' ? this.access.plan(b.plan) : null;
        if (!plan || !isDid(b.holder) || (b.after !== undefined && b.after !== null && !isTime(b.after))) throw new AccordError('bad_request', '{ plan: id of the plan, holder: key of the pass holder, after?: extend from this time }');
        const terms: PassQuoteTerms = { plan, holder: b.holder, after: isTime(b.after) ? b.after : null, deal_key: this.party.dealKey(`pass:${env.id}`).did, pay_to: this.party.address };
        return { profile: PASS_PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, { roles, myQuotes }) => {
        if (!same(roles, ['indexer']) || myQuotes.length !== 1 || offer.roles.subscriber !== offer.author) throw new AccordError('forbidden', 'roles subscriber and indexer and our quote are required');
        const t = myQuotes[0]!.terms as unknown as PassQuoteTerms;
        const p = (offer.terms as { payment?: PassPayment }).payment;
        if (p?.mode !== 'chain-escrow' || !this.o.chains.includes(p.chain) || p.currency !== t.plan.price.currency || !same(p.plan, passPlan())) throw new AccordError('forbidden', `the payment does not follow the profile ${PASS_PROFILE}`);
        if (p.keys?.indexer !== t.deal_key || !same(p.pay_to?.indexer, t.pay_to)) throw new AccordError('forbidden', 'the indexer\'s key or address is not ours');
      },
    };
  }
  handlers(): Record<string, MessageHandler> { return { ...this.access.handlers(), ...this.deals.handlers() }; }
}
