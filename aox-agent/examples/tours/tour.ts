// Групповой тур у агента туриста (профиль tours/v0, ADR 0088): котировка гида на место — тур как в каталоге,
// группа сети в котировке; запись — своя сделка, деньги в ней до решения. Итог группы приходит из сети: набралась —
// тур состоится, оплата уйдёт гиду при встрече на месте; не набралась — всё назад само. До решения можно передумать.
import { seal, selectDisclosures, type Did, type Json, type Quote, type HashId, type ProximityLink } from 'aox-core';
import type { DealEvent } from '../../../aox-chain/src/index.ts';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, tourPlan, tourLines, rentTotal, ownGear, type TourQuoteTerms, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedTrip { guide: Did; url: string; quote: Quote; terms: TourQuoteTerms }
/** Итог записи: группа набралась (тур состоится) или всё вернулось (не набралась, отказ, отмена гидом). */
export type TripOutcome = { result: 'reached'; count: number } | { result: 'refunded'; reason: string };

/** Котировка по находке (tour.trip): тур, цена и пороги — как в каталоге, сроки идут по порядку. */
export async function quoteTrip(agent: Agent, hit: Hit): Promise<CheckedTrip> {
  if (!hit.url) throw new Error('у гида неизвестен адрес');
  const listed = hit.record.body as unknown as { code: string; price: Money; no_show?: Money; min: number; max: number; starts_at: string; requires?: string[]; gear?: string[]; rent?: { item: string; price: Money; stock: number }[] };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { trip: listed.code } as unknown as Json);
  const t = quote.terms as unknown as TourQuoteTerms;
  const tr = t.trip;
  if (tr.code !== listed.code || tr.price.amount !== listed.price.amount || tr.price.currency !== listed.price.currency) throw new Error('котировка — не на этот тур или не по цене каталога');
  if (tr.min !== listed.min || tr.max !== listed.max) throw new Error('порог группы не как в каталоге');
  if (tr.no_show !== (listed.no_show?.amount ?? 0) || !(tr.no_show >= 0 && tr.no_show < tr.price.amount)) throw new Error('неустойка за неявку не как в каталоге');
  if (Math.abs(tr.starts_at - Date.parse(listed.starts_at)) > 60_000) throw new Error('начало тура не как в каталоге');
  if (JSON.stringify(tr.requires) !== JSON.stringify(listed.requires ?? []) || JSON.stringify(tr.gear) !== JSON.stringify(listed.gear ?? [])) throw new Error('требования тура не как в каталоге');
  const lr = (listed.rent ?? []).map(r => ({ item: r.item, price: r.price.currency === tr.price.currency ? r.price.amount : -1, stock: r.stock }));
  if (JSON.stringify(tr.rent) !== JSON.stringify(lr)) throw new Error('прокат не как в каталоге');
  if (!(Date.now() < tr.decide_at && tr.decide_at <= tr.starts_at && tr.starts_at < tr.ends_at)) throw new Error('сроки тура не по порядку');
  if (!/^sha256:[0-9a-f]{64}$/.test(t.group)) throw new Error('в котировке нет группы сети');
  return { guide: hit.author, url: hit.url, quote, terms: t };
}

/**
 * Подходит ли турист туру: каждое утверждение из requires есть в его паспорте и true. Список снаряжения агент
 * показывает человеку; согласие (gear) — то, что он подтвердил.
 */
export function fitsTrip(agent: Agent, c: CheckedTrip): string | null {
  const cred = agent.credentialState();
  for (const f of c.terms.trip.requires) if (cred?.disclosures?.find(d => d.name === f)?.value !== true) return `тур требует ${f}`;
  return null;
}

/**
 * Записаться: соглашение и оплата места в свою сделку. outcome — итог группы для этой записи: решение сети в момент
 * decide_at или возврат раньше (отказ до решения, отмена гидом).
 */
export interface Booking { id: HashId; trip: CheckedTrip; outcome: Promise<TripOutcome>; /** гид допустил в группу: число в счёт; отказ — если сделка закрылась раньше */ joined: Promise<number> }
/**
 * gear — что человек подтвердил, что возьмёт своё: весь список без взятого напрокат (rent). Прокат входит в оплату
 * места и возвращается вместе с ней.
 */
