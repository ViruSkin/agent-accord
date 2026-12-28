// End-to-end "cinema" scenarios (tickets/v0, ADR 0016): tickets for a group and as a gift to a friend (transfer in the network), entry over the near
// channel (the turnstile calls the holder's phone, ADR 0027), per-person limit by the passport anchor, named tickets, return to the box office, cancelled show, payout at the start of the show.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, type HashId } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import { quoteTickets, buyTickets, fetchTickets, tickets, returnTickets, enter } from '../../accord-agent/examples/cinema/tickets.ts';
import type { CinemaFile } from '../../accord-node/examples/cinema/cinema-service.ts';
import { startCinemaWorld, type CinemaWorld } from '../src/cinema-world.ts';
import { Gateway, startGateway, ownerRequest } from '../../accord-gateway/src/index.ts';
import { HitBook } from '../../accord-gateway/src/tools.ts';
import { ticketTools, ticketsSection, answerEntry } from '../../accord-gateway/examples/cinema/tickets.ts';
import { documentTools } from '../../accord-gateway/examples/clinic/visit.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let w: CinemaWorld;
let anna: Agent, boris: Agent, vera: Agent;
beforeAll(async () => {
  w = await startCinemaWorld({ dir: new URL('../.test-data/cinema/', import.meta.url).pathname });
  [anna, boris, vera] = [await w.viewer('Anna', '4500 000001', 2_000_000), await w.viewer('Boris', '4500 000002', 500_000), await w.viewer('Vera', '4500 000003', 0)];
}, 180_000);
afterAll(() => w?.stop());

const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const isFact = (id: string, ev: string) => (e: DealEvent) => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === ev;
const factOr = (p: Party, id: string, ev: string) => p.deal(id)?.facts.some(f => f.event === ev) ? Promise.resolve() : when(p, isFact(id, ev)).then(() => {});
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
async function balanceIs(p: Party, value: number, ms = 120_000) {
  await Promise.race([p.wallet.waitUntil(() => p.wallet.balance('RUB') === value), sleep(ms)]);
  expect(p.wallet.balance('RUB')).toBe(value);
}
const quiet = (...ps: Party[]) => Promise.all(ps.map(p => p.idle()));
const rules = (r: Partial<CinemaFile['sessions'][number]['rules']> = {}): CinemaFile['sessions'][number]['rules'] => ({ transfers: 1, per_person: 4, settle: 'after_start', return_before_min: 10, return_fee_pct: 10, ...r });
let n = 0;
/** A new show in startsIn world "minutes" (seconds) and a hit for it, as from search. */
async function session(startsIn: number, r: Partial<CinemaFile['sessions'][number]['rules']> = {}, price = 45_000) {
  const id = `t${++n}`;
  await w.cinema.addSession({ id, film: 'f-comedy', hall: 'h1', starts_in_min: startsIn, price: { amount: price, currency: 'RUB' }, rules: rules(r) }, w.eventsIndexer.ix.did);
  const { hits } = await anna.searchEverywhere({ schema: 'events', type: 'event.session', filters: [{ path: 'code', op: 'eq', value: id }] });
  if (!hits[0]) throw new Error('the show is not in the search');
  return hits[0];
}
async function buy(a: Agent, hit: Awaited<ReturnType<typeof session>>, count: number) {
  const q = await quoteTickets(a, hit, { count });
  const id = await buyTickets(a, q, { chain: w.chain });
  await factOr(a.party!, id, 'issued');
  expect(await fetchTickets(a, id)).toBe(count);
  return { id, q };
}
const cinemaP = () => w.cinemaOrg.node.party!;
/** The turnstile calls the viewer's phone over the near channel; the phone enters with the ticket `ticket`. */
async function admit(viewer: Agent, ticket: string) {
  const [gate, phone] = proximityPair();
  const [r] = await Promise.all([w.cinema.admit(gate), enter(viewer, phone, { ticket })]);
  return r;
}

