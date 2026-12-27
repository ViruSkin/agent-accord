// Пример узла банка-залогодержателя (ADR 0080, профиль property/v0): вещь в залоге по кредиту продаётся, долг гасится
// из цены. Сумму погашения банк называет только покупателю, который пришёл с котировкой заёмщика на этот объект (в ней
// банк указан как залогодержатель). В сделке — роль lender: согласие, если продаёт заёмщик по этому кредиту; увидел в
// сети на своей строке ровно сумму погашения — факт payoff_locked: реестр может снять залог тем же действием, что
// записывает переход. Деньги банку — по факту реестра registered, отказ реестра — банку ничего, залог остаётся.
// Тот же банк кредитует покупателя (ADR 0081): роль creditor, часть цены — залогом банка на строке продавцу, залог
// банка реестр ставит той же регистрацией; после неё кредит записан на покупателя — вещь можно перепродать с погашением.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, AUCTION_PROFILE, verifyQuote, selectDisclosures, request, createEnvelope, HttpChannel, type Did, type Json, type HashId, type Quote } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import { nodeAuctioneer } from '../../src/auction.ts';
import type { Auctioneer } from 'accord-core';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, LINE, FLINE, debtDue, PAYOFF_LOCKED, foreclosureSalePlan, salePlan, samePlan, extraLines, sellerPart, makeSchedule, installmentPlan, installmentDue, creditRest,
  type Money, type BundleT, type LenderQuoteTerms, type CreditQuoteTerms, type CreditSchedule, type InstallmentQuoteTerms, type ForeclosureQuoteTerms, type Statement, type SellerQuoteTerms, type RegistryQuoteTerms, type SalePayment } from './profile.ts';

/** Кредит под залог: объект, заёмщик, остаток долга к погашению. */
export interface Loan { property: string; borrower: Did; payoff: Money; note: string; repaid?: string;
  /** Кредит на покупку (ADR 0082): сделка покупки, время регистрации, график, оплаченные и просроченные платежи. */
  credit?: { deal: string; start: number; schedule: CreditSchedule; paid: number[]; overdue: number[]; registry: Did; registry_url: string };
  /** Обращение взыскания (ADR 0083): ордер суда, цена продажи, выписка на момент ордера. */
  sale?: { warrant: Json; price: number; statement: Statement; auction?: string; requested?: string };
  foreclosed?: string }
export interface LenderOptions {
  chains: Did[];
  /** Арбитры для торгов (живой список). */
  arbiters?: Did[];
  /** Кредит на покупку: не больше доли цены (базисные пункты), число платежей, проценты за период на остаток, период, отсрочка до просрочки. */
  credit?: { ltv_bp: number; installments: number; rate_bp: number; period_ms: number; grace_ms: number };
  log?: (s: string) => void;
}

