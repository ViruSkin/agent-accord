// Пример: кредитор (профиль credit/v0, ADR 0101) — банк или микрофинансовая организация с лицензией. В котировке —
// сумма, ставка, график, залог и соли скрытых условий. Увидев открытие залога заёмщика (валюта и сумма как в
// котировке), кредитор вносит залогом сумму кредита строкой заёмщику с доказательством условия плана. Взносы и
// возврат или взыскание залога решает сеть по плану — кредитору ничего делать не нужно.
import { AccordError, selectDisclosures, type Did, type Json, type HashId, type PresentationBody } from 'accord-core';
import { hex, randomField, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, LENDER_CLAIM, PAYOUT, MAX_INSTALLMENTS, creditPlan, commitsOf, samePlan, installmentsOf, type CreditQuoteTerms, type CreditPayment } from './profile.ts';

export interface LenderOptions {
  chains: Did[];
  currency: string;
  /** Пределы суммы кредита, ставка за срок (базисные пункты), залог в процентах суммы. */
  min: number; max: number; rate_bp: number; collateral_pct: number;
  /** Период между взносами, отсрочка после срока, срок внесения суммы кредита от блокировки залога. */
  period_ms: number; grace_ms: number; fund_ms: number;
  max_installments?: number;
  quote_ttl_ms?: number;
  log?: (s: string) => void;
}

export class Lender {
  private funding = new Set<string>();
  constructor(readonly node: Node, readonly opts: LenderOptions) {}
  get did(): Did { return this.node.did; }

  private passport(): PresentationBody {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('у кредитора нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', LENDER_CLAIM]) };
  }

  behavior(): DealBehavior {
    const o = this.opts, ttl = o.quote_ttl_ms ?? 60_000;
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { amount?: unknown; currency?: unknown; installments?: unknown };
        const n = Number(b.installments);
        if (!Number.isSafeInteger(b.amount) || b.currency !== o.currency || !Number.isInteger(n) || n < 1) throw new AccordError('bad_request', `{ amount, currency: "${o.currency}", installments }`);
        if ((b.amount as number) < o.min || (b.amount as number) > o.max) throw new AccordError('limit', `сумма — от ${o.min} до ${o.max}`);
        if (n > Math.min(o.max_installments ?? 12, MAX_INSTALLMENTS)) throw new AccordError('limit', `взносов — не больше ${Math.min(o.max_installments ?? 12, MAX_INSTALLMENTS)}`);
        const amount = b.amount as number;
        if ((this.node.party?.wallet.balance(o.currency) ?? 0) < amount) throw new AccordError('conflict', 'сейчас не можем выдать такую сумму');
        const terms: CreditQuoteTerms = {
          principal: { amount, currency: o.currency }, collateral: { amount: Math.ceil(amount * o.collateral_pct / 100), currency: o.currency },
          schedule: { installments: installmentsOf(amount, o.rate_bp, n), period_ms: o.period_ms, grace_ms: o.grace_ms, fund_ms: o.fund_ms }, rate_bp: o.rate_bp,
          salts: { principal: hex(randomField()), installments: Array.from({ length: n }, () => hex(randomField())) },
          credential: this.passport() as unknown as Json, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: ttl };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('lender')) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        if (Object.keys(offer.roles).sort().join(',') !== 'borrower,lender') throw new AccordError('forbidden', 'в кредите роли borrower и lender');
        const t = q.terms as unknown as CreditQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as CreditPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть');
        if (p.currency !== t.collateral.currency) throw new AccordError('forbidden', 'залог — в валюте котировки');
        if (!samePlan(p.plan, creditPlan(t.schedule, commitsOf(t)))) throw new AccordError('forbidden', `план не по профилю ${PROFILE}`);
        if (p.keys?.lender !== t.deal_key || !p.pay_to?.borrower) throw new AccordError('forbidden', 'ключ кредитора — из нашей котировки, адрес заёмщика — в оплате');
      },
      escrow: async (e: DealEvent) => {
        if (e.kind !== 'line' || e.line?.payout !== PAYOUT.collateral || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        const d = this.node.deals().deal(e.escrow as HashId);
        const q = d?.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!d || !q) return;
        const t = q.terms as unknown as CreditQuoteTerms;
        const op = e.line.opening;
        if (op.currency !== t.collateral.currency || op.cap < t.collateral.amount) { this.opts.log?.(`залог по ${e.escrow} не тот — кредит не выдаём`); return; }
        // повтор события (снимок после подключения): сумма уже внесена или вносится — второй раз не вносим
        if (this.node.hasLine(e.escrow, PAYOUT.principal, 'lender') || this.funding.has(e.escrow)) return;
        const p = (d.agreement.offer.terms as Record<string, Json>).payment as unknown as CreditPayment;
        this.funding.add(e.escrow);
        try {
          const r = await this.node.deposit(e.escrow as HashId, 'lender', t.principal.currency, [{ payout: PAYOUT.principal, cap: t.principal.amount, to: p.pay_to.borrower! }], { min: t.principal.amount, salt: t.salts.principal });
          this.opts.log?.(r.ok ? `кредит ${e.escrow}: выдано ${t.principal.amount} ${t.principal.currency}` : `сумма по ${e.escrow} не внесена: ${r.error}`);
        } catch (err) { this.opts.log?.(`сумма по ${e.escrow} не построена: ${(err as Error).message}`); }
        finally { this.funding.delete(e.escrow); }
      },
      replay: true,
    };
  }
}
