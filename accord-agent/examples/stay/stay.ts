// Гостиницы у агента гостя (профиль stay/v0, ADR 0077): котировка на даты с проверкой права хозяина (лицензия или
// документ о собственности) и полной цены, арбитр жребием, бронь — проживание строками по ступеням отмены и залог гостя
// в эскроу сети, отмена фактом, заселение и выезд — встреча по ближнему каналу только под акт (ADR 0076), цифровой
// ключ — документ у гостя, спор.
import { arbiterQuoteFee, unseal, seal, commonArbiters, openDispute, HttpChannel, selectDisclosures, verifyCredentialBundle, request, createEnvelope, presentDocument,
  type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type MeetingToken, type ProximityLink, type HeldDocument, type DocumentPresentation } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, KEY_TYPE, DEFAULT_FEE_CAP, stayPlan, stayLines, payoutsOf, priceOk, tiersOk, drawArbiter, checkRight, actHash,
  type Act, type Money, type HostQuoteTerms, type PricePart } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedStay {
  host: Did; url: string; quote: Quote; terms: HostQuoteTerms; price: PricePart; right: 'license' | 'title';
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/**
 * Котировка на даты по находке (stay.room): право хозяина принимать гостей, полная цена (строки сходятся с итогом,
 * на месте — ничего сверх), правила отмены, арбитр — жребием из общих.
 */
export async function quoteStay(agent: Agent, hit: Hit, o: { checkin: string; nights: number; guests: number; arbiters: ArbiterChoice }): Promise<CheckedStay> {
  if (!hit.url) throw new Error('у хозяина неизвестен адрес');
  const room = (hit.record.body as unknown as { code: string }).code;
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { room, checkin: o.checkin, nights: o.nights, guests: o.guests });
  const t = quote.terms as unknown as HostQuoteTerms;
  if (t.room !== room || t.nights !== o.nights || t.guests !== o.guests || Date.parse(t.checkin) !== Date.parse(o.checkin)) throw new Error('котировка — не на этот номер или даты');
  const view = (await agent.trust()).view;
  const right = checkRight({ host: hit.author, property: t.property, credential: t.credential, ...(t.title !== undefined ? { title: t.title } : {}), view, verify: verifyCredentialBundle });
  if (!right.ok) throw new Error(`право принимать гостей не подтверждено: ${right.errors.join('; ')}`);
  const price = await unseal(t.price as never, agent.keys) as unknown as PricePart;
  if (!priceOk(price) || price.nights !== o.nights) throw new Error('цена не сходится: строки и итог');
  const listed = (hit.record.body as unknown as { price_from: Money }).price_from;
  if (price.night.currency !== listed.currency) throw new Error('цена не в той валюте, что в каталоге');
  if (!tiersOk(t.cancel, t.timing) || stayLines(price.total.amount, t.cancel).some(l => l.amount <= 0)) throw new Error('правила отмены не сходятся');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, { amount: price.total.amount + price.deposit.amount, currency: price.total.currency })); } catch { /* недоступен */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id });
  if (!pick) throw new Error('нет общего арбитра с подходящей платой — без арбитра бронь невозможна');
  return { host: hit.author, url: hit.url, quote, terms: t, price, right: right.how,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/**
 * Забронировать: паспорт гостя — только поля по закону, запечатан для хозяина; проживание — строками по ступеням
 * отмены; залог гостя — ночь (за невыезд) и остальное (под ущерб) — в эскроу, а не на карте и не паспортом.
 */
export async function bookStay(agent: Agent, c: CheckedStay, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  if (!cred?.credential || !cred.disclosures) throw new Error('у гостя нет паспорта');
  const ref = `stay:${c.quote.id}`;
  const at = c.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: HostQuoteTerms['pay_to'] };
  const lines = stayLines(c.price.total.amount, c.terms.cancel);
  const terms = {
    room: c.terms.room, checkin: c.terms.checkin, nights: c.terms.nights, host_url: c.url,
    guest_credential: await seal({ credential: cred.credential, disclosures: selectDisclosures(cred.disclosures, c.terms.requires.fields) } as unknown as Json, [c.host]),
    price: await seal(c.price as unknown as Json, [agent.did, c.host]),
    arbiter_pool: c.arbiter_pool, arbiter_quotes: c.arbiter_quotes as unknown as Json, arbiter_fee_cap: c.arbiter_fee_cap as unknown as Json, arbiter_url: c.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: c.price.total.currency, plan: stayPlan(c.terms.timing, c.terms.cancel, lines),
      keys: { guest: agent.dealKey(ref), host: c.terms.deal_key, arbiter: at.deal_key }, pay_to: { guest: agent.payTo(), host: c.terms.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { guest: agent.did, host: c.host, arbiter: c.arbiter.did }, terms,
    quotes: [c.quote, c.arbiter.quote], urls: { [c.host]: c.url, [c.arbiter.did]: c.arbiter.url } });
  if (!res.ok) throw new Error(`хозяин не принял бронь: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, lines.map(l => ({ cap: l.amount, to: c.terms.pay_to })));
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  const P = payoutsOf(lines.length);
  const d = await agent.deals.deposit(res.id, [{ payout: P.overstay, cap: c.price.night.amount, to: c.terms.pay_to }, { payout: P.damage, cap: c.price.deposit.amount - c.price.night.amount, to: c.terms.pay_to }], 'guest');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return res.id;
}

const booking = (agent: Agent, id: HashId) => {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такой брони');
  const q = a.offer.quotes.find(x => x.issuer === a.offer.roles.host)!;
  return { host: a.offer.roles.host!, url: String((a.offer.terms as Record<string, Json>).host_url), terms: q.terms as unknown as HostQuoteTerms, offer: a.offer };
};

/** Отменить бронь до заселения: что вернётся — решают ступени в плане, а не хозяин. */
export async function cancelStay(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'cancel', {});
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
}
/** Забрать у хозяина акт, который предстоит подтвердить встречей. */
export async function fetchAct(agent: Agent, id: HashId): Promise<{ pending: Act | null; checkin: Act | null }> {
  const b = booking(agent, id);
  const res = await request(new HttpChannel(b.url), agent.keys, createEnvelope(agent.keys, { to: b.host, type: 'stay.act', body: { agreement: id } }), 'stay.act');
  return res.body as unknown as { pending: Act | null; checkin: Act | null };
}
/** Заселение: устройство подтверждает встречу только под акт с той категорией, что в брони. null — отказ. */
export async function signCheckin(agent: Agent, id: HashId, act: Act, link: ProximityLink): Promise<MeetingToken | null> {
  const b = booking(agent, id);
  if (act.kind !== 'checkin') throw new Error('это не акт заселения');
  if (act.room_type !== b.terms.room_type) throw new Error(`в акте категория «${act.room_type}», а забронирована «${b.terms.room_type}»`);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'host' && q.about === h);
}
/** Выезд: акт на тот номер, где жили. */
export async function signCheckout(agent: Agent, id: HashId, act: Act, link: ProximityLink): Promise<MeetingToken | null> {
  const { checkin } = await fetchAct(agent, id);
  if (act.kind !== 'checkout' || !checkin || act.room !== checkin.room) throw new Error('это не акт выезда из нашего номера');
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'host' && q.about === h);
}
/** Цифровой ключ брони: документ у гостя (данные доступа открываются только его ключом). */
export async function keyOf(agent: Agent, id: HashId): Promise<HeldDocument | null> {
  const b = booking(agent, id);
  await agent.fetchDocuments(b.host, b.url);
  for (const h of agent.documents.list(KEY_TYPE)) {
    const f = Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as Record<string, Json>;
    if (f.booking === id) { await unseal(f.access as never, agent.keys); return h; }
  }
  return null;
}
/** Предъявить ключ замку по ближнему каналу: номер и срок, без данных доступа. */
export const presentKey = (h: HeldDocument): DocumentPresentation => presentDocument(h, ['booking', 'room', 'from', 'until']);

/** Спор — к арбитру: залог — плата арбитру, заявление. */
export async function disputeStay(agent: Agent, id: HashId, reason: string) {
  const b = booking(agent, id);
  const t = b.offer.terms as Record<string, Json>, arb = b.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = t.payment as unknown as { pay_to: Record<string, HostQuoteTerms['pay_to']>; plan: { payouts: unknown[] } };
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: pay.plan.payouts.length - 1, cap: fee, to: pay.pay_to.arbiter! }], 'guest');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}
