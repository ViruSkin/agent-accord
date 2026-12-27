// Пример узла продавца (ADR 0078, профиль property/v0): человек или организация (автосалон, застройщик) продаёт то,
// что записано на него в реестре прав. Котировка: цена, срок передачи, документ о собственности, реестр, арбитры.
// Согласие — только по плану профиля с ценой из объявления и реестром, который выдал документ. Увидел в сети цену на
// свою строку — вносит гарантию платы арбитру и подаёт заявку в реестр. Передача вещи — сдача на месте (ADR 0076).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, AUCTION_PROFILE, verifyQuote, presentDocument, selectDisclosures, request, createEnvelope, HttpChannel,
  type Did, type Json, type HashId, type ArbiterFeeCap, type Quote, type ProximityLink, type HeldDocument } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { Lender } from './lender-service.ts';
import { PROFILE, TITLE_FIELDS, LINE, DEFAULT_FEE_CAP, salePlan, earnestLines, extraLines, sellerPart, saleRoles, makeSchedule, samePlan, checkSaleArbiter, actHash,
  type Act, type Kind, type Money, type Geo, type BundleT, type SellerQuoteTerms, type RegistryQuoteTerms, type LenderQuoteTerms, type CreditQuoteTerms, type SalePayment } from './profile.ts';

/** Объявление: объект, цена, место; у машины — марка, модель, год, пробег. Документ о собственности — у продавца. */
export interface Listing { property: string; kind: Kind; description: string; price: Money; location: Geo; title: HeldDocument;
  make?: string; model?: string; year?: number; mileage_km?: number; area_m2?: number;
  /** Вещь в залоге: банк, которому долг гасится из цены (ADR 0080). В каталог не публикуется. */
  payoff?: { lender: Did; url: string } }
export interface SellerOptions {
  chains: Did[];
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Реестр, который выдал документы (там и регистрируют переход). */
  registry: { did: Did; url: string };
  /** Срок передачи вещи от блокировки оплаты. */
  handover_ms: number;
  /** Согласны на предварительный договор: задаток (доля цены), срок остатка, срок встречного задатка. */
  earnest?: { bp: number; due_ms: number; counter_ms: number };
  /** Рассрочка (ADR 0085): первый взнос не меньше down_bp цены, остаток — installments платежей раз в period_ms, rate_bp за период на остаток, отсрочка до просрочки. */
  installments?: { down_bp: number; installments: number; rate_bp: number; period_ms: number; grace_ms: number };
  log?: (s: string) => void;
}
interface DealFile { property: string; buyer: Did; pending?: Act; handed?: Act; requested?: boolean; earnest?: number;
  /** Покупка в кредит: пришла ли часть цены от банка покупателя и от самого покупателя. */
  credit?: boolean; price?: boolean }