export async function bookTrip(agent: Agent, c: CheckedTrip, o: { chain: ChainRef; gear?: string[]; rent?: string[] }): Promise<Booking> {
  const unfit = fitsTrip(agent, c);
  if (unfit) throw new Error(unfit);
  const rent = o.rent ?? [];
  if (rentTotal(c.terms.trip, rent) === null) throw new Error('такого проката в туре нет');
  const own = ownGear(c.terms.trip, rent);
  if (own.length && JSON.stringify(o.gear ?? []) !== JSON.stringify(own)) throw new Error('человек не подтвердил список снаряжения');
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const cred = agent.credentialState();
  const ref = `tour:${c.quote.id}`, me = agent.dealKey(ref), t = c.terms;
  const terms = {
    trip: t.trip.code, guide_url: c.url, gear_ack: own, ...(rent.length ? { rent } : {}),
    ...(t.trip.requires.length ? { tourist_credential: await seal({ credential: cred!.credential, disclosures: selectDisclosures(cred!.disclosures!, t.trip.requires) } as unknown as Json, [c.guide]) } : {}),
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.trip.price.currency, plan: tourPlan({ group: t.group, end_at: t.trip.ends_at, no_show: t.trip.no_show > 0 }),
      keys: { tourist: me, guide: t.deal_key }, pay_to: { tourist: agent.payTo(), guide: t.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { tourist: agent.did, guide: c.guide }, terms, quotes: [c.quote], urls: { [c.guide]: c.url } });
  if (!res.ok) throw new Error(`запись не принята: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  let cancelled = false;
  const joined = new Promise<number>((resolve, reject) => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      if (e.kind === 'joined') { off(); resolve(Number(e.change.count)); }
      else if (e.kind === 'closed' || e.kind === 'group') { off(); reject(new Error('в группу не допущена')); }
    }, { replay: true });
  });
  joined.catch(() => null);
  const outcome = new Promise<TripOutcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      if (e.kind === 'fact' && (e.change.fact as { event?: string; role?: string } | null)?.event === 'cancel') cancelled = true;
      if (e.kind === 'group') { off(); const n = Number(e.change.count); resolve(e.change.outcome === 'reached' ? { result: 'reached', count: n } : { result: 'refunded', reason: `группа не набралась: ${n} из ${t.trip.min}` }); }
      else if (e.kind === 'closed' && (e.change.closure as { refunded?: boolean } | null)?.refunded) { off(); resolve({ result: 'refunded', reason: cancelled ? 'отказ до решения' : 'гид отменил тур' }); }
    }, { replay: true });
  });
  const f = await agent.deals.fund(id, tourLines(t.trip, rent).map(cap => ({ cap, to: t.pay_to })));
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  return { id, trip: c, outcome, joined };
}

/**
 * Перенос в другую группу (другой тур или дату): сначала запись на новый тур — и ждём, пока гид допустит её в группу,
 * только потом отказ от старой. Не допустили — старая запись остаётся. Старая группа уже решена — отказ поздний, с
 * неустойкой: только с late: true.
 */
export async function moveBooking(agent: Agent, from: Booking, to: CheckedTrip, o: { chain: ChainRef; late?: boolean; gear?: string[]; rent?: string[] }): Promise<Booking> {
  if (Date.now() >= from.trip.terms.trip.decide_at && !o.late) throw new Error('старая группа уже решена: перенос — с неустойкой (late)');
  const next = await bookTrip(agent, to, o);
  try { await next.joined; } catch (e) { await cancelBooking(agent, next.id).catch(() => null); throw e; }
  const r = await cancelBooking(agent, from.id);
  if (!r.ok) throw new Error(`старая запись не отменена: ${r.error}`);
  return next;
}

/**
 * Отказаться. До решения — всё назад, место в группе освобождается. После решения, до встречи — неустойка гиду,
 * остальное назад сразу (без неустойки — всё).
 */
export const cancelBooking = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel', {}, 'tourist');
/** Гид не взял на месте: чего не хватило (факт turned_away в сделке). */
export function onTurnedAway(agent: Agent, id: HashId, fn: (missing: string[]) => void) {
  return agent.onDeals((e: DealEvent) => {
    const f = e.change.fact as { event?: string; data?: { missing?: string[] } } | null;
    if (e.escrow === id && e.kind === 'fact' && f?.event === 'turned_away') fn(f.data?.missing ?? []);
  }, { replay: true });
}
/** На месте сбора: гид вызывает встречу по ближнему каналу (ADR 0026), устройство туриста подтверждает «пришёл». */
export const arrive = (agent: Agent, id: HashId, link: ProximityLink) => agent.answerMeeting(link, r => r.escrow === id && r.peerRole === 'guide');