export class Lender {
  private readonly overdueFns: ((o: { property: string; k: number }) => void)[] = [];
  private readonly repaidFns: ((property: string) => void)[] = [];
  /** Платёж по графику просрочен — разовый триггер в момент срока с отсрочкой (что делать дальше — решает банк, вне примера). */
  onOverdue(fn: (o: { property: string; k: number }) => void) { this.overdueFns.push(fn); }
  /** Кредит погашен и залог снят. */
  onRepaid(fn: (property: string) => void) { this.repaidFns.push(fn); }
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); this.auction.stop(); }
  /** Торги (ADR 0084): продажа по взысканию — тому, кто дал больше. */
  readonly auction: Auctioneer;
  constructor(readonly node: Node, readonly opts: LenderOptions) {
    mkdirSync(this.dir, { recursive: true });
    this.auction = nodeAuctioneer(node, { chains: opts.chains, arbiters: opts.arbiters ?? [], ...(opts.log ? { log: opts.log } : {}) });
  }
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
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у банка нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) };
  }
  /** Котировка заёмщика, где мы — залогодержатель по этому объекту: без неё сумму долга не называем. */
  private authorized(sq: unknown, property: string): Loan {
    const l = this.loan(property);
    if (!l || l.repaid) throw new AccordError('not_found', 'кредита под этот объект нет');
    const q = sq as Quote;
    const t = q?.terms as unknown as SellerQuoteTerms | undefined;
    if (!q || q.issuer !== l.borrower || !verifyQuote(q).ok || t?.property !== property || t.payoff?.lender !== this.did) throw new AccordError('forbidden', 'сумму погашения называем только по котировке заёмщика');
    return l;
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        if (this.auction.isQuote(req)) return this.auction.quote(req);
        if ((req.body as { credit?: unknown } | null)?.credit) return this.creditQuote(req.from, req.body as never, req.id);
        if ((req.body as { foreclosure?: unknown } | null)?.foreclosure) return this.foreclosureQuote(String((req.body as { foreclosure: unknown }).foreclosure), req.id, req.from);
        if ((req.body as { installment?: unknown } | null)?.installment) return this.installmentQuote(req.from, (req.body as { installment: { credit?: unknown; k?: unknown } }).installment, req.id);
        const b = (req.body ?? {}) as { property?: unknown; seller_quote?: unknown };
        const l = this.authorized(b.seller_quote, String(b.property ?? ''));
        const terms: LenderQuoteTerms = { property: l.property, borrower: l.borrower, payoff: l.payoff, credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (offer.profile === AUCTION_PROFILE) return this.auction.accept(offer, ctx);
        if (ctx.roles.length === 1 && ctx.roles[0] === 'seller') return this.acceptForeclosureSale(offer, ctx.myQuotes[0]);
        if (ctx.roles.length === 1 && ctx.roles[0] === 'creditor') {
          if ((offer.terms as Record<string, Json>).credit !== undefined) return this.acceptInstallment(offer, ctx.myQuotes[0]);
          return this.acceptCredit(offer, ctx.myQuotes[0]);
        }
        if (!ctx.roles.includes('lender') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в сделке только залогодержатель');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
        const lt = q.terms as unknown as LenderQuoteTerms;
        const l = this.loan(lt.property);
        if (!l || l.repaid || offer.roles.seller !== l.borrower || l.payoff.amount !== lt.payoff.amount) throw new AccordError('forbidden', 'продаёт не заёмщик или долг другой');
        const sq = offer.quotes.find(x => x.issuer === offer.roles.seller), rq = offer.quotes.find(x => x.issuer === offer.roles.registry);
        if (!sq || !rq) throw new AccordError('forbidden', 'нет котировок продавца и реестра');
        const st = sq.terms as unknown as SellerQuoteTerms, rt = rq.terms as unknown as RegistryQuoteTerms;
        if (st.property !== l.property || st.payoff?.lender !== this.did || rt.statement.property !== l.property) throw new AccordError('forbidden', 'объект не тот');
        if (!rt.statement.encumbrances.some(e => e.kind === 'pledge' && e.by === this.did)) throw new AccordError('forbidden', 'в выписке нет нашего залога');
        const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        if (!samePlan(p.plan, salePlan(st, rt, !!offer.roles.creditor))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.lender !== lt.deal_key || JSON.stringify(p.pay_to?.lender) !== JSON.stringify(lt.pay_to)) throw new AccordError('forbidden', 'ключ и адрес банка — из котировки');
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        if (this.auction.isDeal(e.escrow)) return this.auction.escrow(e);
        const d = this.node.deals().deal(e.escrow as HashId);
        if (d?.agreement.offer.roles.seller === this.did) return this.saleEvent(e, d.agreement.offer);
        if (d?.agreement.offer.roles.creditor === this.did) {
          if ((d.agreement.offer.terms as Record<string, Json>).credit !== undefined) return this.installmentEvent(e, d.agreement.offer);
          return this.creditEvent(e, d.agreement.offer);
        }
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
        if (this.node.hasFact(e.escrow, PAYOFF_LOCKED, 'lender')) return;  // уже подали (повтор)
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
    if (!lim) throw new AccordError('not_found', 'кредиты на покупку не выдаём');
    const sq = b.seller_quote as Quote, rq = b.registry_quote as Quote;
    if (!sq || !rq || !verifyQuote(sq).ok || !verifyQuote(rq).ok) throw new AccordError('bad_request', '{ credit: { property, amount }, seller_quote, registry_quote }');
    const st = sq.terms as unknown as SellerQuoteTerms, rt = rq.terms as unknown as RegistryQuoteTerms;
    const property = String(b.credit?.property ?? ''), amount = Number(b.credit?.amount);
    const bad = this.creditTarget(st, rt, property);
    if (bad) throw new AccordError('forbidden', bad);
    if (st.earnest) throw new AccordError('forbidden', 'кредит и задаток в одной сделке — пока нет');
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > Math.floor(st.price.amount * lim.ltv_bp / 10_000)) throw new AccordError('forbidden', `кредит — не больше ${lim.ltv_bp / 100}% цены`);
    const terms: CreditQuoteTerms = { property, borrower: from, amount: { amount, currency: st.price.currency },
      schedule: makeSchedule(amount, lim.installments, lim.rate_bp, lim.period_ms), credential: this.passport(), deal_key: this.node.dealKey(`quote:${rid}`), pay_to: this.node.payTo() };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  private async acceptCredit(offer: { roles: Record<string, Did>; quotes: Quote[]; terms: Json }, q: Quote | undefined) {
    if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
    const ct = q.terms as unknown as CreditQuoteTerms;
    if (offer.roles.buyer !== ct.borrower) throw new AccordError('forbidden', 'кредит — заёмщику из котировки');
    const st = offer.quotes.find(x => x.issuer === offer.roles.seller)?.terms as unknown as SellerQuoteTerms | undefined;
    const rt = offer.quotes.find(x => x.issuer === offer.roles.registry)?.terms as unknown as RegistryQuoteTerms | undefined;
    const bad = this.creditTarget(st, rt, ct.property);
    if (bad) throw new AccordError('forbidden', bad);
    const lt = offer.roles.lender ? offer.quotes.find(x => x.issuer === offer.roles.lender)?.terms as unknown as LenderQuoteTerms | undefined : undefined;
    if (sellerPart(st!, lt?.payoff.amount ?? 0, ct.amount.amount) <= 0) throw new AccordError('forbidden', 'покупатель должен платить свою часть');
    const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment | undefined;
    if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
    if (!samePlan(p.plan, salePlan(st!, rt!, true))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
    if (p.keys?.creditor !== ct.deal_key || JSON.stringify(p.pay_to?.creditor) !== JSON.stringify(ct.pay_to) || JSON.stringify(p.pay_to?.seller) !== JSON.stringify(st!.pay_to)) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
  }
  /** Сделка открыта — вносим кредит на строку продавцу; переход записан — кредит за покупателем, вещь в нашем залоге. */
  private async creditEvent(e: DealEvent, offer: { roles: Record<string, Did>; quotes: Quote[]; terms: Json }) {
    const ct = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as CreditQuoteTerms | undefined;
    if (!ct) return;
    const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment;
    if (e.kind === 'opened') {
      const st = offer.quotes.find(x => x.issuer === offer.roles.seller)!.terms as unknown as SellerQuoteTerms;
      if (this.node.hasLine(e.escrow, extraLines(st, true).loan!, 'creditor')) return;   // кредит уже внесён (повтор)
      const r = await this.node.deposit(e.escrow as HashId, 'creditor', p.currency, [{ payout: extraLines(st, true).loan!, cap: ct.amount.amount, to: p.pay_to.seller! }]).catch(err => ({ ok: false, error: (err as Error).message }));
      this.opts.log?.(r.ok ? `покупка ${e.escrow}: кредит внесён` : `кредит не внесён: ${(r as { error?: string }).error}`);
    } else if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'registered') {
      if (this.loanByDeal(e.escrow)) return;                             // кредит уже ведём (повтор)
      // график — от времени факта регистрации: его же видит агент заёмщика
      const start = Date.parse(String((e.change.fact as { at?: unknown }).at));
      const t = offer.terms as Record<string, Json>;
      this.lend({ property: ct.property, borrower: ct.borrower, payoff: ct.amount, note: `кредит на покупку, сделка ${e.escrow}`,
        credit: { deal: e.escrow, start, schedule: ct.schedule, paid: [], overdue: [], registry: offer.roles.registry!, registry_url: String(t.registry_url) } } as Loan);
      this.armOverdue(ct.property);
      this.opts.log?.(`кредит под ${ct.property}: выдан, залог записан`);
    }
  }

  // ---------- обращение взыскания (ADR 0083) ----------

  /**
   * Ордер суда получен (просрочка доказана в суде — вне протокола): отдать его реестру — тот отмечает обращение
   * взыскания, и банк выставляет вещь на продажу по цене price. Из цены — долг, остаток — владельцу.
   */
  async foreclose(property: string, warrant: Json, how: { price: number } | { auction: { deposit: number; close_ms: number; reveal_ms: number; pay_ms: number; min_price?: number } }) {
    const l = this.loan(property);
    if (!l?.credit || l.repaid) throw new Error('кредита под этот объект нет');
    // с торгов — минимальная цена не ниже долга плюс единица: остаток владельцу и долг банку покрыты
    const price = 'price' in how ? how.price : Math.max(how.auction.min_price ?? 0, l.payoff.amount + 1);
    if (price <= l.payoff.amount) throw new Error('цена ниже долга — продажа не покроет долг (вне примера)');
    const res = await request(new HttpChannel(l.credit.registry_url), this.node.keys, createEnvelope(this.node.keys, { to: l.credit.registry, type: 'property.foreclose', body: { warrant } }), 'property.foreclose');
    const body = res.body as { accepted?: boolean; statement?: Statement };
    if (!body.accepted || !body.statement) throw new Error('реестр не принял ордер');
    clearTimeout(this.timers.get(property)); this.timers.delete(property);
    let auction: string | undefined;
    if ('auction' in how) {
      auction = `foreclosure:${property}:${Date.now()}`;
      this.auction.open({ lot: auction, currency: l.payoff.currency, min_price: price, deposit: how.auction.deposit, closes_at: new Date(Date.now() + how.auction.close_ms).toISOString(), reveal_ms: how.auction.reveal_ms, pay_ms: how.auction.pay_ms });
    }
    this.save({ ...l, sale: { warrant, price, statement: body.statement, ...(auction ? { auction } : {}) } });
    this.opts.log?.(`${property}: обращение взыскания, ${auction ? `торги ${auction} от ${price}` : `продажа за ${price}`}`);
    return auction;
  }
  private foreclosureQuote(property: string, rid: string, from: Did) {
    const l = this.loan(property);
    if (!l?.credit || !l.sale || l.repaid) throw new AccordError('not_found', 'такой продажи нет');
    // с торгов — только победителю и по цене из итога
    let price = l.sale.price, credit: number | undefined;
    if (l.sale.auction) {
      const w = this.auction.winner(l.sale.auction);
      if (!w) throw new AccordError('conflict', 'торги ещё не закончены или победителя нет');
      if (w.bidder !== from) throw new AccordError('forbidden', 'торги выиграл другой участник');
      price = w.price; credit = this.auction.due(l.sale.auction)!.credit;   // задаток победителя — в счёт долга
    }
    const a = this.node.deals().deal(l.credit.deal as HashId)?.agreement;
    const p = (a?.offer.terms as Record<string, Json> | undefined)?.payment as unknown as SalePayment | undefined;
    if (!a || !p) throw new AccordError('internal', 'нет сделки покупки');
    const st = l.sale.statement;
    const terms: ForeclosureQuoteTerms = { property, kind: st.kind, description: st.description, price: { amount: price, currency: l.payoff.currency }, debt: l.payoff,
      owner: a.offer.roles.buyer!, owner_pay_to: p.pay_to.buyer!, warrant: l.sale.warrant, registry: { did: l.credit.registry, url: l.credit.registry_url },
      credential: this.passport(), deal_key: this.node.dealKey(`quote:${rid}`), pay_to: this.node.payTo(), ...(credit ? { credit: { amount: credit, currency: l.payoff.currency } } : {}) };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  private async acceptForeclosureSale(offer: { roles: Record<string, Did>; quotes: Quote[]; terms: Json }, q: Quote | undefined) {
    if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
    const ft = q.terms as unknown as ForeclosureQuoteTerms;
    const l = this.loan(ft.property);
    if (!l?.sale || l.repaid || Object.keys(offer.roles).sort().join(',') !== 'buyer,registry,seller' || offer.roles.registry !== l.credit?.registry) throw new AccordError('forbidden', 'роли: buyer, seller, registry нашего реестра');
    const rq = offer.quotes.find(x => x.issuer === offer.roles.registry);
    if (!rq) throw new AccordError('forbidden', 'нет котировки реестра');
    const p = (offer.terms as Record<string, Json>).payment as unknown as SalePayment | undefined;
    if (!p || !this.opts.chains.includes(p.chain) || !samePlan(p.plan, foreclosureSalePlan(ft, rq.terms as unknown as RegistryQuoteTerms))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
    if (p.keys?.seller !== ft.deal_key || JSON.stringify(p.pay_to?.seller) !== JSON.stringify(ft.pay_to)) throw new AccordError('forbidden', 'ключ и адрес банка — из котировки');
  }
  /** Долг заблокирован на нашей строке — заявка в реестр; переход записан — кредит закрыт взысканием. */
  private async saleEvent(e: DealEvent, offer: { quotes: Quote[] }) {
    const ft = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as ForeclosureQuoteTerms | undefined;
    const l = ft ? this.loan(ft.property) : null;
    if (!ft || !l?.credit) return;
    // выкуп сорвался (реестр отказал или не успел) — задаток победителю назад
    if (e.kind === 'refundable' && e.line?.payout === FLINE.debt && l.sale?.auction) { await this.auction.settle(l.sale.auction); return; }
    if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'registered') {
      if (l.foreclosed === e.escrow) return;                             // повтор после подключения
      this.save({ ...l, repaid: e.escrow, foreclosed: e.escrow });
      if (l.sale?.auction) await this.auction.credit(l.sale.auction);
      this.opts.log?.(`${ft.property}: продан по взысканию, долг погашен из цены`);
      for (const fn of [...this.repaidFns]) fn(ft.property);
      return;
    }
    if (e.kind !== 'line' || e.line?.payout !== FLINE.debt || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
    if (e.line.opening.cap !== debtDue(ft)) { this.opts.log?.(`продажа ${e.escrow}: долг заблокирован не тот`); return; }
    if (l.sale?.auction) await this.auction.bought(l.sale.auction);
    if (l.sale?.requested === e.escrow) return;                          // заявку уже подали
    if (l.sale) this.save({ ...l, sale: { ...l.sale, requested: e.escrow } });
    await request(new HttpChannel(l.credit.registry_url), this.node.keys, createEnvelope(this.node.keys, { to: l.credit.registry, type: 'property.register', body: { agreement: e.escrow } }), 'property.register');
  }

  /**
   * Начать вести кредит по графику (рассрочка продавца, ADR 0085: продавец — сам кредитор): запись о кредите и разовый
   * триггер просрочки. Дальше — те же платежи, досрочное погашение и снятие залога, что у банка.
   */
  startCredit(l: Loan) { this.save(l); this.armOverdue(l.property); }

  // ---------- погашение по графику (ADR 0082) ----------

  private loanByDeal(deal: string): Loan | null { return Object.values(this.all()).find(l => l.credit?.deal === deal) ?? null; }
  private next(l: Loan): number | null { const c = l.credit!; for (let k = 0; k < c.schedule.amounts.length; k++) if (!c.paid.includes(k)) return k; return null; }
  private async installmentQuote(from: Did, b: { credit?: unknown; k?: unknown }, rid: string) {
    const l = this.loanByDeal(String(b.credit ?? ''));
    if (!l?.credit || l.repaid || l.borrower !== from) throw new AccordError('not_found', 'такого кредита у вас нет');
    const k = b.k === 'rest' ? 'rest' as const : Number(b.k);
    // платят по порядку: только следующий неоплаченный платёж или весь остаток
    if (k !== 'rest' && k !== this.next(l)) throw new AccordError('conflict', `платить нужно платёж ${(this.next(l) ?? 0) + 1}`);
    const amount = k === 'rest' ? creditRest(l.credit.schedule, l.credit.paid) : l.credit.schedule.amounts[k]!;
    const terms: InstallmentQuoteTerms = { credit: l.credit.deal, k, amount: { amount, currency: l.payoff.currency }, deal_key: this.node.dealKey(`quote:${rid}`), pay_to: this.node.payTo() };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }
  private async acceptInstallment(offer: { roles: Record<string, Did>; terms: Json }, q: Quote | undefined) {
    if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
    const it = q.terms as unknown as InstallmentQuoteTerms, t = offer.terms as Record<string, Json>;
    if (Object.keys(offer.roles).sort().join(',') !== 'borrower,creditor') throw new AccordError('forbidden', 'в платеже роли borrower и creditor');
    if (t.credit !== it.credit || t.k !== it.k) throw new AccordError('forbidden', 'платёж — не по нашей котировке');
    const l = this.loanByDeal(it.credit);
    if (!l?.credit || l.repaid || l.borrower !== offer.roles.borrower || (it.k !== 'rest' && l.credit.paid.includes(it.k))) throw new AccordError('conflict', 'этот платёж не нужен');
    const p = t.payment as unknown as SalePayment | undefined;
    if (!p || !this.opts.chains.includes(p.chain) || !samePlan(p.plan, installmentPlan())) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
    if (p.keys?.creditor !== it.deal_key || JSON.stringify(p.pay_to?.creditor) !== JSON.stringify(it.pay_to)) throw new AccordError('forbidden', 'ключ и адрес банка — из котировки');
  }
  private async installmentEvent(e: DealEvent, offer: { quotes: Quote[]; terms: Json }) {
    if (e.kind !== 'line' || e.line?.payout !== 0 || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
    const it = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as InstallmentQuoteTerms | undefined;
    const l = it ? this.loanByDeal(it.credit) : null;
    if (!it || !l?.credit || l.repaid) return;
    if (e.line.opening.cap !== it.amount.amount) { this.opts.log?.(`платёж ${e.escrow} по кредиту — не на сумму из котировки`); return; }
    const c = l.credit, n = c.schedule.amounts.length;
    const paid = it.k === 'rest' ? Array.from({ length: n }, (_, k) => k) : [...new Set([...c.paid, it.k])].sort((a, b) => a - b);
    const done = paid.length === n;
    // остаток к погашению — по нему банк ответит, если вещь продадут с залогом (ADR 0080)
    this.save({ ...l, payoff: { ...l.payoff, amount: creditRest(c.schedule, paid) }, credit: { ...c, paid }, ...(done ? { repaid: e.escrow } : {}) });
    this.opts.log?.(`кредит под ${l.property}: ${it.k === 'rest' ? 'погашен досрочно' : `платёж ${it.k + 1} из ${n}`}`);
    if (!done) return this.armOverdue(l.property);
    clearTimeout(this.timers.get(l.property)); this.timers.delete(l.property);
    // кредит погашен — снимаем свой залог в реестре
    const r = await request(new HttpChannel(c.registry_url), this.node.keys, createEnvelope(this.node.keys, { to: c.registry, type: 'property.lift', body: { property: l.property, kind: 'pledge' } }), 'property.lift').catch(err => ({ body: { error: (err as Error).message } }));
    this.opts.log?.(`кредит под ${l.property}: залог снят — ${JSON.stringify(r.body)}`);
    for (const fn of [...this.repaidFns]) fn(l.property);
  }
  /** Разовый триггер на срок следующего платежа с отсрочкой: не оплачен — просрочка. */
  private armOverdue(property: string) {
    clearTimeout(this.timers.get(property)); this.timers.delete(property);
    const l = this.loan(property), k = l?.credit && !l.repaid ? this.next(l) : null;
    if (!l?.credit || k === null) return;
    const at = installmentDue(l.credit.start, l.credit.schedule, k) + (this.opts.credit?.grace_ms ?? 0);
    this.timers.set(property, setTimeout(() => {
      this.timers.delete(property);
      const x = this.loan(property);
      if (!x?.credit || x.repaid || x.credit.paid.includes(k)) return;
      this.save({ ...x, credit: { ...x.credit, overdue: [...new Set([...x.credit.overdue, k])] } });
      this.opts.log?.(`кредит под ${property}: платёж ${k + 1} просрочен`);
      for (const fn of [...this.overdueFns]) fn({ property, k });
    }, Math.max(0, Math.min(at - Date.now(), 2 ** 31 - 1))));
  }
}