export class Seller {
  readonly listings = new Map<string, Listing>();
  /** Ведение рассрочки: тот же модуль, что у банка (график, платежи, просрочка, снятие залога). */
  readonly desk: Lender;
  constructor(readonly node: Node, readonly opts: SellerOptions) {
    mkdirSync(this.dDir, { recursive: true });
    this.desk = new Lender(node, { chains: opts.chains, arbiters: opts.arbiters, ...(opts.installments ? { credit: { ltv_bp: 10_000 - opts.installments.down_bp, ...opts.installments } } : {}), ...(opts.log ? { log: opts.log } : {}) });
  }
  private get deskB() { return this.desk.behavior(); }
  stop() { this.desk.stop(); }
  /** Сделка ведётся модулем кредита: платёж по рассрочке, ставка на торгах, продажа по взысканию (ADR 0085). */
  private deskDeal(offer: { terms: Json; quotes: Quote[] }, profile?: string) {
    if (profile === AUCTION_PROFILE || (offer.terms as Record<string, Json>).credit !== undefined) return true;
    const mine = offer.quotes.find(q => q.issuer === this.node.did)?.terms as Record<string, Json> | undefined;
    return !!mine && mine.warrant !== undefined && mine.debt !== undefined;
  }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'property'); }
  private file(id: string) { return join(this.dDir, `${id.replace(':', '-')}.json`); }
  deal(id: string): DealFile | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as DealFile : null; }
  private save(id: string, d: DealFile) { writeFileSync(this.file(id), JSON.stringify(d, null, 2) + '\n'); }
  private get resFile() { return join(this.dDir, 'reserved.json'); }
  /** Объекты, по которым идёт сделка: второй раз их не продаём. */
  private reserved(): Record<string, string> { return existsSync(this.resFile) ? JSON.parse(readFileSync(this.resFile, 'utf8')) : {}; }
  private setReserved(r: Record<string, string>) { writeFileSync(this.resFile, JSON.stringify(r, null, 2)); }
  list(l: Listing) { this.listings.set(l.property, l); }

  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у продавца нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', 'human']) };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const rb = (req.body ?? {}) as { installment?: unknown; foreclosure?: unknown };
        if (rb.installment || rb.foreclosure || this.desk.auction.isQuote(req)) return this.deskB.quote!(req);
        const b = (req.body ?? {}) as { property?: unknown; preliminary?: unknown; installments?: unknown };
        const l = this.listings.get(String(b.property ?? ''));
        if (!l) throw new AccordError('not_found', 'такого объявления нет');
        const e = this.opts.earnest;
        if (b.preliminary === true && !e) throw new AccordError('forbidden', 'предварительный договор не предлагаем');
        if (this.reserved()[l.property]) throw new AccordError('conflict', 'по этому объекту уже идёт сделка');
        // рассрочка: покупатель просит сумму в долг; не больше доли цены
        let inst: SellerQuoteTerms['installments'];
        if (b.installments !== undefined) {
          const io = this.opts.installments, amount = Number(b.installments);
          if (!io) throw new AccordError('forbidden', 'рассрочку не даём');
          if (b.preliminary === true) throw new AccordError('forbidden', 'рассрочка и задаток в одной сделке — пока нет');
          if (!Number.isSafeInteger(amount) || amount <= 0 || amount > Math.floor(l.price.amount * (10_000 - io.down_bp) / 10_000)) throw new AccordError('forbidden', `первый взнос — не меньше ${io.down_bp / 100}% цены`);
          inst = { amount: { amount, currency: l.price.currency }, schedule: makeSchedule(amount, io.installments, io.rate_bp, io.period_ms) };
        }
        const terms: SellerQuoteTerms = { property: l.property, kind: l.kind, description: l.description, price: l.price, handover_ms: this.opts.handover_ms,
          title: presentDocument(l.title, TITLE_FIELDS) as unknown as Json, registry: this.opts.registry, credential: this.passport(),
          ...(l.payoff ? { payoff: l.payoff } : {}), ...(inst ? { installments: inst } : {}),
          ...(b.preliminary === true && e ? { earnest: { amount: Math.floor(l.price.amount * e.bp / 10_000), due_ms: e.due_ms, counter_ms: e.counter_ms } } : {}),
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (this.deskDeal({ terms: offer.terms, quotes: ctx.myQuotes }, offer.profile)) return this.deskB.accept!(offer, ctx);
        if (!ctx.roles.includes('seller') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в сделке только продавец');
        const q0 = ctx.myQuotes[0]?.terms as unknown as SellerQuoteTerms | undefined;
        const want = saleRoles({ lender: !!q0?.payoff, creditor: !!offer.roles.creditor });
        if (Object.keys(offer.roles).sort().join(',') !== want) throw new AccordError('forbidden', `роли: ${want}`);
        if (q0?.payoff && offer.roles.lender !== q0.payoff.lender) throw new AccordError('forbidden', 'залогодержатель — наш банк');
        if (offer.roles.registry !== this.opts.registry.did) throw new AccordError('forbidden', 'регистрация — в реестре, который выдал документ');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
        const qt = q.terms as unknown as SellerQuoteTerms;
        const rq = offer.quotes.find(x => x.issuer === this.opts.registry.did) as Quote | undefined;
        if (!rq || !verifyQuote(rq, { to: offer.author }).ok) throw new AccordError('forbidden', 'нет котировки реестра');
        const rt = rq.terms as unknown as RegistryQuoteTerms;
        if (rt.statement.property !== qt.property || rt.statement.owner !== this.did) throw new AccordError('forbidden', 'выписка — не на наш объект');
        if (this.reserved()[qt.property]) throw new AccordError('conflict', 'по этому объекту уже идёт сделка');
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as SalePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        try { checkSaleArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (qt.payoff) {
          const lq = offer.quotes.find(x => x.issuer === qt.payoff!.lender);
          const lt = lq?.terms as unknown as LenderQuoteTerms | undefined;
          if (!lq || !verifyQuote(lq, { to: offer.author }).ok || lt?.property !== qt.property || lt.borrower !== this.did) throw new AccordError('forbidden', 'нет котировки нашего банка');
          if (sellerPart(qt, lt.payoff.amount) <= 0) throw new AccordError('forbidden', 'долг больше цены');
        }
        if (offer.roles.creditor) {
          const cq = offer.quotes.find(x => x.issuer === offer.roles.creditor);
          const ct = cq?.terms as unknown as CreditQuoteTerms | undefined;
          if (!cq || !verifyQuote(cq, { to: offer.author }).ok || ct?.property !== qt.property || ct.borrower !== offer.roles.buyer) throw new AccordError('forbidden', 'нет котировки банка покупателя');
        }
        let plan;
        try { plan = salePlan(qt, rt, !!offer.roles.creditor); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, plan)) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.seller !== qt.deal_key || JSON.stringify(p.pay_to?.seller) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter || !p.pay_to?.buyer) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
      },
      concluded: async a => {
        const qt = a.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as SellerQuoteTerms;
        this.setReserved({ ...this.reserved(), [qt.property]: a.offer.id });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const dl = this.node.deals().deal(e.escrow as HashId);
        if (!dl) return;
        if (this.desk.auction.isDeal(e.escrow) || this.deskDeal(dl.agreement.offer, dl.agreement.offer.profile)) return this.deskB.escrow!(e);
        const offer = dl.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as SalePayment;
        const qt = offer.quotes.find(x => x.issuer === this.did)?.terms as unknown as SellerQuoteTerms | undefined;
        if (!qt) return;
        if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'registered') {
          this.listings.delete(qt.property); this.opts.log?.(`продажа ${e.escrow}: ${qt.property} записан на покупателя`);
          // рассрочка: залог у нас записан той же регистрацией — ведём кредит по графику от времени факта
          if (qt.installments && this.desk.loan(qt.property)?.credit?.deal !== e.escrow) this.desk.startCredit({ property: qt.property, borrower: offer.roles.buyer!, payoff: qt.installments.amount, note: `рассрочка, сделка ${e.escrow}`,
            credit: { deal: e.escrow, start: Date.parse(String((e.change.fact as { at?: unknown }).at)), schedule: qt.installments.schedule, paid: [], overdue: [], registry: offer.roles.registry!, registry_url: String(t.registry_url) } });
        }
        if (e.kind === 'closed') { const r = this.reserved(); delete r[qt.property]; this.setReserved(r); }
        if (e.kind !== 'line' || !e.line || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        const credit = !!offer.roles.creditor, E = qt.earnest?.amount ?? 0, EL = earnestLines(qt, credit), XL = extraLines(qt, credit);
        const cq = credit ? offer.quotes.find(x => x.issuer === offer.roles.creditor) : undefined;
        const loan = (cq?.terms as unknown as CreditQuoteTerms | undefined)?.amount.amount ?? 0;
        const lq = qt.payoff ? offer.quotes.find(x => x.issuer === qt.payoff!.lender) : undefined;
        const payoff = (lq?.terms as unknown as LenderQuoteTerms | undefined)?.payoff.amount ?? 0;
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const guarantee = { payout: LINE.arbiter, cap: fee, to: p.pay_to.arbiter! };
        // предварительный договор: задаток пришёл — вносим встречный задаток и гарантию платы арбитру
        if (qt.earnest && e.line.payout === EL.earnest) {
          if (this.deal(e.escrow)) return;
          if (e.line.opening.cap !== E) { this.opts.log?.(`продажа ${e.escrow}: задаток не тот`); return; }
          this.save(e.escrow, { property: qt.property, buyer: offer.roles.buyer!, earnest: E });
          const r = await this.node.deposit(e.escrow as HashId, 'seller', p.currency, [{ payout: EL.counter, cap: E, to: p.pay_to.buyer! }, guarantee]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `продажа ${e.escrow}: задаток получен, встречный внесён` : `встречный задаток не внесён: ${(r as { error?: string }).error}`);
          return;
        }
        // кредит банка покупателя — вторая часть цены: заявку подаём, когда пришли обе
        if (credit && e.line.payout === XL.loan) {
          if (e.line.opening.cap !== loan) { this.opts.log?.(`продажа ${e.escrow}: кредит банка не на ту сумму`); return; }
          const d = this.deal(e.escrow);
          this.save(e.escrow, { ...(d ?? { property: qt.property, buyer: offer.roles.buyer! }), credit: true });
          if (d?.price && !d.requested) await this.requestRegistration(e.escrow as HashId);
          return;
        }
        if (e.line.payout !== LINE.price) return;
        if (e.line.opening.cap !== sellerPart(qt, payoff, loan + (qt.installments?.amount.amount ?? 0))) { this.opts.log?.(`продажа ${e.escrow}: цена заблокирована не та — заявку не подаём`); return; }
        if (!qt.earnest) {
          if (this.deal(e.escrow)?.price) return;
          this.save(e.escrow, { ...(this.deal(e.escrow) ?? { property: qt.property, buyer: offer.roles.buyer! }), price: true });
          // гарантия платы арбитру — до заявки
          const r = await this.node.deposit(e.escrow as HashId, 'seller', p.currency, [guarantee]).catch(err => ({ ok: false, error: (err as Error).message }));
          if (!r.ok) { this.opts.log?.(`гарантия арбитру не внесена: ${(r as { error?: string }).error}`); return; }
        } else if (!this.deal(e.escrow) || this.deal(e.escrow)!.requested) return;
        if (credit && !this.deal(e.escrow)!.credit) return;
        if (this.deal(e.escrow)!.requested) return;
        await this.requestRegistration(e.escrow as HashId);
      },
    };
  }

  /** Заявка в реестр: цена на нашей строке заблокирована полностью — просим записать переход. */
  async requestRegistration(id: HashId) {
    const res = await request(new HttpChannel(this.opts.registry.url), this.node.keys, createEnvelope(this.node.keys, { to: this.opts.registry.did, type: 'property.register', body: { agreement: id } }), 'property.register');
    this.save(id, { ...this.deal(id)!, requested: true });
    this.opts.log?.(`продажа ${id}: заявка в реестре`);
    return res.body as { accepted: boolean; term_ms: number };
  }

  /** Акт передачи: что передаём (ключи, документы), фото, пробег. Покупатель подтверждает встречу под этот акт. */
  handoverAct(id: HashId, o: { items: string[]; photos: string[]; mileage_km?: number }): Act {
    const d = this.deal(id);
    if (!d) throw new Error('сделка не оплачена');
    const act: Act = { property: d.property, items: o.items, photos: o.photos, ...(o.mileage_km !== undefined ? { mileage_km: o.mileage_km } : {}), at: new Date().toISOString() };
    this.save(id, { ...d, pending: act });
    return act;
  }
  /** Передать вещь: встреча с покупателем по ближнему каналу под акт (ADR 0076). */
  async handOver(id: HashId, act: Act, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'buyer', role: 'seller', about: actHash(act) });
    const r = await this.node.fact(id, 'handed', { about: actHash(act), cosign: cosign as unknown as Json }, 'seller');
    if (r.ok) { const { pending: _p, ...rest } = this.deal(id)!; this.save(id, { ...rest, handed: act }); }
    return r;
  }
  /** Отказаться от предварительного договора до оплаты остатка: покупателю задаток назад и встречный задаток. */
  withdraw(id: HashId, reason: string) { return this.node.fact(id, 'withdraw', { reason }, 'seller'); }
  /** Спор — к арбитру. */
  dispute(id: HashId, reason: string) { return this.node.fact(id, 'disputed', { reason }, 'seller'); }
}

/** Опубликовать объявления (схема property). */
export async function publishListings(s: Seller, indexer: Did) {
  for (const l of s.listings.values()) {
    const { title: _t, payoff: _p, ...card } = l;
    await s.node.publish(indexer, 'property', 'property.listing', card as unknown as Json);
  }
}
