// Tickets (ADR 0016): a ticket is a document on the viewer's own key; at the door the turnstile asks the phone, a ticket works once.
import { proximityPair, type HashId } from 'accord-core';
import { idRegistryPolicy } from '../../../accord-verifier/examples/id-registry/policy.ts';
import { Cinema, type CinemaFile } from '../../../accord-node/examples/cinema/cinema-service.ts';
import { buyTickets, enter, fetchTickets, quoteTickets, returnTickets, tickets as held } from '../../../accord-agent/examples/cinema/tickets.ts';
import { areaByName } from '../phuket.ts';
import { closed, must, until, listed, type StartSphere } from './site.ts';

const FILMS = [{ code: 'reef', title: 'The Last Reef', duration_min: 110, age: '12+' }, { code: 'monsoon', title: 'Monsoon Wedding Planner', duration_min: 98, age: '0+' }, { code: 'orbit', title: 'Orbit of Two', duration_min: 124, age: '16+' }];
export const tickets: StartSphere = async s => {
  const ids = await s.registry('id-registry', 'Registry of Identity Documents', idRegistryPolicy(), ['person']);
  const ix = await s.indexer('indexer-events', 'Events Index', 'events-indexer', { required_claims: ['organization', 'legal_name'] });
  const data: CinemaFile = { organization_claims: { legal_name: 'Lotus Cinema Co., Ltd.', registration_number: '0835561000333', address: 'Phuket, Thailand' }, disclose: ['organization', 'legal_name'],
    card: { name: 'Lotus Cinema', address: 'Andaman Mall', geo: areaByName('Wichit').geo, description: 'Two halls' }, halls: [{ id: 'h1', name: 'Hall 1', rows: 10, seats: 14 }, { id: 'h2', name: 'Hall 2', rows: 6, seats: 10 }], films: FILMS, sessions: [] };
  let cinema!: Cinema;
  // a minute of the timetable is a second here
  await s.member({ id: 'cinema', role: 'cinema', name: 'Lotus Cinema', from: s.notary, claims: data.organization_claims, where: { profile: { description: FILMS.map(f => f.title).join(', ') } },
    serve: n => { cinema = new Cinema(n, data, { chains: [s.chain.did], view: s.feed.view, idRegistries: [ids.v.did], minute_ms: 1_000 }); return { behavior: cinema.behavior(), extra: cinema.handlers() }; } });
  must(await cinema.node.bindPassport(), "the cinema's passport on the network");
  await cinema.node.fetchSchemas(ix.did, ix.url);
  await cinema.publish(ix.did);
  await cinema.node.register(ix.did, data.disclose);
  const me = await s.person({ id: 'viewer', name: 'Anong Srisuwan', from: ids, area: 'Wichit', indexers: [ix] }), phone = me.party!;
  let n = 0;

  return { id: 'tickets', async story(t) {
    const film = t.r.pick(FILMS), code = `show-${++n}`;
    await listed(ix.ix, cinema.node, () => cinema.addSession({ id: code, film: film.code, hall: t.r.pick(['h1', 'h2']), starts_in_min: 60, price: { amount: t.r.int(18, 32) * 10_00, currency: s.currency }, rules: { transfers: 1, per_person: 4, settle: 'after_start', return_before_min: 10, return_fee_pct: 10 } }, ix.did));
    const { hits } = await me.searchEverywhere({ schema: 'events', type: 'event.session', filters: [{ path: 'code', op: 'eq', value: code }] });
    if (!hits[0]) throw new Error('the show is not in the search');
    const q = await quoteTickets(me, hits[0], { count: t.r.int(1, 3) }), id: HashId = await buyTickets(me, q, { chain: s.chain });
    await until(phone, id, d => d.facts.some(f => f.event === 'issued'));
    await fetchTickets(me, id);
    t.log(`cinema: ${q.terms.seats.length} tickets for ${film.title}`);
    await t.pause(4, 8);
    if (t.r.chance(0.2)) { must(await returnTickets(me, id), 'tickets returned'); t.log('cinema: the tickets are returned'); return closed(phone, id); }
    for (const x of held(me).filter(x => x.disclosures.some(d => d.name === 'starts_at' && d.value === q.terms.session.starts_at))) {
      const [gate, hand] = proximityPair();
      const [r] = await Promise.all([cinema.admit(gate), enter(me, hand, { ticket: x.document.id })]);
      if (!r.ok) throw new Error(`the turnstile: ${r.error}`);
    }
    await closed(phone, id);   // the cinema is paid when the show begins
  } };
};
