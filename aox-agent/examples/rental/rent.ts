// Аренда байка или машины у агента арендатора (профиль rental/v0, ADR 0013): поиск, котировка с проверкой паспорта
// единицы транспорта, арбитр по жребию, бронь с залогом, подпись актов выдачи и возврата встречей по ближнему каналу (ADR 0026), спор.
import { arbiterQuoteFee, unseal, seal, commonArbiters, openDispute, HttpChannel, selectDisclosures, type Did, type Json, type Quote, type HashId } from 'aox-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, PAYOUT, DEFAULT_FEE_CAP, rentalPlan, checkUnit, drawArbiter, arbiterSeed, actHash, returnAmounts,
  type Act, type OwnerQuoteTerms, type PricePart, type Money } from './profile.ts';
import type { ArbiterFeeCap, MeetingToken, ProximityLink } from 'aox-core';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedRental {
  owner: Did; url: string; quote: Quote; terms: OwnerQuoteTerms; price: PricePart; unit: Record<string, Json>; unit_anchor: string;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/** Котировка по находке (rental.vehicle): даты, цена, залог, паспорт единицы; арбитр — жребием из общих. */
export async function quoteRental(agent: Agent, hit: Hit, o: { from: Date; days: number; arbiters: ArbiterChoice }): Promise<CheckedRental> {
  if (!hit.url) throw new Error('у арендодателя неизвестен адрес');
  const plate = (hit.record.body as { plate: string }).plate;
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { plate, from: o.from.toISOString(), days: o.days });
  const t = quote.terms as unknown as OwnerQuoteTerms;
  const view = (await agent.trust()).view;
  const u = checkUnit(t.unit, { owner: hit.author, view });
  if (!u.ok) throw new Error(`транспорт не прошёл проверку: ${u.errors.join('; ')}`);
  if (u.claims.plate !== plate) throw new Error('паспорт — на другой транспорт');
  const price = await unseal(t.price as never, agent.keys) as unknown as PricePart;
  if (price.total.amount !== price.per_day.amount * t.days) throw new Error('итог не равен цене за дни');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestQuote(a.did, a.url, { profile: PROFILE, total: price.total as unknown as Json })); } catch { /* */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: arbiterSeed(t.plate, quote.id) });
  if (!pick) throw new Error('нет общего арбитра с подходящей платой — без арбитра аренда невозможна');
  return { owner: hit.author, url: hit.url, quote, terms: t, price, unit: u.claims, unit_anchor: u.anchor,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/** Бронь: паспорт арендатора (права, якорь) — только арендодателю; оплата за дни и залог — в эскроу сети. */
export async function bookRental(agent: Agent, r: CheckedRental, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('у арендатора нет паспорта');
  const ref = `rental:${r.quote.id}`;
  const me = agent.dealKey(ref);
  const at = r.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: OwnerQuoteTerms['pay_to'] };
  const terms = {
    plate: r.terms.plate, from: r.terms.from, days: r.terms.days, owner_url: r.url,
    renter_credential: await seal({ credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor', 'license_a', 'license_b']) } as unknown as Json, [r.owner]),
    price: await seal(r.price as unknown as Json, [agent.did, r.owner]),
    arbiter_pool: r.arbiter_pool, arbiter_quotes: r.arbiter_quotes as unknown as Json, arbiter_fee_cap: r.arbiter_fee_cap as unknown as Json, arbiter_url: r.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: r.price.total.currency, plan: rentalPlan(r.terms.plan),
      keys: { renter: me, owner: r.terms.deal_key, arbiter: at.deal_key }, pay_to: { renter: agent.payTo(), owner: r.terms.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { renter: agent.did, owner: r.owner, arbiter: r.arbiter.did }, terms,
    quotes: [r.quote, r.arbiter.quote], urls: { [r.owner]: r.url, [r.arbiter.did]: r.arbiter.url } });
  if (!res.ok) throw new Error(`арендодатель не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: r.price.total.amount, to: r.terms.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  const d = await agent.deals.deposit(res.id, [{ payout: PAYOUT.deposit, cap: r.price.deposit.amount, to: r.terms.pay_to }], 'renter');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return res.id;
}

/** Проверить акт выдачи до подписи: акт этого транспорта. */
export function checkHandover(act: Act, r: CheckedRental) {
  if (act.kind !== 'handover' || act.plate !== r.terms.plate) throw new Error('это не акт выдачи этого транспорта');
}
/** Проверить акт возврата до подписи: агент сам пересчитывает дни, плату и доплату — неверный акт не подпишет. */
export function checkReturn(act: Act, handover: Act, r: CheckedRental) {
  if (act.kind !== 'return' || act.plate !== r.terms.plate) throw new Error('это не акт возврата этого транспорта');
  const want = returnAmounts({ handed_at: handover.at, returned_at: act.at, days: r.terms.days, per_day: r.price.per_day.amount, day_ms: r.terms.plan.day_ms });
  if (act.days_used !== want.days_used || act.rent !== want.rent || act.overtime !== want.overtime)
    throw new Error(`в акте неверные суммы: дней ${act.days_used}, плата ${act.rent}, доплата ${act.overtime}; должно быть ${want.days_used}, ${want.rent}, ${want.overtime}`);
}
/**
 * Встреча при выдаче (ближний канал, ADR 0026): человек посмотрел фото и согласен — устройство подтверждает встречу
 * только под этот акт. Арендодатель с другим актом подтверждения не получит. null — отказ.
 */
export async function signHandover(agent: Agent, id: HashId, act: Act, r: CheckedRental, link: ProximityLink): Promise<MeetingToken | null> {
  checkHandover(act, r);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'owner' && q.about === h);
}
/** Встреча при возврате: суммы акта пересчитаны; подтверждение — только под этот акт. */
export async function signReturn(agent: Agent, id: HashId, act: Act, handover: Act, r: CheckedRental, link: ProximityLink): Promise<MeetingToken | null> {
  checkReturn(act, handover, r);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'owner' && q.about === h);
}

/** Спор — к арбитру: факт «спор» останавливает автоматику, залог — плата арбитру (платит проигравший), заявление. */
export async function disputeRental(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такой аренды');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, OwnerQuoteTerms['pay_to']> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: PAYOUT.arbiter, cap: fee, to: pay.arbiter! }], 'renter');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}
