// Аренда байка или машины у агента арендатора (профиль rental/v0, ADR 0013): поиск, котировка с проверкой паспорта
// единицы транспорта, арбитр по жребию, бронь с залогом, подпись актов выдачи и возврата встречей по ближнему каналу (ADR 0026), спор.
import { arbiterQuoteFee, unseal, seal, commonArbiters, openDispute, HttpChannel, selectDisclosures, type Did, type Json, type Quote, type HashId } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, PAYOUT, DEFAULT_FEE_CAP, rentalPlan, checkUnit, drawArbiter, arbiterSeed, actHash, returnAmounts,
  type Act, type OwnerQuoteTerms, type PricePart, type Money } from './profile.ts';
import type { ArbiterFeeCap, MeetingToken, ProximityLink } from 'accord-core';
import { sumOpens } from '../../../accord-chain/src/index.ts';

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
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, price.total)); } catch { /* */ }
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
  // в сеть уйдут хеши: они обязаны открываться этими же суммами
  if (!sumOpens(act.sums?.rent, want.rent) || !sumOpens(act.sums?.overtime, want.overtime)) throw new Error('в сеть уйдут не те суммы, что в акте');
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

// ---------- продление на ходу и штрафы после возврата (ADR 0043) ----------

/**
 * Продлить на extraDays суток: факт `extended { until }`, и арендодатель подписывает тот же факт, если транспорт свободен
 * и лишние сутки покрываются залогом. Плата за лишние сутки — из залога по акту возврата (по цене из брони).
 */
export async function extendRental(agent: Agent, id: HashId, r: CheckedRental, extraDays: number): Promise<string> {
  if (!r.terms.plan.extend_ms) throw new Error('в брони продление не предусмотрено');
  const end = Date.parse(r.terms.from) + r.terms.days * r.terms.plan.day_ms, until = end + extraDays * r.terms.plan.day_ms;
  if (until - end > r.terms.plan.extend_ms) throw new Error('дольше, чем позволяет бронь');
  if (extraDays * r.price.per_day.amount > r.price.deposit.amount) throw new Error('лишние сутки не покрываются залогом — нужна новая бронь');
  const at = new Date(until).toISOString();
  const f = await agent.deals.fact(id, 'extended', { until: at });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла');
  const { request, createEnvelope } = await import('accord-core');
  const res = await request(new HttpChannel(r.url), agent.keys, createEnvelope(agent.keys, { to: r.owner, type: 'rental.extend', body: { agreement: id } }), 'rental.extend');
  return String((res.body as { until?: unknown }).until);
}

/**
 * Штраф после возврата: забрать документ органа у арендодателя и проверить — подпись органа с правом выписывать штрафы,
 * тот же номер, нарушение — между выдачей и возвратом, отпечаток — тот, что в сети. Признать: из залога уходит доплата
 * по акту плюс штраф (скрыто, открытия — обеим сторонам). Иначе — ошибка, дальше спор.
 */
export async function settleFine(agent: Agent, id: HashId, r: CheckedRental, acts: { handover: Act; ret: Act }) {
  const { request, createEnvelope, verifyDocumentPresentation, documentDigest } = await import('accord-core');
  const res = await request(new HttpChannel(r.url), agent.keys, createEnvelope(agent.keys, { to: r.owner, type: 'rental.fine', body: { agreement: id } }), 'rental.fine');
  const v = verifyDocumentPresentation((res.body as { presentation?: unknown }).presentation, r.owner, (await agent.trust()).view);
  if (!v.ok) throw new Error(`документ штрафа: ${v.errors.join('; ')}`);
  if (!v.signers.some(s => s.kind === 'organization' && s.claims.traffic_authority === true)) throw new Error('штраф выписал не орган с таким правом');
  const claimed = (agent.party?.deal(id)?.facts ?? []).find(f => f.event === 'fine' && f.role === 'owner');
  if (!claimed || (claimed.data as { about?: unknown }).about !== documentDigest(v.document)) throw new Error('документ не тот, что заявлен в сети');
  const at = Date.parse(String(v.fields.at));
  if (v.fields.plate !== r.terms.plate) throw new Error('штраф — на другой номер');
  if (!(at >= Date.parse(acts.handover.at) && at <= Date.parse(acts.ret.at))) throw new Error('нарушение — не в период аренды');
  const amount = (v.fields.amount as unknown as Money);
  if (amount?.currency !== r.price.deposit.currency || !Number.isSafeInteger(amount.amount) || amount.amount <= 0) throw new Error('сумма штрафа не в валюте залога');
  const both = [agent.did, r.owner];
  const f = await agent.deals.fact(id, 'fine_settled', { about: documentDigest(v.document) }, 'renter', { deposit: { value: (acts.ret.overtime ?? 0) + amount.amount, to: both } });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла');
  return { offense: v.fields.offense, amount };
}
