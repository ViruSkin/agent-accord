// Tickets at the buyer's agent (profile tickets/v0, ADR 0016): a quote for seats with a holder key for each ticket,
// a purchase paid through escrow, receiving the tickets, a gift to a friend (transfer in the network), a refund at the box office, entry over the near channel (ADR 0027).
import { unseal, selectDisclosures, type ProximityLink, type Did, type Json, type Quote, type HashId, type HeldDocument } from 'accord-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, TICKET_TYPE, ticketsPlan, type TicketsQuoteTerms, type PricePart } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface TicketsQuote { organizer: Did; url: string; quote: Quote; terms: TicketsQuoteTerms; price: PricePart }

/** Quote: seats (or how many), each with its own one-time holder key; a passport with an anchor for the per-person limit. */
export async function quoteTickets(agent: Agent, hit: Hit, o: { seats?: string[]; count?: number }): Promise<TicketsQuote> {
  if (!hit.url) throw new Error("the organizer's address is unknown");
  const n = o.seats?.length ?? o.count ?? 1;
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error("the person's passport is required");
  const holders = Array.from({ length: n }, () => agent.holderKey(`ticket:${crypto.randomUUID()}`));
  const session = (hit.record.body as { code: string }).code;
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { session, ...(o.seats ? { seats: o.seats } : { count: n }), holders,
    person: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) } as unknown as Json });
  const terms = quote.terms as unknown as TicketsQuoteTerms;
  if (terms.holders.join() !== holders.join()) throw new Error('the holder keys in the quote are not ours');
  const price = await unseal(terms.price as never, agent.keys) as unknown as PricePart;
  if (price.total.amount !== price.per_seat.amount * terms.seats.length) throw new Error('the total does not equal the price of the seats');
  return { organizer: hit.author, url: hit.url, quote, terms, price };
}

/** Buy: agreement and locking; the organizer issues the tickets once it sees the payment. */
export async function buyTickets(agent: Agent, t: TicketsQuote, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `tickets:${t.quote.id}`;
  const terms = { session: t.terms.session.id, seats: t.terms.seats, organizer_url: t.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.price.total.currency, plan: ticketsPlan({ ...t.terms.plan, settle: t.terms.rules.settle }),
      keys: { buyer: agent.dealKey(ref), organizer: t.terms.deal_key }, pay_to: { buyer: agent.payTo(), organizer: t.terms.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, organizer: t.organizer }, terms, quotes: [t.quote], urls: { [t.organizer]: t.url } });
  if (!res.ok) throw new Error(`the organizer did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: t.price.total.amount, to: t.terms.pay_to }]);
  if (!f.ok) throw new Error(`the payment was not locked: ${f.error}`);
  return res.id;
}

/** Collect the issued tickets from the organizer of the deal. */
export async function fetchTickets(agent: Agent, id: HashId): Promise<number> {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('no such purchase');
  return agent.fetchDocuments(a.offer.roles.organizer!, await agent.at(a.offer.roles.organizer!, String((a.offer.terms as { organizer_url?: string }).organizer_url), id));
}
export const tickets = (agent: Agent): HeldDocument[] => agent.documents.list(TICKET_TYPE);
/** Return tickets to the box office (the organizer decides by its own rules: the deadline, whether they were transferred). */
export const returnTickets = (agent: Agent, id: HashId) => agent.deals.fact(id, 'return', {}, 'buyer');
/**
 * At the entrance: the turnstile challenges the phone over the near channel (ADR 0027). The phone takes the ticket ticket (document id) or
 * this cinema's ticket for the nearest screening; confirm — the person's consent to enter with it. null — refusal.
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
