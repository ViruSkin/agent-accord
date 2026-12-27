// Переход права у агента покупателя (профиль property/v0, ADR 0078): котировка продавца с документом о собственности,
// свежая выписка из реестра (в его котировке) — владелец тот же, документ действующий, обременений нет; полная цена —
// цена, пошлина и сбор; арбитр жребием. Покупка — всё в эскроу, деньги уходят по факту реестра. Передача вещи —
// встреча только под акт на этот объект (ADR 0076). Новый документ о собственности агент забирает сам.
import { arbiterQuoteFee, seal, verifyWarrant, commonArbiters, openDispute, HttpChannel, selectDisclosures, verifyCredentialBundle, documentDigest,
  type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type MeetingToken, type ProximityLink, type HeldDocument } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, TITLE_TYPE, REGISTRY_CLAIM, LINE, DEFAULT_FEE_CAP, salePlan, sellerPart, extraLines, scheduleOk, foreclosureSalePlan, debtDue, FLINE, FORECLOSE, type ForeclosureQuoteTerms, timingOf, timingOk, earnestOk, checkTitle, drawArbiter, actHash,
  type Act, type Money, type SellerQuoteTerms, type RegistryQuoteTerms, type LenderQuoteTerms, type CreditQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedSale {
  seller: Did; url: string; quote: Quote; terms: SellerQuoteTerms;
  registry: { did: Did; url: string; quote: Quote; terms: RegistryQuoteTerms };
  /** Вещь в залоге: банк и сумма погашения из цены (ADR 0080). */
  lender?: { did: Did; url: string; quote: Quote; terms: LenderQuoteTerms };
  /** Покупка в кредит: банк покупателя и сумма кредита (ADR 0081). */
  credit?: { did: Did; url: string; quote: Quote; terms: CreditQuoteTerms };
  /** Полная цена: цена продавцу, пошлина, сбор реестра (из неё кредит банка покупателя платит банк). */
  total: Money;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/**
 * Котировка по объявлению (property.listing): документ о собственности продавца подписан реестром; выписка реестра
 * свежая — владелец тот же ключ, документ тот же (не отозван и не заменён), обременений нет; цена — как в объявлении.
 */
export async function quoteProperty(agent: Agent, hit: Hit, o: { arbiters: ArbiterChoice; preliminary?: boolean; credit?: { bank: Did; url: string; amount: number }; installments?: number }): Promise<CheckedSale> {
  if (o.installments !== undefined && (o.credit || o.preliminary)) throw new Error('рассрочка вместе с кредитом или задатком — пока нет');
  if (o.credit && o.preliminary) throw new Error('кредит и задаток в одной сделке — пока нет');
  if (!hit.url) throw new Error('у продавца неизвестен адрес');
  const card = hit.record.body as unknown as { property: string; price: Money };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { property: card.property, ...(o.preliminary ? { preliminary: true } : {}), ...(o.installments !== undefined ? { installments: o.installments } : {}) });
  const t = quote.terms as unknown as SellerQuoteTerms;
  if (t.property !== card.property) throw new Error('котировка — не на этот объект');
  if (!!o.preliminary !== !!t.earnest || !earnestOk(t)) throw new Error(o.preliminary ? 'продавец не предложил предварительный договор с понятным задатком' : 'задатка не просили');
  if (t.price.amount !== card.price.amount || t.price.currency !== card.price.currency) throw new Error('цена не как в объявлении');
  const view = (await agent.trust()).view;
  const sv = verifyCredentialBundle(t.credential, hit.author, view);
  if (!sv.ok) throw new Error(`паспорт продавца: ${sv.errors.join('; ')}`);
  const title = checkTitle(t.title, { seller: hit.author, property: t.property, view });
  if (!title.ok) throw new Error(`документ о собственности: ${title.errors.join('; ')}`);
  if (title.registry !== t.registry.did) throw new Error('регистрировать предлагают не в том реестре, что выдал документ');
  // выписка — у реестра напрямую, сейчас
  const rq = await agent.deals.requestQuote(t.registry.did, t.registry.url, { property: t.property, price: t.price } as unknown as Json);
  const rt = rq.terms as unknown as RegistryQuoteTerms;
  const rv = verifyCredentialBundle(rt.credential, t.registry.did, view);
  if (!rv.ok || rv.claims[REGISTRY_CLAIM] !== true) throw new Error('реестр — не реестр прав');
  const st = rt.statement;
  if (st.property !== t.property) throw new Error('выписка — на другой объект');
  if (st.owner !== hit.author) throw new Error('по реестру владелец — не продавец');
  if (st.title !== title.digest) throw new Error('документ продавца уже не действует: в реестре другой');
  // залог банка продавца — не помеха: долг гасится из цены, залог снимается при регистрации (ADR 0080)
  const lend = t.payoff;
  const blocking = st.encumbrances.filter(e => !(lend && e.kind === 'pledge' && e.by === lend.lender));
  if (blocking.length) throw new Error(`обременение: ${blocking.map(e => `${e.kind} — ${e.note}`).join('; ')}`);
  let lender: CheckedSale['lender'];
  if (lend) {
    if (!st.encumbrances.some(e => e.kind === 'pledge' && e.by === lend.lender)) throw new Error('в выписке нет залога банка, которому продавец просит гасить долг');
    const lq = await agent.deals.requestQuote(lend.lender, lend.url, { property: t.property, seller_quote: quote } as unknown as Json);
    const lt = lq.terms as unknown as LenderQuoteTerms;
    const lv = verifyCredentialBundle(lt.credential, lend.lender, view);
    if (!lv.ok || lv.claims.organization !== true) throw new Error('залогодержатель — не проверенная организация');
    if (lt.property !== t.property || lt.borrower !== hit.author || lt.payoff.currency !== t.price.currency) throw new Error('котировка банка — не по этому кредиту');
    if (sellerPart(t, lt.payoff.amount) <= 0) throw new Error('долг продавца больше цены — из цены его не погасить');
    lender = { did: lend.lender, url: lend.url, quote: lq, terms: lt };
  }
  let credit: CheckedSale['credit'];
  if (o.credit) {
    const cq = await agent.deals.requestQuote(o.credit.bank, o.credit.url, { credit: { property: t.property, amount: o.credit.amount }, seller_quote: quote, registry_quote: rq } as unknown as Json);
    const ct = cq.terms as unknown as CreditQuoteTerms;
    const cv = verifyCredentialBundle(ct.credential, o.credit.bank, view);
    if (!cv.ok || cv.claims.organization !== true) throw new Error('банк — не проверенная организация');
    if (ct.property !== t.property || ct.borrower !== agent.did || ct.amount.amount !== o.credit.amount || ct.amount.currency !== t.price.currency) throw new Error('кредит банка — не тот, что просили');
    if (!scheduleOk(ct.schedule, ct.amount.amount)) throw new Error('график погашения не сходится с суммой кредита');
    credit = { did: o.credit.bank, url: o.credit.url, quote: cq, terms: ct };
  }
  // рассрочка продавца: сумма — та, что просили, график сходится
  if ((o.installments ?? null) !== (t.installments?.amount.amount ?? null) || (t.installments && (t.installments.amount.currency !== t.price.currency || !scheduleOk(t.installments.schedule, t.installments.amount.amount)))) throw new Error('рассрочка продавца — не та, что просили');
  if (sellerPart(t, lender?.terms.payoff.amount ?? 0, (credit?.terms.amount.amount ?? 0) + (t.installments?.amount.amount ?? 0)) <= 0) throw new Error('своя часть цены должна быть больше нуля');
  if (rt.price.amount !== t.price.amount || rt.fee.currency !== t.price.currency || rt.duty.currency !== t.price.currency) throw new Error('пошлина посчитана не с той цены');
  const timing = timingOf(t, rt);
  if (!timingOk(timing)) throw new Error('срок передачи должен быть позже срока регистрации');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [], refused: string[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, t.price)); } catch (e) { refused.push((e as Error).message); }   // недоступен или отказал
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error(`нет общего арбитра с подходящей платой — без арбитра сделки нет${refused.length ? ` (отказ арбитра: ${refused.join('; ')})` : ''}`);
  return { seller: hit.author, url: hit.url, quote, terms: t, registry: { did: t.registry.did, url: t.registry.url, quote: rq, terms: rt }, ...(lender ? { lender } : {}), ...(credit ? { credit } : {}),
    total: { amount: t.price.amount + rt.duty.amount + rt.fee.amount, currency: t.price.currency },
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/** Купить: поля паспорта для записи — запечатаны для реестра; цена, пошлина и сбор — в эскроу до регистрации. */
export async function buyProperty(agent: Agent, c: CheckedSale, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  if (!cred?.credential || !cred.disclosures) throw new Error('у покупателя нет паспорта');
  const ref = `property:${c.quote.id}`;
  const at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: SellerQuoteTerms['pay_to'] };
  const rt = c.registry.terms;
  const terms = {
    property: c.terms.property, seller_url: c.url, registry_url: c.registry.url, ...(c.credit ? { creditor_url: c.credit.url } : {}),
    buyer_credential: await seal({ credential: cred.credential, disclosures: selectDisclosures(cred.disclosures, rt.requires.fields) } as unknown as Json, [c.registry.did]),
    arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes as unknown as Json, arbiter_fee_cap: c.arbiter_fee_cap as unknown as Json, arbiter_url: c.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: c.total.currency, plan: salePlan(c.terms, rt, !!c.credit),
      keys: { buyer: agent.dealKey(ref), seller: c.terms.deal_key, registry: rt.deal_key, arbiter: at.deal_key, ...(c.lender ? { lender: c.lender.terms.deal_key } : {}), ...(c.credit ? { creditor: c.credit.terms.deal_key } : {}) },
      pay_to: { buyer: agent.payTo(), seller: c.terms.pay_to, registry: rt.pay_to, arbiter: at.pay_to, ...(c.lender ? { lender: c.lender.terms.pay_to } : {}), ...(c.credit ? { creditor: c.credit.terms.pay_to } : {}) } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, seller: c.seller, registry: c.registry.did, arbiter: c.arbiter.did, ...(c.lender ? { lender: c.lender.did } : {}), ...(c.credit ? { creditor: c.credit.did } : {}) }, terms,
    quotes: [c.quote, c.registry.quote, ...(c.lender ? [c.lender.quote] : []), ...(c.credit ? [c.credit.quote] : []), c.arbiter.quote],
    urls: { [c.seller]: c.url, [c.registry.did]: c.registry.url, [c.arbiter.did]: c.arbiter.url, ...(c.lender ? { [c.lender.did]: c.lender.url } : {}), ...(c.credit ? { [c.credit.did]: c.credit.url } : {}) } });
  if (!res.ok) throw new Error(`сделка не собралась: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  // предварительный договор — сразу только задаток; иначе — цена, сбор и пошлина
  const f = await agent.deals.fund(res.id, c.terms.earnest ? [{ cap: c.terms.earnest.amount, to: c.terms.pay_to }] : restLines(c.terms, rt, c.lender?.terms, (c.credit?.terms.amount.amount ?? 0) + (c.terms.installments?.amount.amount ?? 0)));
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  return res.id;
}
/** Цена продавцу (без погашения и задатка), сбор, пошлина; с залогом — погашение банку. */
const restLines = (s: SellerQuoteTerms, r: RegistryQuoteTerms, l?: LenderQuoteTerms, loan = 0) => [
  { payout: LINE.price, cap: sellerPart(s, l?.payoff.amount, loan), to: s.pay_to }, { payout: LINE.fee, cap: r.fee.amount, to: r.pay_to }, { payout: LINE.duty, cap: r.duty.amount, to: r.pay_to },
  ...(l ? [{ payout: LINE.payoff, cap: l.payoff.amount, to: l.pay_to }] : [])];

/** Предварительный договор: внести остаток (цена без задатка, сбор, пошлина) — к сроку из котировки. */
export async function payRest(agent: Agent, id: HashId) {
  const { offer } = sale(agent, id);
  const s = offer.quotes.find(q => q.issuer === offer.roles.seller)!.terms as unknown as SellerQuoteTerms;
  const r = offer.quotes.find(q => q.issuer === offer.roles.registry)!.terms as unknown as RegistryQuoteTerms;
  if (!s.earnest) throw new Error('это не предварительный договор');
  const l = offer.roles.lender ? offer.quotes.find(q => q.issuer === offer.roles.lender)!.terms as unknown as LenderQuoteTerms : undefined;
  const d = await agent.deals.deposit(id, restLines(s, r, l), 'buyer');
  if (!d.ok) throw new Error(`остаток не внесён: ${d.error}`);
}
/** Отказаться от предварительного договора до оплаты остатка: задаток останется у продавца. */
export async function withdrawSale(agent: Agent, id: HashId, reason: string) {
  const r = await agent.deals.fact(id, 'withdraw', { reason });
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
}

const sale = (agent: Agent, id: HashId) => {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такой сделки');
  const t = a.offer.terms as Record<string, Json>;
  return { offer: a.offer, property: String(t.property), registry: a.offer.roles.registry!, registryUrl: String(t.registry_url) };
};

/** Передача: устройство покупателя подтверждает встречу только под акт на этот объект. null — отказ. */
export async function signHandover(agent: Agent, id: HashId, act: Act, link: ProximityLink): Promise<MeetingToken | null> {
  if (act.property !== sale(agent, id).property) throw new Error(`в акте объект «${act.property}», а покупаем другой`);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'seller' && q.about === h);
}

/** Отпечаток нового документа из факта реестра (null — ещё не записано). */
export const registeredDigest = (agent: Agent, id: HashId): string | null =>
  ((agent.party?.deal(id)?.facts ?? []).find(x => x.event === 'registered' && x.role === 'registry')?.data as { about?: string } | undefined)?.about ?? null;

/** Забрать новый документ о собственности: он должен совпасть с отпечатком в сети. */
export async function collectTitle(agent: Agent, id: HashId): Promise<HeldDocument> {
  const digest = registeredDigest(agent, id);
  if (!digest) throw new Error('переход ещё не записан');
  const s = sale(agent, id);
  await agent.fetchDocuments(s.registry, s.registryUrl);
  const h = agent.documents.list(TITLE_TYPE).find(x => documentDigest(x.document) === digest);
  if (!h) throw new Error('реестр не отдал документ, отпечаток которого записан в сети');
  return h;
}

/** Спор — к арбитру: плата арбитру в залог, заявление. */
export async function disputeSale(agent: Agent, id: HashId, reason: string) {
  const { offer } = sale(agent, id);
  const t = offer.terms as Record<string, Json>, arb = offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const pay = t.payment as unknown as { pay_to: Record<string, SellerQuoteTerms['pay_to']> };
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: LINE.arbiter, cap: arbiterQuoteFee(q), to: pay.pay_to.arbiter! }], 'buyer');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

// ---------- покупка на продаже по обращению взыскания (ADR 0083) ----------

export interface CheckedForeclosure { bank: Did; url: string; quote: Quote; terms: ForeclosureQuoteTerms; registry: { did: Did; url: string; quote: Quote; terms: RegistryQuoteTerms }; total: Money }

/**
 * Котировка банка, который продаёт заложенную вещь по ордеру суда: ордер подписан судом, о взыскании этой вещи в пользу
 * банка; выписка реестра свежая — владелец тот, кого банк назвал, обременения — только залог и взыскание этого банка.
 * Сделка без арбитра: продажа по ордеру, спор — с судом.
 */
export async function quoteForeclosure(agent: Agent, o: { bank: Did; url: string; property: string; courts: Did[]; credit?: number }): Promise<CheckedForeclosure> {
  const quote = await agent.deals.requestQuote(o.bank, o.url, { foreclosure: o.property } as unknown as Json);
  const t = quote.terms as unknown as ForeclosureQuoteTerms;
  if (t.property !== o.property) throw new Error('котировка — не на этот объект');
  const w = verifyWarrant(t.warrant);
  if (!w.ok) throw new Error(`ордер: ${w.errors.join('; ')}`);
  if (!o.courts.includes(w.warrant.issuer) || w.warrant.to !== t.registry.did || w.warrant.scope.order?.action !== FORECLOSE || w.warrant.scope.order.object !== o.property || w.warrant.scope.order.for !== o.bank) throw new Error('ордер не о взыскании этой вещи в пользу банка');
  const view = (await agent.trust()).view;
  const rq = await agent.deals.requestQuote(t.registry.did, t.registry.url, { property: t.property, price: t.price } as unknown as Json);
  const rt = rq.terms as unknown as RegistryQuoteTerms;
  const rv = verifyCredentialBundle(rt.credential, t.registry.did, view);
  if (!rv.ok || rv.claims[REGISTRY_CLAIM] !== true) throw new Error('реестр — не реестр прав');
  const st = rt.statement;
  if (st.property !== t.property || st.owner !== t.owner) throw new Error('по реестру владелец другой');
  if (!st.encumbrances.some(e => e.kind === 'foreclosure' && e.by === o.bank)) throw new Error('в реестре нет обращения взыскания банком');
  const other = st.encumbrances.filter(e => e.by !== o.bank);
  if (other.length) throw new Error(`обременение: ${other.map(e => `${e.kind} — ${e.note}`).join('; ')}`);
  if (t.debt.amount >= t.price.amount || rt.price.amount !== t.price.amount) throw new Error('цена или долг не сходятся');
  // задаток торгов: зачтён ровно наш, не больше долга
  if ((t.credit?.amount ?? 0) !== (o.credit ?? 0) || (t.credit && (t.credit.currency !== t.price.currency || t.credit.amount > t.debt.amount))) throw new Error('зачёт задатка не тот');
  return { bank: o.bank, url: o.url, quote, terms: t, registry: { did: t.registry.did, url: t.registry.url, quote: rq, terms: rt },
    total: { amount: t.price.amount - (t.credit?.amount ?? 0) + rt.fee.amount + rt.duty.amount, currency: t.price.currency } };
}

/** Купить: при открытии — сбор реестра; долг банку, остаток владельцу и пошлину — одним залогом (сеть докажет сумму). */
export async function buyForeclosure(agent: Agent, c: CheckedForeclosure, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  if (!cred?.credential || !cred.disclosures) throw new Error('у покупателя нет паспорта');
  const ref = `foreclosure:${c.quote.id}`, rt = c.registry.terms, t = c.terms;
  const terms = {
    property: t.property, seller_url: c.url, registry_url: c.registry.url,
    buyer_credential: await seal({ credential: cred.credential, disclosures: selectDisclosures(cred.disclosures, rt.requires.fields) } as unknown as Json, [c.registry.did]),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: c.total.currency, plan: foreclosureSalePlan(t, rt),
      // владелец — не сторона соглашения, но его ключ в сделке: он видит её и забирает остаток
      keys: { buyer: agent.dealKey(ref), seller: t.deal_key, registry: rt.deal_key, owner: t.owner },
      pay_to: { buyer: agent.payTo(), seller: t.pay_to, registry: rt.pay_to, owner: t.owner_pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, seller: c.bank, registry: c.registry.did }, terms,
    quotes: [c.quote, c.registry.quote], urls: { [c.bank]: c.url, [c.registry.did]: c.registry.url } });
  if (!res.ok) throw new Error(`сделка не собралась: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: rt.fee.amount, to: rt.pay_to }]);
  if (!f.ok) throw new Error(`сбор не заблокирован: ${f.error}`);
  const d = await agent.deals.deposit(res.id, [
    { payout: FLINE.debt, cap: debtDue(t), to: t.pay_to }, { payout: FLINE.surplus, cap: t.price.amount - t.debt.amount, to: t.owner_pay_to },
    { payout: FLINE.duty, cap: rt.duty.amount, to: rt.pay_to }], 'buyer');
  if (!d.ok) throw new Error(`оплата не внесена: ${d.error}`);
  return res.id;
}
