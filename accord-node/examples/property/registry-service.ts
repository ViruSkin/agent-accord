// Пример узла реестра прав (ADR 0078, профиль property/v0): записывает владельцев жилья, земли, машин, лодок и
// выдаёт документы о собственности. В сделке перехода права — роль: котировка с выпиской (владелец, обременения),
// пошлиной и сбором; согласие — только если продаёт владелец по реестру и обременений нет; регистрация — когда
// продавец подтвердил, что цена заблокирована, а пошлина и сбор лежат в эскроу: старый документ отозван в сети, новый —
// у покупателя, факт registered с его отпечатком. Обременения: залог — по заявлению залогодержателя, арест — по ордеру.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, verifyCredentialBundle, draftDocument, signDocument, selectDisclosures, replyTo, documentDigest,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, verifyWarrant, type Offer, type Quote, type Did, type Json, type HashId, type TrustFeed, type MessageHandler, type HeldDocument } from 'accord-core';
import { documentRevokeBody, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, TITLE_TYPE, REGISTRY_CLAIM, LINE, FLINE, FORECLOSE, PAYOFF_LOCKED, salePlan, foreclosureSalePlan, samePlan, saleRoles, type ForeclosureQuoteTerms,
  type Kind, type Money, type BundleT, type Encumbrance, type Statement, type RegistryQuoteTerms, type SellerQuoteTerms, type SalePayment } from './profile.ts';

export interface RegistryOptions {
  chains: Did[];
  trust: TrustFeed;
  /** Сбор реестра и пошлина (доля цены, базисные пункты) по закону; срок регистрации. */
  fee: Money; duty_bp: number; term_ms: number;
  /** Что открыть о покупателе для записи (поля паспорта). */
  requires?: string[];
  /** Регистрировать сразу по заявке продавца (машины) или после проверки человеком (register вручную). */
  auto?: boolean;
  /** Суды, чьи ордера реестр исполняет (обращение взыскания, ADR 0083). */
  courts?: Did[];
  log?: (s: string) => void;
}
/** Запись реестра: объект, владелец, действующий документ, обременения. */
interface Rec { property: string; kind: Kind; description: string; owner: Did; title: HeldDocument; encumbrances: Encumbrance[]; history: { owner: Did; at: string; deal?: string }[] }
/** Дело о переходе: объект, стороны, что внесено, заявка продавца. */
interface Case { property: string; seller: Did; buyer: Did; buyer_claims: Record<string, Json>; fee: boolean; duty: boolean; requested: boolean; done?: 'registered' | 'refused';
  /** Банк-залогодержатель (ADR 0080): его залог снимается тем же действием, что записывает переход, — когда погашение заблокировано. */
  lender?: Did; payoff?: boolean;
  /** Банк покупателя (ADR 0081): его залог ставится той же регистрацией. */
  creditor?: Did;
  /** Рассрочка продавца (ADR 0085): залог продавца ставится той же регистрацией. */
  seller_pledge?: boolean;
  /** Продажа по обращению взыскания (ADR 0083): продаёт банк; сколько покупатель доказанно внёс залогом и сколько нужно. */
  foreclosure?: { deposited: number; need: number } }

export class Registry {
  private readonly readyFns: ((id: HashId) => void)[] = [];
  /** Дело готово к регистрации (всё внесено, заявка продавца есть) — для проверки человеком. */
  onReady(fn: (id: HashId) => void) { this.readyFns.push(fn); return () => { const i = this.readyFns.indexOf(fn); if (i >= 0) this.readyFns.splice(i, 1); }; }
  constructor(readonly node: Node, readonly opts: RegistryOptions) { mkdirSync(join(this.dir, 'cases'), { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'property'); }
  private get recFile() { return join(this.dir, 'records.json'); }
  private records(): Record<string, Rec> { return existsSync(this.recFile) ? JSON.parse(readFileSync(this.recFile, 'utf8')) : {}; }
  private saveRec(r: Rec) { writeFileSync(this.recFile, JSON.stringify({ ...this.records(), [r.property]: r }, null, 2)); }
  record(property: string): Rec | null { return this.records()[property] ?? null; }
  private caseFile(id: string) { return join(this.dir, 'cases', `${id.replace(':', '-')}.json`); }
  private case(id: string): Case | null { return existsSync(this.caseFile(id)) ? JSON.parse(readFileSync(this.caseFile(id), 'utf8')) as Case : null; }
  /** Дело по сделке: при согласии оно записано по предложению, дальше — по сделке. */
  private caseFor(id: string): Case | null {
    const c = this.case(id);
    if (c) return c;
    const d = this.node.deals().deal(id as HashId), oc = d ? this.case(d.agreement.offer.id) : null;
    if (oc) this.saveCase(id, oc);
    return oc;
  }
  private saveCase(id: string, c: Case) { writeFileSync(this.caseFile(id), JSON.stringify(c, null, 2) + '\n'); }
  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у реестра нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', REGISTRY_CLAIM]) };
  }
  private issue(owner: Did, r: { property: string; kind: Kind; description: string }): HeldDocument {
    const { document, disclosures } = draftDocument({ type: TITLE_TYPE, holder: owner, fields: { property: r.property, kind: r.kind, description: r.description }, ttlMs: 50 * 365 * 86_400_000, decoys: 2 });
    return { document: signDocument(this.node.keys, document), disclosures, signers: [this.passport()] };
  }

