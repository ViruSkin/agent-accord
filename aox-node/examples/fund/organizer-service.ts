// Пример: организатор сбора средств (профиль fund/v0, ADR 0089). Сборы — в каталоге индексатора; на каждый — группа
// сети по сумме. Участник блокирует взнос в свою сделку со скрытым условием «не меньше суммы взноса в валюте сбора»;
// организатор, увидев строку (сумма как в условиях), допускает сделку в группу, открывая сети сумму и соль. В момент
// решения сеть складывает допущенные взносы: набралось — деньги организатору, нет — всем назад само.
import { AoxError, type Did, type Json, type HashId } from 'aox-core';
import { isFieldHex, type DealEvent } from '../../../aox-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, pledgePlan, samePlan, type Campaign, type Money, type FundQuoteTerms, type FundPayment, type Pledge } from './profile.ts';

export interface CampaignSpec { code: string; title: string; target: Money; min_pledge: number; decide_in_ms: number; max_backers?: number }
export interface OrganizerOptions { chains: Did[]; quote_ttl_ms?: number; log?: (s: string) => void }
interface CampaignState { campaign: Campaign; group: string; joined: Set<string>; sum: number; outcome: 'reached' | 'failed' | null }

export class Organizer {
  readonly campaigns = new Map<string, CampaignState>();
  private joining = new Set<string>();
  constructor(readonly node: Node, readonly opts: OrganizerOptions) {}
  get did(): Did { return this.node.did; }

  /** Новый сбор: группа сети по сумме с моментом решения; в каталог — если указан индексатор. */
  async addCampaign(s: CampaignSpec, indexer?: Did): Promise<Campaign> {
    const c: Campaign = { code: s.code, title: s.title, target: s.target, min_pledge: s.min_pledge, decide_at: Date.now() + s.decide_in_ms };
    const r = await this.node.party!.openGroup(`fund:${s.code}`, { min: 1, max: s.max_backers ?? 10_000, decide_at: c.decide_at, target: s.target.amount, currency: s.target.currency });
    if (!r.ok) throw new Error(`группа не открыта: ${r.error}`);
    this.campaigns.set(s.code, { campaign: c, group: r.group, joined: new Set(), sum: 0, outcome: null });
    if (indexer) await this.node.publish(indexer, 'fund', 'fund.campaign', { code: c.code, title: c.title, target: c.target,
      min_pledge: { amount: c.min_pledge, currency: c.target.currency }, decide_at: new Date(c.decide_at).toISOString() } as unknown as Json);
    return c;
  }
  /** Карточка организатора — в каталог индексатора (схема fund). */
  publishCard(indexer: Did, card: { name: string; description?: string }) { return this.node.publish(indexer, 'fund', 'fund.organizer', card as unknown as Json); }

  behavior(): DealBehavior {
    const ttl = this.opts.quote_ttl_ms ?? 60_000;
    return {
      quote: async req => {
        const code = String((req.body as { campaign?: unknown } | null)?.campaign ?? '');
        const st = this.campaigns.get(code);
        if (!st) throw new AoxError('not_found', 'такого сбора нет');
        if (st.outcome !== null || st.campaign.decide_at <= Date.now()) throw new AoxError('conflict', 'сбор закрыт');
        const terms: FundQuoteTerms = { campaign: st.campaign, group: st.group, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: ttl };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('organizer')) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        if (Object.keys(offer.roles).sort().join(',') !== 'backer,organizer') throw new AoxError('forbidden', 'в сборе роли backer и organizer');
        const t = q.terms as unknown as FundQuoteTerms, ot = offer.terms as Record<string, Json>;
        const p = ot.payment as unknown as FundPayment | undefined, pl = ot.pledge as unknown as Pledge | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AoxError('forbidden', 'оплата — через доверенную сеть');
        if (p.currency !== t.campaign.target.currency) throw new AoxError('forbidden', 'взнос — в валюте сбора');
        if (!pl || !Number.isSafeInteger(pl.amount) || pl.amount < t.campaign.min_pledge || !isFieldHex(pl.salt)) throw new AoxError('forbidden', `взнос — не меньше ${t.campaign.min_pledge}, с солью`);
        if (!samePlan(p.plan, pledgePlan(t.group))) throw new AoxError('forbidden', `план оплаты не по профилю ${PROFILE}`);
        if (p.keys?.organizer !== t.deal_key) throw new AoxError('forbidden', 'ключ организатора — из нашей котировки');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        const q = d?.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!d || !q) return;
        const qt = q.terms as unknown as FundQuoteTerms, st = this.campaigns.get(qt.campaign.code);
        if (!st) return;
        if (e.kind === 'joined') { st.joined.add(e.escrow); st.sum = Number(e.change.sum); return; }
        if (e.kind === 'group') { if (st.outcome === null) { st.outcome = e.change.outcome as 'reached' | 'failed'; st.sum = Number(e.change.sum); } return; }
        if (e.kind === 'closed') { st.joined.delete(e.escrow); return; }
        if (e.kind !== 'line' || e.line?.payout !== 0 || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        const op = e.line.opening, pl = (d.agreement.offer.terms as Record<string, Json>).pledge as unknown as Pledge;
        if (op.currency !== qt.campaign.target.currency || op.cap !== pl.amount) { this.opts.log?.(`взнос по ${e.escrow} не тот — в сбор не допускаем`); return; }
        if (st.joined.has(e.escrow) || this.joining.has(e.escrow)) return;
        this.joining.add(e.escrow);
        try {
          const r = await this.node.party!.joinGroup(st.group, e.escrow, { min: pl.amount, salt: pl.salt });
          if (r.ok || /уже в группе/.test(r.error ?? '')) st.joined.add(e.escrow);
          this.opts.log?.(r.ok ? `${qt.campaign.code}: взнос ${pl.amount}` : `${e.escrow} не допущена: ${r.error}`);
        } finally { this.joining.delete(e.escrow); }
      },
      replay: true,
    };
  }
}
