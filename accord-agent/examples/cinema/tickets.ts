// Билеты у агента покупателя (профиль tickets/v0, ADR 0016): котировка на места с ключом владельца на каждый билет,
// покупка с оплатой в эскроу, получение билетов, подарок другу (передача в сети), возврат в кассу, вход по ближнему каналу (ADR 0027).
import { unseal, selectDisclosures, type ProximityLink, type Did, type Json, type Quote, type HashId, type HeldDocument } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, TICKET_TYPE, ticketsPlan, type TicketsQuoteTerms, type PricePart } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface TicketsQuote { organizer: Did; url: string; quote: Quote; terms: TicketsQuoteTerms; price: PricePart }

/** Котировка: места (или сколько), на каждое — свой одноразовый ключ владельца; паспорт с якорем — для лимита на человека. */
export async function quoteTickets(agent: Agent, hit: Hit, o: { seats?: string[]; count?: number }): Promise<TicketsQuote> {
  if (!hit.url) throw new Error('у организатора неизвестен адрес');
  const n = o.seats?.length ?? o.count ?? 1;
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('нужен паспорт человека');
  const holders = Array.from({ length: n }, () => agent.holderKey(`ticket:${crypto.randomUUID()}`));
  const session = (hit.record.body as { code: string }).code;
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { session, ...(o.seats ? { seats: o.seats } : { count: n }), holders,
    person: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) } as unknown as Json });
  const terms = quote.terms as unknown as TicketsQuoteTerms;
  if (terms.holders.join() !== holders.join()) throw new Error('ключи владельцев в котировке не наши');
  const price = await unseal(terms.price as never, agent.keys) as unknown as PricePart;
  if (price.total.amount !== price.per_seat.amount * terms.seats.length) throw new Error('итог не равен цене за места');
  return { organizer: hit.author, url: hit.url, quote, terms, price };
}

/** Купить: соглашение и блокировка; билеты выдаст организатор, когда увидит оплату. */
export async function buyTickets(agent: Agent, t: TicketsQuote, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `tickets:${t.quote.id}`;
  const terms = { session: t.terms.session.id, seats: t.terms.seats, organizer_url: t.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.price.total.currency, plan: ticketsPlan({ ...t.terms.plan, settle: t.terms.rules.settle }),
      keys: { buyer: agent.dealKey(ref), organizer: t.terms.deal_key }, pay_to: { buyer: agent.payTo(), organizer: t.terms.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, organizer: t.organizer }, terms, quotes: [t.quote], urls: { [t.organizer]: t.url } });
  if (!res.ok) throw new Error(`организатор не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: t.price.total.amount, to: t.terms.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  return res.id;
}

/** Забрать выданные билеты у организатора сделки. */
export async function fetchTickets(agent: Agent, id: HashId): Promise<number> {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такой покупки');
  return agent.fetchDocuments(a.offer.roles.organizer!, String((a.offer.terms as { organizer_url?: string }).organizer_url));
}
export const tickets = (agent: Agent): HeldDocument[] => agent.documents.list(TICKET_TYPE);
/** Сдать билеты в кассу (организатор решит по своим правилам: срок, не передавались ли). */
export const returnTickets = (agent: Agent, id: HashId) => agent.deals.fact(id, 'return', {}, 'buyer');
/**
 * На входе: турникет вызывает телефон по ближнему каналу (ADR 0027). Телефон берёт билет ticket (id документа) или
 * билет этого кинотеатра на ближайший сеанс; confirm — согласие человека на вход по нему. null — отказ.
 */
export function enter(agent: Agent, link: ProximityLink, o: { ticket?: string; confirm?: (h: HeldDocument) => boolean | Promise<boolean> } = {}) {
  return agent.answerEntry(link, async r => {
    const mine = tickets(agent).filter(h => r.tickets.some(t => t.id === h.document.id));
    const starts = (h: HeldDocument) => Date.parse(String(h.disclosures.find(d => d.name === 'starts_at')?.value ?? ''));
    const pick = o.ticket ? mine.find(h => h.document.id === o.ticket) : mine.sort((a, b) => starts(a) - starts(b))[0];
    if (!pick || (o.confirm && !await o.confirm(pick))) return null;
    return r.tickets.find(t => t.id === pick.document.id)!.tag;
  });
}
