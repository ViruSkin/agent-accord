import { recordId } from 'accord-core';
// Example: tickets (tickets/v0, ADR 0016) for AI agents through the gateway. The AI finds a session (accord_search with the events schema),
// buys tickets for a group, gives them to friends and accepts gifts, returns them to the box office. It pays and gives only with
// the person's confirmation. At the entrance the turnstile calls the phone over the near channel; consent is given on the person's page, and the AI sees only the request (ADR 0027).
import { z } from 'zod';
import type { Json, HashId, HeldDocument, Did, ProximityLink, HolderProof } from 'accord-core';
import { quoteTickets, buyTickets, fetchTickets, returnTickets, tickets, enter, type ChainRef } from '../../../accord-agent/examples/cinema/tickets.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export const TICKETS_PROFILE = 'tickets/v0';
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const field = (h: HeldDocument, n: string) => h.disclosures.find(d => d.name === n)?.value;

/** Section of the person's page: their tickets. There are no codes to show — at the entrance the turnstile calls the phone. */
export function ticketsSection(gw: Gateway): string {
  const list = tickets(gw.agent).filter(h => Date.parse(h.document.expires_at) > Date.now());
  if (!list.length) return '';
  return `<h2>Tickets</h2><p>At the entrance the turnstile will call your phone over the near channel — confirm the entry here.</p><ul>${list.map(h =>
    `<li><b>${esc(String(field(h, 'title')))}</b> · ${esc(String(field(h, 'starts_at')))} · ${esc(String(field(h, 'hall')))}, row ${field(h, 'row')}, seat ${field(h, 'seat')}${h.document.transfers ? '' : ' · personal'}</li>`).join('')}</ul>`;
}

/**
 * The turnstile's challenge has reached the phone (near channel, ADR 0027): the gateway picks this cinema's ticket for the nearest
 * session and asks the person on their page. The AI sees only that entry was requested.
 */
export function answerEntry(gw: Gateway, link: ProximityLink): Promise<HolderProof | null> {
  return enter(gw.agent, link, { confirm: h => new Promise<boolean>(resolve => {
    gw.requestConfirmation(`Entry by ticket: "${String(field(h, 'title'))}", row ${field(h, 'row')}, seat ${field(h, 'seat')}`,
      { ticket: h.document.id, starts_at: field(h, 'starts_at') ?? null, hall: field(h, 'hall') ?? null } as unknown as Json,
      async () => { resolve(true); return 'entry confirmed'; }, () => resolve(false));
  }) });
}

