// Пример узла банка-залогодержателя (ADR 0080, профиль property/v0): вещь в залоге по кредиту продаётся, долг гасится
// из цены. Сумму погашения банк называет только покупателю, который пришёл с котировкой заёмщика на этот объект (в ней
// банк указан как залогодержатель). В сделке — роль lender: согласие, если продаёт заёмщик по этому кредиту; увидел в
// сети на своей строке ровно сумму погашения — факт payoff_locked: реестр может снять залог тем же действием, что
// записывает переход. Деньги банку — по факту реестра registered, отказ реестра — банку ничего, залог остаётся.
// Тот же банк кредитует покупателя (ADR 0081): роль creditor, часть цены — залогом банка на строке продавцу, залог
// банка реестр ставит той же регистрацией; после неё кредит записан на покупателя — вещь можно перепродать с погашением.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AoxError, verifyQuote, selectDisclosures, type Did, type Json, type HashId, type Quote } from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, LINE, PAYOFF_LOCKED, salePlan, samePlan, extraLines, sellerPart,
  type Money, type BundleT, type LenderQuoteTerms, type CreditQuoteTerms, type SellerQuoteTerms, type RegistryQuoteTerms, type SalePayment } from './profile.ts';

/** Кредит под залог: объект, заёмщик, остаток долга к погашению. */
export interface Loan { property: string; borrower: Did; payoff: Money; note: string; repaid?: string }
export interface LenderOptions {
  chains: Did[];
  /** Кредит на покупку: не больше доли цены (базисные пункты); нет — не кредитуем. */
  credit?: { ltv_bp: number };
  log?: (s: string) => void;
}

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
        if ((req.body as { credit?: unknown } | null)?.credit) return this.creditQuote(req.from, req.body as never, req.id);
        const b = (req.body ?? {}) as { property?: unknown; seller_quote?: unknown };
        const l = this.authorized(b.seller_quote, String(b.property ?? ''));
        const terms: LenderQuoteTerms = { property: l.property, borrower: l.borrower, payoff: l.payoff, credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (ctx.roles.length === 1 && ctx.roles[0] === 'creditor') return this.acceptCredit(offer, ctx.myQuotes[0]);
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
        if (!samePlan(p.plan, salePlan(st, rt, !!offer.roles.creditor))) throw new AoxError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.lender !== lt.deal_key || JSON.stringify(p.pay_to?.lender) !== JSON.stringify(lt.pay_to)) throw new AoxError('forbidden', 'ключ и адрес банка — из котировки');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (d?.agreement.offer.roles.creditor === this.did) return this.creditEvent(e, d.agreement.offer);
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

  // ---------- кредит на покупку (ADR 0081) ----------

  /** Вещь, на которую дают кредит: котировки продавца и реестра настоящие, обременений, кроме залога банка продавца, нет. */
  private creditTarget(st: SellerQuoteTerms | undefined, rt: RegistryQuoteTerms | undefined, property: string): string | null {
    if (!st || !rt || st.property !== property || rt.statement.property !== property) return 'котировки — не на этот объект';
    if (rt.statement.owner === undefined || st.price.amount !== rt.price.amount) return 'цена не та, с которой считал реестр';
    if (rt.statement.encumbrances.some(e => !(st.payoff && e.kind === 'pledge' && e.by === st.payoff.lender))) return 'вещь с обременением';
    return null;
  }
  private async creditQuote(from: Did, b: { credit?: { property?: unknown; amount?: unknown }; seller_quote?: unknown; registry_quote?: unknown }, rid: string) {
    const lim = this.opts.credit;
    if (!lim) throw new AoxError('not_found', 'кредиты на покупку не выдаём');
    const sq = b.seller_quote as Quote, rq = b.registry_quote as Quote;
    if (!sq || !rq || !verifyQuote(sq).ok || !verifyQuote(rq).ok) throw new AoxError('bad_request', '{ credit: { property, amount }, seller_quote, registry_quote }');
    const st = sq.terms as unknown as SellerQuoteTerms, rt = rq.terms as unknown as RegistryQuoteTerms;
    const property = String(b.credit?.property ?? ''), amount = Number(b.credit?.amount);
    const bad = this.creditTarget(st, rt, property);
    if (bad) throw new AoxError('forbidden', bad);
    if (st.earnest) throw new AoxError('forbidden', 'кредит и задаток в одной сделке — пока нет');
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > Math.floor(st.price.amount * lim.ltv_bp / 10_000)) throw new AoxError('forbidden', `кредит — не больше ${lim.ltv_bp / 100}% цены`);
    const terms: CreditQuoteTerms = { property, borrower: from, amount: { amount, currency: st.price.currency }, credential: this.passport(), deal_key: this.node.dealKey(`quote:${rid}`), pay_to: this.node.payTo() };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  private async acceptCredit(offer: { roles: Record<string, Did>; quotes: Quote[]; terms: Json }, q: Quote | undefined) {
    if (!q) throw new AoxError('forbidden', 'нет нашей котировки');
    const ct = q.terms as unknown as CreditQuoteTerms;
    if (offer.roles.buyer !== ct.borrower) throw new AoxError('forbidden', 'кредит — заёмщику из котировки');
    const st = offer.quotes.find(x => x.issuer === offer.roles.seller)?.terms as unknown as SellerQuoteTerms | undefined;
    const rt = offer.quotes.find(x => x.issuer === offer.roles.registry)?.terms as unknown as RegistryQuoteTerms | undefined;
    const bad = this.creditTarget(st, rt, ct.property);
    if (bad) throw new AoxError('forbidden', bad);
    const lt = offer.roles.lender ? offer.quotes.find(x => x.issuer === offer.roles.lender)?.terms as unknown as LenderQuoteTerms | undefined : undefined;
    if (sellerPart(st!, lt?.payoff.amount ?? 0, ct.amount.amount) <= 0) throw new AoxError('forbidden', 'покупатель должен платить свою часть');
    const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment | undefined;
    if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AoxError('forbidden', 'оплата — через доверенную сеть AOX');
    if (!samePlan(p.plan, salePlan(st!, rt!, true))) throw new AoxError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
    if (p.keys?.creditor !== ct.deal_key || JSON.stringify(p.pay_to?.creditor) !== JSON.stringify(ct.pay_to) || JSON.stringify(p.pay_to?.seller) !== JSON.stringify(st!.pay_to)) throw new AoxError('forbidden', 'ключи и адреса — из котировок');
  }
  /** Сделка открыта — вносим кредит на строку продавцу; переход записан — кредит за покупателем, вещь в нашем залоге. */
  private async creditEvent(e: DealEvent, offer: { roles: Record<string, Did>; quotes: Quote[]; terms: Json }) {
    const ct = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as CreditQuoteTerms | undefined;
    if (!ct) return;
    const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment;
    if (e.kind === 'opened') {
      const st = offer.quotes.find(x => x.issuer === offer.roles.seller)!.terms as unknown as SellerQuoteTerms;
      const r = await this.node.deposit(e.escrow as HashId, 'creditor', p.currency, [{ payout: extraLines(st, true).loan!, cap: ct.amount.amount, to: p.pay_to.seller! }]).catch(err => ({ ok: false, error: (err as Error).message }));
      this.opts.log?.(r.ok ? `покупка ${e.escrow}: кредит внесён` : `кредит не внесён: ${(r as { error?: string }).error}`);
    } else if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'registered') {
      this.lend({ property: ct.property, borrower: ct.borrower, payoff: ct.amount, note: `кредит на покупку, сделка ${e.escrow}` });
      this.opts.log?.(`кредит под ${ct.property}: выдан, залог записан`);
    }
  }
}
