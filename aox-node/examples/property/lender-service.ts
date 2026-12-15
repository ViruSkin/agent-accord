// Пример узла банка-залогодержателя (ADR 0080, профиль property/v0): вещь в залоге по кредиту продаётся, долг гасится
// из цены. Сумму погашения банк называет только покупателю, который пришёл с котировкой заёмщика на этот объект (в ней
// банк указан как залогодержатель). В сделке — роль lender: согласие, если продаёт заёмщик по этому кредиту; увидел в
// сети на своей строке ровно сумму погашения — факт payoff_locked: реестр может снять залог тем же действием, что
// записывает переход. Деньги банку — по факту реестра registered, отказ реестра — банку ничего, залог остаётся.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AoxError, verifyQuote, selectDisclosures, type Did, type Json, type HashId, type Quote } from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, LINE, PAYOFF_LOCKED, salePlan, samePlan,
  type Money, type BundleT, type LenderQuoteTerms, type SellerQuoteTerms, type RegistryQuoteTerms, type SalePayment } from './profile.ts';

/** Кредит под залог: объект, заёмщик, остаток долга к погашению. */
export interface Loan { property: string; borrower: Did; payoff: Money; note: string; repaid?: string }
export interface LenderOptions { chains: Did[]; log?: (s: string) => void }

export class Lender {
  constructor(readonly node: Node, readonly opts: LenderOptions) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'loans'); }
  private get file() { return join(this.dir, 'loans.json'); }
  private all(): Record<string, Loan> { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}; }
  loan(property: string): Loan | null { return this.all()[property] ?? null; }
  private save(l: Loan) { writeFileSync(this.file, JSON.stringify({ ...this.all(), [l.property]: l }, null, 2)); }
  /** Выдать кредит под залог (залог в реестре накладывает банк своим заявлением — см. Registry.encumber). */
  lend(l: Omit<Loan, 'repaid'>) { this.save(l); }

  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AoxError('internal', 'у банка нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) };
  }
  /** Котировка заёмщика, где мы — залогодержатель по этому объекту: без неё сумму долга не называем. */
  private authorized(sq: unknown, property: string): Loan {
    const l = this.loan(property);
    if (!l || l.repaid) throw new AoxError('not_found', 'кредита под этот объект нет');
    const q = sq as Quote;
    const t = q?.terms as unknown as SellerQuoteTerms | undefined;
    if (!q || q.issuer !== l.borrower || !verifyQuote(q).ok || t?.property !== property || t.payoff?.lender !== this.did) throw new AoxError('forbidden', 'сумму погашения называем только по котировке заёмщика');
    return l;
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { property?: unknown; seller_quote?: unknown };
        const l = this.authorized(b.seller_quote, String(b.property ?? ''));
        const terms: LenderQuoteTerms = { property: l.property, borrower: l.borrower, payoff: l.payoff, credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('lender') || ctx.roles.length !== 1) throw new AoxError('forbidden', 'мы в сделке только залогодержатель');
        const q = ctx.myQuotes[0];
        if (!q) throw new AoxError('forbidden', 'нет нашей котировки');
        const lt = q.terms as unknown as LenderQuoteTerms;
        const l = this.loan(lt.property);
        if (!l || l.repaid || offer.roles.seller !== l.borrower || l.payoff.amount !== lt.payoff.amount) throw new AoxError('forbidden', 'продаёт не заёмщик или долг другой');
        const sq = offer.quotes.find(x => x.issuer === offer.roles.seller), rq = offer.quotes.find(x => x.issuer === offer.roles.registry);
        if (!sq || !rq) throw new AoxError('forbidden', 'нет котировок продавца и реестра');
        const st = sq.terms as unknown as SellerQuoteTerms, rt = rq.terms as unknown as RegistryQuoteTerms;
        if (st.property !== l.property || st.payoff?.lender !== this.did || rt.statement.property !== l.property) throw new AoxError('forbidden', 'объект не тот');
        if (!rt.statement.encumbrances.some(e => e.kind === 'pledge' && e.by === this.did)) throw new AoxError('forbidden', 'в выписке нет нашего залога');
        const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AoxError('forbidden', 'оплата — через доверенную сеть AOX');
        if (!samePlan(p.plan, salePlan(st, rt))) throw new AoxError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.lender !== lt.deal_key || JSON.stringify(p.pay_to?.lender) !== JSON.stringify(lt.pay_to)) throw new AoxError('forbidden', 'ключ и адрес банка — из котировки');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        const lt = d?.agreement.offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as LenderQuoteTerms | undefined;
        if (!lt) return;
        if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'registered') {
          const l = this.loan(lt.property);
          if (l) this.save({ ...l, repaid: e.escrow });
          this.opts.log?.(`кредит под ${lt.property}: погашен из цены продажи ${e.escrow}`);
          return;
        }
        if (e.kind !== 'line' || e.line?.payout !== LINE.payoff || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        if (e.line.opening.cap !== lt.payoff.amount) { this.opts.log?.(`продажа ${e.escrow}: на погашение заблокировано не столько, сколько долг`); return; }
        const f = await this.node.fact(e.escrow as HashId, PAYOFF_LOCKED, { property: lt.property }, 'lender');
        this.opts.log?.(f.ok ? `продажа ${e.escrow}: погашение заблокировано — залог можно снять при регистрации` : `факт погашения: ${f.error}`);
      },
    };
  }
}