export function ticketTools(o: { chain: ChainRef }) {
  // gift packages waiting for confirmation, by ticket id (per service, not per request)
  return (gw: Gateway, book: HitBook): Tool[] => [{
    name: 'tickets_prepare', title: 'Buy tickets',
    description: 'For a find from accord_search (schema events, type event.session): a quote for count seats next to each other (or seats: ["row-seat"]). The organiser checks the per-person limit against the person\'s passport. The person sees the price and the rules: whether tickets can be passed on to friends, when the money goes to the organiser, until when and with what fee they can be returned. After the confirmation the gateway buys and collects the tickets itself.',
    input: z.object({ hit: z.string(), count: z.number().int().min(1).max(20).optional(), seats: z.array(z.string()).optional() }),
    async run(x) {
      const hit = book.get(String(x.hit));
      const q = await quoteTickets(gw.agent, hit, { ...(x.seats ? { seats: (x.seats as string[]).map(String) } : { count: Number(x.count ?? 1) }) });
      const r = q.terms.rules;
      const details = { title: q.terms.session.title, venue: q.terms.session.venue, hall: q.terms.session.hall, starts_at: q.terms.session.starts_at, seats: q.terms.seats, total: q.price.total,
        tickets: r.transfers > 0 ? `can be passed on (times: ${r.transfers})` : 'personal, cannot be passed on', per_person_limit: r.per_person,
        money_to_organizer: r.settle === 'on_issue' ? 'immediately when the tickets are issued' : 'at the start of the session (a cancellation before that returns the money)',
        return: r.settle === 'after_start' ? `can be returned until ${new Date(Date.parse(q.terms.session.starts_at) - r.return_before_ms).toISOString()}, fee ${r.return_fee_pct}%` : 'cannot be returned through the deal' } as unknown as Json;
      return askHuman(gw, `Buy ${q.terms.seats.length} ticket(s) for "${q.terms.session.title}", ${q.terms.session.starts_at}: ${q.price.total.amount / 100} ${q.price.total.currency}`, details, async () => {
        const id = await buyTickets(gw.agent, q, { chain: o.chain });
        // the organiser issues the tickets when it sees the payment; we collect them on the "issued" event
        await new Promise<void>(res => { if (gw.agent.party!.deal(id)?.facts.some(f => f.event === 'issued')) return res(); const off = gw.agent.party!.on(e => { if (e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'issued') { off(); res(); } }); });
        const n = await fetchTickets(gw.agent, id);
        return { agreement: id, tickets: n, next: 'The person has the tickets. At the entrance the turnstile calls their phone, and they confirm on their own page. To give one to a friend, use tickets_give.' } as unknown as Json;
      }, { payee: payeeOf(hit), amount: q.price.total, items: [{ id: recordId(hit.record), title: `«${q.terms.session.title}», ${q.terms.session.starts_at}`, quantity: q.terms.seats.length }] });
    },
  }, {
    name: 'tickets_list', title: 'My tickets',
    description: 'The person\'s tickets: number, session, seat, whether they can be passed on. There are no entry codes: the turnstile calls the person\'s phone.',
    input: z.object({}),
    async run() {
      return { tickets: tickets(gw.agent).map(h => ({ id: h.document.id, title: field(h, 'title'), starts_at: field(h, 'starts_at'), hall: field(h, 'hall'), row: field(h, 'row'), seat: field(h, 'seat'), transferable: h.document.transfers > 0 })) } as unknown as Json;
    },
  }, {
    name: 'tickets_receive_key', title: 'Key for receiving a ticket as a gift',
    description: 'Issues a one-time key to which a friend will transfer a ticket. Send the key to whoever is giving it (or their AI); then accept the package with tickets_accept.',
    input: z.object({}),
    async run() { return { key: gw.agent.holderKey(`gift:${crypto.randomUUID()}`) } as unknown as Json; },
  }, {
    name: 'tickets_give', title: 'Give a ticket',
    description: 'Transfer a ticket to a friend: you need their key (tickets_receive_key from their AI). The transfer is a network transaction. The result is a package: send it to the friend, who accepts it with tickets_accept. The package is useless without the friend\'s key.',
    input: z.object({ ticket: z.string(), to_key: z.string() }),
    async run(x) {
      const h = gw.agent.documents.get(String(x.ticket));
      if (!h) throw new Error('no such ticket');
      if (!h.document.transfers) throw new Error('the ticket is personal and cannot be passed on');
      return askHuman(gw, `Give ticket "${String(field(h, 'title'))}", row ${field(h, 'row')}, seat ${field(h, 'seat')}`, { ticket: h.document.id, to_key: String(x.to_key) } as unknown as Json, async () => {
        const pkg = await gw.agent.giveDocument(h.document.id, String(x.to_key) as Did);
        return { package: pkg as unknown as Json, next: 'Send the whole package to the friend: their AI will call tickets_accept.' } as unknown as Json;
      });
    },
  }, {
    name: 'tickets_accept', title: 'Accept a gifted ticket',
    description: 'Accept a package with a ticket from a friend. The gateway checks on the network that the person\'s key now holds the ticket.',
    input: z.object({ package: z.any() }),
    async run(x) {
      const pkg = (typeof x.package === 'string' ? JSON.parse(x.package) : x.package) as HeldDocument;
      await gw.agent.acceptDocument(pkg);
      return { ok: true, ticket: pkg.document.id } as unknown as Json;
    },
  }, {
    name: 'tickets_return', title: 'Return tickets to the box office',
    description: 'Return all tickets of a purchase: the organiser decides by its rules (deadline, fee, whether the tickets have been passed on). The answer arrives as an escrow.fact event: return_accepted (the money returns minus the fee) or return_refused with a reason.',
    input: z.object({ agreement: z.string() }),
    async run(x) {
      const id = String(x.agreement) as HashId;
      if (!gw.agent.deals.agreement(id)) throw new Error('no such purchase');
      return askHuman(gw, 'Return tickets to the box office', { agreement: id } as unknown as Json, async () => {
        const r = await returnTickets(gw.agent, id);
        if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
        return { ok: true, next: 'Waiting for the organiser\'s answer as an escrow.fact event.' } as unknown as Json;
      });
    },
  }];
}

export const ticketsSphere = (o: { chain: ChainRef }): Sphere => ({
  name: 'tickets', title: 'Event tickets', schemas: ['events'], tools: ticketTools(o),
  about: 'Tickets for sessions and events: buying seats, passing them to a friend, returning them by the organiser\'s rules.',
});