describe('cinema', () => {
  test('shows in search; tickets for a group — each to its own key, registered in the network', async () => {
    const { hits } = await anna.searchEverywhere({ schema: 'events', type: 'event.session', filters: [{ path: 'kind', op: 'eq', value: 'cinema' }] });
    expect(hits.map(h => (h.record.body as { title: string }).title)).toContain('Weekend Comedy');
    const hit = await session(600);
    const { q } = await buy(anna, hit, 3);
    expect(q.terms.seats).toHaveLength(3);
    const mine = tickets(anna).filter(t => (t.disclosures.find(d => d.name === 'starts_at')?.value) === q.terms.session.starts_at);
    expect(mine).toHaveLength(3);
    for (const t of mine) expect(await anna.documentHolder(t.document.id)).toBe(t.document.holder);
  });

  test('gift to a friend: transfer in the network; the friend cannot pass it on; entry over the near channel; no second entry', async () => {
    const hit = await session(600);
    const { q } = await buy(anna, hit, 2);
    const t = tickets(anna).find(x => x.disclosures.some(d => d.name === 'starts_at' && d.value === q.terms.session.starts_at))!;
    const key = boris.holderKey(`gift:${t.document.id}`);
    const pkg = await anna.giveDocument(t.document.id, key);
    await boris.acceptDocument(pkg);
    expect(anna.documents.get(t.document.id)).toBeNull();
    // the transfer limit is 1: Boris can no longer pass it to Vera (so it cannot be resold along a chain)
    await expect(boris.giveDocument(t.document.id, vera.holderKey('x'))).rejects.toThrow(/cannot be transferred any further/);
    // at the entrance — Boris's phone; the ticket does not work a second time
    const r = await admit(boris, t.document.id);
    expect(r.ok && r.ticket.title).toBe('Weekend Comedy');
    const again = await admit(boris, t.document.id);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error).toContain('already');
  });

  test('per person — no more than the limit; a second account of the same person does not help (passport anchor)', async () => {
    const hit = await session(600, { per_person: 4 });
    await buy(anna, hit, 3);
    await expect(quoteTickets(anna, hit, { count: 2 })).rejects.toThrow(/no more than 4/);
    const anna2 = await w.viewer('Anna-2', '4500 000001', 0);                 // the same document — the same anchor
    await expect(quoteTickets(anna2, hit, { count: 2 })).rejects.toThrow(/no more than 4/);
    expect((await quoteTickets(anna2, hit, { count: 1 })).terms.seats).toHaveLength(1);
  });

  test('named ticket: cannot be transferred; the money goes to the cinema right at issue', async () => {
    const hit = await session(600, { transfers: 0, per_person: 1, settle: 'on_issue' }, 120_000);
    await quiet(boris.party!, cinemaP());
    const b0 = w.bal(boris.party), c0 = w.bal(cinemaP());
    const { id } = await buy(boris, hit, 1);
    await closed(boris.party!, id);
    await balanceIs(cinemaP(), c0 + 120_000);
    await balanceIs(boris.party!, b0 - 120_000);
    const t = tickets(boris).at(-1)!;
    expect(t.document.transfers).toBe(0);
    await expect(boris.giveDocument(t.document.id, vera.holderKey('y'))).rejects.toThrow(/not transferable/);
    expect((await admit(boris, t.document.id)).ok).toBe(true);
  });

  test('return to the box office before the deadline: the tickets are cancelled, everything but the retention comes back; a transferred ticket cannot be returned this way', async () => {
    const hit = await session(600);
    await quiet(anna.party!, cinemaP());
    const a0 = w.bal(anna.party), c0 = w.bal(cinemaP());
    const { id, q } = await buy(anna, hit, 2);
    const done = closed(anna.party!, id);
    expect((await returnTickets(anna, id)).ok).toBe(true);
    await done;
    await balanceIs(anna.party!, a0 - 9_000);                          // retention of 10% of 900 ₽
    await balanceIs(cinemaP(), c0 + 9_000);
    const t = tickets(anna).find(x => x.disclosures.some(d => d.name === 'starts_at' && d.value === q.terms.session.starts_at))!;
    expect((await admit(anna, t.document.id)).ok).toBe(false);
    // a purchase where one ticket has already been given away: it cannot be returned
    const second = await buy(anna, hit, 2);
    const t2 = tickets(anna).find(x => x.document.holder === second.q.terms.holders[0])!;
    await boris.acceptDocument(await anna.giveDocument(t2.document.id, boris.holderKey('gift2')));
    const refused = when(anna.party!, isFact(second.id, 'return_refused'));
    await returnTickets(anna, second.id);
    await refused;
  });

  test('show cancelled — money back; show started — money to the cinema', async () => {
    const hitA = await session(600), hitB = await session(25);
    await quiet(anna.party!, cinemaP());
    const a0 = w.bal(anna.party), c0 = w.bal(cinemaP());
    const a = await buy(anna, hitA, 2);
    const b = await buy(anna, hitB, 1);
    const ca = closed(anna.party!, a.id);
    expect(await w.cinema.cancelSession(a.q.terms.session.id)).toBe(1);
    await ca;
    await closed(anna.party!, b.id);                                   // the start of the show is a one-shot trigger of the network
    await balanceIs(cinemaP(), c0 + 45_000);
    await balanceIs(anna.party!, a0 - 45_000);
  });

  test('through the gateway: the AI buys for a group and gives a ticket away; entry — the turnstile calls the phone, consent is on the person\'s page', async () => {
    const gw = await Gateway.init(w.dir + 'gateway');
    await gw.agent.applyCredential(w.idRegistry.did, w.idRegistryUrl, { name: 'Person with a gateway', document: { country: 'RU', number: '4500 000099' } });
    await gw.agent.awaitCredential();
    await gw.agent.addIndexer(w.eventsIndexer.ix.did, w.eventsIndexer.url);
    const srv = await startGateway(gw, { port: 0, chain: w.chain, ownerSections: [ticketsSection] });
    try {
      await w.mint(gw.agent.payTo(), 1_000_000);
      await gw.agent.party!.wallet.waitBalance('RUB', 1_000_000);
      const book = new HitBook();
      const tools = [...ticketTools({ chain: w.chain })(gw, book), ...documentTools({ insurers: {} })(gw)];
      const out: string[] = [];
      const run = async (nm: string, a: Record<string, unknown>) => { const r = await tools.find(t => t.name === nm)!.run(a); out.push(JSON.stringify(r)); return r as Record<string, any>; };
      let seq = gw.lastSeq();
      const next = async (pred: (e: any) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; out.push(JSON.stringify(e)); if (pred(e)) return e as any; } };
      const confirm = async (c: string) => { await gw.decide(c, true); const d = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === c); if (d.kind !== 'action.done') throw new Error(`action not completed: ${JSON.stringify(d.data)}`); return d.data.result; };
      const hit = await session(600);
      const h = book.put((await gw.agent.searchEverywhere({ schema: 'events', type: 'event.session', filters: [{ path: 'code', op: 'eq', value: (hit.record.body as { code: string }).code }] })).hits[0]!);
      const prep = await run('tickets_prepare', { hit: h, count: 2 });
      expect(prep.summary.tickets).toContain('can be passed on');
      expect((await confirm(prep.confirmation)).tickets).toBe(2);
      const list = (await run('tickets_list', {})).tickets;
      expect(list).toHaveLength(2);
      // the friend gave a key — the AI gives the ticket, the person confirms, the package goes to the friend
      const give = await run('tickets_give', { ticket: list[0].id, to_key: vera.holderKey('from-gw') });
      const pkg = (await confirm(give.confirmation)).package;
      await vera.acceptDocument(pkg);
      expect((await admit(vera, list[0].id)).ok).toBe(true);
      // at the entrance the turnstile calls the phone; the person confirms on their own page, the AI sees only the request
      const page = await (await ownerRequest(srv.url, gw.ownerToken)).text();
      expect(page).toContain('turnstile will call your phone');
      expect(page.includes('accordhold:')).toBe(false);
      const [gate, phone] = proximityPair();
      const answered = answerEntry(gw, phone);
      const admitted = w.cinema.admit(gate);
      const asked = await next(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Entry by ticket'));
      expect(asked.data.details.ticket).toBe(list[1].id);
      await confirm(asked.data.id);
      expect((await admitted).ok).toBe(true);
      expect(await answered).not.toBeNull();
    } finally { srv.stop(true); gw.agent.close(); }
  });
});