  /** Первичная запись: объект и владелец (новостройка, новая машина). Документ — владельцу. */
  enroll(owner: Did, r: { property: string; kind: Kind; description: string }): HeldDocument {
    if (this.record(r.property)) throw new Error('объект уже записан');
    const title = this.issue(owner, r);
    this.saveRec({ ...r, owner, title, encumbrances: [], history: [{ owner, at: new Date().toISOString() }] });
    return title;
  }
  /** Наложить обременение: залог — по заявлению залогодержателя, арест — по ордеру суда (проверка ордера — вне примера). */
  encumber(property: string, e: Omit<Encumbrance, 'at'>) {
    const r = this.record(property);
    if (!r) throw new Error('нет такого объекта');
    this.saveRec({ ...r, encumbrances: [...r.encumbrances, { ...e, at: new Date().toISOString() }] });
  }
  /** Снять обременение — тем же, кто наложил. */
  lift(property: string, kind: Encumbrance['kind'], by: Did) {
    const r = this.record(property);
    if (!r) throw new Error('нет такого объекта');
    this.saveRec({ ...r, encumbrances: r.encumbrances.filter(x => !(x.kind === kind && x.by === by)) });
  }
  statement(property: string): Statement {
    const r = this.record(property);
    if (!r) throw new AccordError('not_found', 'такого объекта в реестре нет');
    return { property: r.property, kind: r.kind, description: r.description, owner: r.owner, title: documentDigest(r.title.document), encumbrances: r.encumbrances, at: new Date().toISOString() };
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { property?: unknown; price?: Money };
        const st = this.statement(String(b.property ?? ''));
        const price = b.price;
        if (!price || !Number.isSafeInteger(price.amount) || price.amount <= 0 || price.currency !== this.opts.fee.currency) throw new AccordError('bad_request', `price — сумма в ${this.opts.fee.currency}`);
        const terms: RegistryQuoteTerms = { statement: st, price, fee: this.opts.fee, duty: { amount: Math.floor(price.amount * this.opts.duty_bp / 10_000), currency: price.currency },
          term_ms: this.opts.term_ms, requires: { fields: this.opts.requires ?? ['human', 'anchor'] }, credential: this.passport(), deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const sq0 = offer.quotes.find(x => x.issuer === offer.roles.seller)?.terms as Record<string, Json> | undefined;
        if (sq0?.warrant !== undefined) return this.acceptForeclosure(offer, ctx.myQuotes[0]);
        const lender = offer.roles.lender;
        const creditor = offer.roles.creditor;
        const want = saleRoles({ lender: !!lender, creditor: !!creditor });
        if (Object.keys(offer.roles).sort().join(',') !== want || offer.roles.registry !== this.did) throw new AccordError('forbidden', `роли: ${want}`);
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
        const qt = q.terms as unknown as RegistryQuoteTerms;
        const sq = offer.quotes.find(x => x.issuer === offer.roles.seller);
        if (!sq) throw new AccordError('forbidden', 'нет котировки продавца');
        const st = sq.terms as unknown as SellerQuoteTerms;
        // продаёт владелец по реестру, сейчас; обременений нет
        const r = this.record(qt.statement.property);
        if (!r || st.property !== r.property) throw new AccordError('forbidden', 'объект не тот');
        if (r.owner !== offer.roles.seller) throw new AccordError('forbidden', 'продавец — не владелец по реестру');
        // залог банка, которому долг гасится из цены, переход не останавливает; любое другое обременение — да
        if (lender && st.payoff?.lender !== lender) throw new AccordError('forbidden', 'залогодержатель — не тот, что у продавца');
        const blocking = r.encumbrances.filter(e => !(lender && e.kind === 'pledge' && e.by === lender));
        if (blocking.length) throw new AccordError('forbidden', `обременение: ${blocking.map(e => e.kind).join(', ')}`);
        if (lender && !r.encumbrances.some(e => e.kind === 'pledge' && e.by === lender)) throw new AccordError('forbidden', 'залога этого банка нет');
        if (st.price.amount !== qt.price.amount || st.price.currency !== qt.price.currency) throw new AccordError('forbidden', 'цена не та, с которой считали пошлину');
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as SalePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        if (!samePlan(p.plan, salePlan(st, qt, !!creditor))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.registry !== qt.deal_key || JSON.stringify(p.pay_to?.registry) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключ и адрес реестра — из котировки');
        // покупатель — только поля для записи, запечатаны для нас
        const cred = await unseal(t.buyer_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        const v = verifyCredentialBundle(cred, offer.roles.buyer!, this.opts.trust.view);
        if (!v.ok) throw new AccordError('forbidden', `паспорт покупателя: ${v.errors.join('; ')}`);
        for (const f of qt.requires.fields) if (v.claims[f] === undefined) throw new AccordError('forbidden', `для записи нужно поле ${f}`);
        this.saveCase(offer.id, { property: r.property, seller: offer.roles.seller!, buyer: offer.roles.buyer!, buyer_claims: Object.fromEntries(qt.requires.fields.map(f => [f, v.claims[f]!])), fee: false, duty: false, requested: false, ...(lender ? { lender, payoff: false } : {}), ...(creditor ? { creditor } : {}), ...(st.installments ? { seller_pledge: true } : {}) });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        // продажа по взысканию: доказанная сумма залога покупателя (сеть проверила нижнюю границу)
        if (e.kind === 'deposit' && e.change.role === 'buyer') {
          const c = this.caseFor(e.escrow);
          if (!c?.foreclosure) return;
          // сумма — по всем залогам покупателя в сделке (а не прибавкой): повтор события после подключения её не удваивает
          const deposited = (this.node.party?.deal(e.escrow)?.deposits ?? []).filter(x => x.role === 'buyer').reduce((s, x) => s + x.min, 0);
          this.saveCase(e.escrow, { ...c, foreclosure: { ...c.foreclosure, deposited } });
          await this.maybe(e.escrow as HashId);
          return;
        }
        if (e.kind === 'fact') {
          const fc = e.change.fact as { event?: string; role?: string } | null;
          const c = fc?.event === PAYOFF_LOCKED ? this.caseFor(e.escrow) : null;
          if (!c?.lender || c.payoff || fc?.role !== 'lender') return;
          this.saveCase(e.escrow, { ...c, payoff: true });
          await this.maybe(e.escrow as HashId);
          return;
        }
        if (e.kind !== 'line' || e.line?.opening?.recipient.owner !== this.node.payTo().owner) return;
        const c = this.caseFor(e.escrow), d = this.node.deals().deal(e.escrow as HashId);
        if (!c || !d) return;
        const qt = d.agreement.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as RegistryQuoteTerms;
        const L = c.foreclosure ? FLINE : LINE;
        if (e.line.payout === L.fee && e.line.opening.cap === qt.fee.amount) c.fee = true;
        else if (e.line.payout === L.duty && e.line.opening.cap === qt.duty.amount) c.duty = true;
        else { this.opts.log?.(`переход ${e.escrow}: строка не на ту сумму`); return; }
        this.saveCase(e.escrow, c);
        await this.maybe(e.escrow as HashId);
      },
    };
  }

  /** Адрес и ключ владельца — из сделки, которой объект на него записан (реестр был её стороной). */
  ownerOf(property: string): { did: Did; pay_to: unknown } | null {
    const r = this.record(property), deal = r ? [...r.history].reverse().find(h => h.owner === r.owner)?.deal : undefined;
    const a = deal ? this.node.deals().deal(deal as HashId)?.agreement : undefined;
    const p = (a?.offer.terms as Record<string, Json> | undefined)?.payment as unknown as SalePayment | undefined;
    return a && p ? { did: a.offer.roles.buyer!, pay_to: p.pay_to.buyer } : null;
  }
  /** Продажа по взысканию: продаёт банк с ордером в реестре; остаток — владельцу на его адрес из сделки покупки. */
  private async acceptForeclosure(offer: Offer, q: Quote | undefined) {
    if (Object.keys(offer.roles).sort().join(',') !== 'buyer,registry,seller' || offer.roles.registry !== this.did) throw new AccordError('forbidden', 'роли: seller, buyer, registry');
    if (!q) throw new AccordError('forbidden', 'нет нашей котировки');
    const qt = q.terms as unknown as RegistryQuoteTerms;
    const ft = offer.quotes.find(x => x.issuer === offer.roles.seller)!.terms as unknown as ForeclosureQuoteTerms;
    const r = this.record(qt.statement.property);
    if (!r || ft.property !== r.property) throw new AccordError('forbidden', 'объект не тот');
    if (!r.encumbrances.some(e => e.kind === 'foreclosure' && e.by === offer.roles.seller)) throw new AccordError('forbidden', 'у продавца нет права продать по ордеру');
    const other = r.encumbrances.filter(e => e.by !== offer.roles.seller);
    if (other.length) throw new AccordError('forbidden', `обременение: ${other.map(e => e.kind).join(', ')}`);
    if (ft.price.amount !== qt.price.amount) throw new AccordError('forbidden', 'цена не та, с которой считали пошлину');
    const own = this.ownerOf(r.property), t = offer.terms as Record<string, Json>, p = t.payment as unknown as SalePayment | undefined;
    if (!own || own.did !== r.owner || ft.owner !== r.owner || JSON.stringify(own.pay_to) !== JSON.stringify(ft.owner_pay_to)) throw new AccordError('forbidden', 'остаток — не на адрес владельца');
    if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
    if (!samePlan(p.plan, foreclosureSalePlan(ft, qt))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
    if (p.keys?.registry !== qt.deal_key || p.keys?.owner !== r.owner || JSON.stringify(p.pay_to?.registry) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
    const cred = await unseal(t.buyer_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
    const v = verifyCredentialBundle(cred, offer.roles.buyer!, this.opts.trust.view);
    if (!v.ok) throw new AccordError('forbidden', `паспорт покупателя: ${v.errors.join('; ')}`);
    for (const f of qt.requires.fields) if (v.claims[f] === undefined) throw new AccordError('forbidden', `для записи нужно поле ${f}`);
    this.saveCase(offer.id, { property: r.property, seller: offer.roles.seller!, buyer: offer.roles.buyer!, buyer_claims: Object.fromEntries(qt.requires.fields.map(f => [f, v.claims[f]!])),
      fee: false, duty: false, requested: false, foreclosure: { deposited: 0, need: ft.price.amount - (ft.credit?.amount ?? 0) + qt.duty.amount } });
  }

  /** Пошлина и сбор внесены и продавец подал заявку — регистрируем сразу (auto) или ждём проверки человеком. */
  private async maybe(id: HashId) {
    const c = this.case(id);
    if (!c || !c.fee || !c.duty || !c.requested || c.done || (c.lender && !c.payoff)) return;
    if (c.foreclosure && c.foreclosure.deposited < c.foreclosure.need) return;
    this.opts.log?.(`переход ${id}: всё внесено, заявка продавца есть`);
    for (const fn of [...this.readyFns]) { try { fn(id); } catch { /* */ } }
    if (this.opts.auto) await this.register(id).catch(err => this.opts.log?.(`регистрация: ${(err as Error).message}`));
  }
  /** Готово к регистрации: пошлина, сбор и заявка продавца. */
  ready(id: HashId): boolean { const c = this.case(id); return !!c && c.fee && c.duty && c.requested && !c.done && (!c.lender || !!c.payoff) && (!c.foreclosure || c.foreclosure.deposited >= c.foreclosure.need); }

  /**
   * Зарегистрировать переход: обременения проверены ещё раз (появились — отказ), старый документ отозван в сети,
   * новый — у покупателя, факт registered с отпечатком нового документа.
   */
  async register(id: HashId) {
    const c = this.case(id);
    if (!c || !c.fee || !c.duty || !c.requested || (c.lender && !c.payoff) || (c.foreclosure && c.foreclosure.deposited < c.foreclosure.need)) throw new Error('не всё внесено, нет заявки продавца или погашения залога');
    if (c.done) throw new Error('уже решено');
    const r = this.record(c.property)!;
    // по взысканию продаёт банк: владелец — заёмщик, право продать — ордер суда в реестре
    if (c.foreclosure ? !r.encumbrances.some(e => e.kind === 'foreclosure' && e.by === c.seller) : r.owner !== c.seller) return this.refuse(id, 'продавец уже не владелец');
    // залог банка снимается здесь же — погашение заблокировано и уйдёт банку этим же фактом
    const lifted = r.encumbrances.filter(e => !(c.lender && e.kind === 'pledge' && e.by === c.lender) && !(c.foreclosure && (e.kind === 'pledge' || e.kind === 'foreclosure') && e.by === c.seller));
    if (lifted.length) return this.refuse(id, `обременение: ${lifted.map(e => `${e.kind} — ${e.note}`).join('; ')}`);
    const rv = await this.node.party!.client.send('document.revoke', documentRevokeBody(r.title.document));
    if (!rv.ok) throw new Error(`отзыв прежнего документа: ${rv.error}`);
    const title = this.issue(c.buyer, r);
    // покупка в кредит: залог банка покупателя — с той же записью
    const pledged = [...(c.creditor ? [{ kind: 'pledge' as const, by: c.creditor, note: 'кредит на покупку', at: new Date().toISOString() }] : []),
      ...(c.seller_pledge ? [{ kind: 'pledge' as const, by: c.seller, note: 'рассрочка продавца', at: new Date().toISOString() }] : [])];
    this.saveRec({ ...r, owner: c.buyer, title, encumbrances: pledged, history: [...r.history, { owner: c.buyer, at: new Date().toISOString(), deal: id }] });
    const f = await this.node.fact(id, 'registered', { about: documentDigest(title.document) }, 'registry');
    this.saveCase(id, { ...c, done: 'registered' });
    this.opts.log?.(f.ok ? `переход ${id}: ${c.property} записан на покупателя` : `факт регистрации: ${f.error}`);
    return f;
  }
  /** Отказать с причиной: покупателю всё назад. */
  async refuse(id: HashId, reason: string) {
    const c = this.case(id);
    if (c) this.saveCase(id, { ...c, done: 'refused' });
    this.opts.log?.(`переход ${id}: отказ — ${reason}`);
    return this.node.fact(id, 'refused', { reason }, 'registry');
  }

  handlers(): Record<string, MessageHandler> {
    return {
      // заявка продавца: цена заблокирована (её сумму видит только он), просит записать переход
      'property.register': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const c = this.caseFor(id);
        if (!c || c.seller !== env.from) throw new AccordError('forbidden', 'заявку подаёт продавец по этой сделке');
        this.saveCase(id, { ...c, requested: true });
        void this.maybe(id);
        return replyTo(this.node.keys, env, { type: 'property.register', body: { accepted: true, term_ms: this.opts.term_ms } });
      },
      // ордер суда на обращение взыскания (ADR 0083): залогодержатель вправе продать вещь сам
      'property.foreclose': async env => {
        const v = verifyWarrant((env.body as { warrant?: unknown } | null)?.warrant);
        if (!v.ok) throw new AccordError('forbidden', v.errors.join('; '));
        const w = v.warrant, o = w.scope.order;
        if (!(this.opts.courts ?? []).includes(w.issuer) || w.to !== this.did) throw new AccordError('forbidden', 'ордер не нам или не от суда, которому мы подчиняемся');
        if (o?.action !== FORECLOSE || o.for !== env.from) throw new AccordError('forbidden', 'ордер не об обращении взыскания в пользу отправителя');
        const r = this.record(o.object);
        if (!r || !r.encumbrances.some(e => e.kind === 'pledge' && e.by === env.from)) throw new AccordError('forbidden', 'залога отправителя на этом объекте нет');
        if (!r.encumbrances.some(e => e.kind === 'foreclosure' && e.by === env.from)) this.encumber(r.property, { kind: 'foreclosure', by: env.from, note: `ордер ${v.id}` });
        this.opts.log?.(`${r.property}: обращение взыскания по ордеру ${v.id}`);
        return replyTo(this.node.keys, env, { type: 'property.foreclose', body: { accepted: true, warrant: v.id, statement: this.statement(r.property) as unknown as Json } });
      },
      // залогодержатель снимает свой залог (кредит погашен): снимается только залог отправителя
      'property.lift': async env => {
        const b = (env.body ?? {}) as { property?: unknown; kind?: unknown };
        const r = this.record(String(b.property ?? ''));
        if (!r || b.kind !== 'pledge' || !r.encumbrances.some(e => e.kind === 'pledge' && e.by === env.from)) throw new AccordError('forbidden', 'вашего залога на этом объекте нет');
        this.lift(r.property, 'pledge', env.from);
        return replyTo(this.node.keys, env, { type: 'property.lift', body: { lifted: true } });
      },
      // владелец забирает свой документ о собственности
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: Object.values(this.records()).filter(r => r.owner === env.from).map(r => r.title) as unknown as Json }, [env.from]) } as unknown as Json }),
    };
  }
}
