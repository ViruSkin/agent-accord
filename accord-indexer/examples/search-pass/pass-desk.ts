// Пример: приём оплаты подписки на поиск через эскроу сети (профиль search-pass/v0, ADR 0055). Индексатор котирует
// тариф на ключ владельца, соглашается только на свой план; как только сеть показала оплату — выдаёт пропуск и
// сообщает «выдано» (выплата ему). Всё по событиям сети, без опроса.
import { join } from 'node:path';
import { AccordError, ProviderDeals, type Did, type Json, type HashId, type MessageHandler, type DealBehavior } from 'accord-core';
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
    if (!t || this.access.pass(t.holder)) return;
    if (e.line.opening.cap !== t.plan.price.amount || e.line.opening.currency !== t.plan.price.currency) { this.o.log?.(`оплата по ${e.escrow} не та`); return; }
    this.access.issue(t.holder, t.plan.id, t.after ?? undefined);
    const r = await this.party.fact(e.escrow as HashId, 'indexer', 'issued', {});
    this.o.log?.(r.ok ? `пропуск ${t.plan.id} выдан` : `«выдано» не принято: ${r.error}`);
  }

  behavior(): DealBehavior<unknown> {
    return {
      quote: async env => {
        const b = (env.body ?? {}) as { plan?: unknown; holder?: unknown; after?: unknown };
        const plan = typeof b.plan === 'string' ? this.access.plan(b.plan) : null;
        if (!plan || typeof b.holder !== 'string') throw new AccordError('bad_request', '{ plan: id тарифа, holder: ключ владельца пропуска, after?: продлить с этого времени }');
        const terms: PassQuoteTerms = { plan, holder: b.holder as Did, after: typeof b.after === 'string' ? b.after : null, deal_key: this.party.dealKey(`pass:${env.id}`).did, pay_to: this.party.address };
        return { profile: PASS_PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, { roles, myQuotes }) => {
        if (!same(roles, ['indexer']) || myQuotes.length !== 1 || offer.roles.subscriber !== offer.author) throw new AccordError('forbidden', 'роли subscriber и indexer, наша котировка');
        const t = myQuotes[0]!.terms as unknown as PassQuoteTerms;
        const p = (offer.terms as { payment?: PassPayment }).payment;
        if (p?.mode !== 'chain-escrow' || !this.o.chains.includes(p.chain) || p.currency !== t.plan.price.currency || !same(p.plan, passPlan())) throw new AccordError('forbidden', `оплата не по профилю ${PASS_PROFILE}`);
        if (p.keys?.indexer !== t.deal_key || !same(p.pay_to?.indexer, t.pay_to)) throw new AccordError('forbidden', 'ключ или адрес индексатора не наши');
      },
    };
  }
  handlers(): Record<string, MessageHandler> { return { ...this.access.handlers(), ...this.deals.handlers() }; }
}
