// Group trips (ADR 0088): the network itself counts the group. Enough people by the moment of the decision — the trip goes; too few — everybody gets the money back.
import { proximityPair } from 'accord-core';
import { Guide } from '../../../accord-node/examples/tours/guide-service.ts';
import { arrive, bookTrip, quoteTrip } from '../../../accord-agent/examples/tours/tour.ts';
import { closed, must, listed, type StartSphere } from './site.ts';

const TRIPS = [['Kayaks in Phang Nga Bay', 'Phang Nga', 1_400], ['Sunset by longtail boat', 'Rawai', 900], ['Snorkelling at Coral Island', 'Chalong', 1_200]] as const;

export const tours: StartSphere = async s => {
  const ix = await s.indexer('indexer-tours', 'Trips Index', 'tours-indexer', { require_credential: ['organization', 'person'] });
  let guide!: Guide;
  await s.member({ id: 'guide', role: 'guide', name: 'Mango Boat Trips', from: s.notary, claims: { legal_name: 'Mango Boat Trips' }, where: { profile: { description: 'Small groups by sea' } }, serve: n => { guide = new Guide(n, { chains: [s.chain.did] }); return { behavior: guide.behavior() }; } });
  must(await guide.node.bindPassport(), 'the guide');
  await guide.node.fetchSchemas(ix.did, ix.url);
  await guide.publishCard(ix.did, { name: 'Mango Boat Trips' });
  await guide.node.register(ix.did, ['organization', 'legal_name']);
  const tourists = await Promise.all([['tourist-1', 'Clara Jensen'], ['tourist-2', 'Tomas Silva'], ['tourist-3', 'Yuki Mori']].map(([id, name]) => s.person({ id: id!, name: name!, from: s.notary, area: 'Karon', indexers: [ix] })));
  let n = 0;

  return { id: 'tours', async story(t) {
    const [title, place, thb] = t.r.pick(TRIPS), code = `trip-${++n}`;
    await listed(ix.ix, guide.node, () => guide.addTrip({ code, title, place, starts_in_ms: 60_000 * (t.patience ?? 1), duration_ms: 45_000, decide_before_ms: 15_000, price: { amount: thb * 100, currency: s.currency }, min: 3, max: 6 }, ix.did));
    const people = t.r.chance(0.25) ? tourists.slice(0, 2) : tourists;
    t.log(`tours: ${title}, ${people.length} of 3 needed`);
    const booked = [];
    for (const a of people) {
      const { hits } = await a.searchEverywhere({ schema: 'tours', type: 'tour.trip', filters: [] }), hit = hits.find(h => (h.record.body as { code: string }).code === code);
      if (!hit) throw new Error('the trip is not found');
      booked.push({ a, ...await bookTrip(a, await quoteTrip(a, hit), { chain: s.chain }) });
      await t.pause(1, 3);
    }
    t.log(`tours: ${(await booked[0]!.outcome).result === 'reached' ? 'the group has gathered, the trip goes' : 'too few people, everybody gets the money back'}`);
    for (const b of booked) if ((await b.outcome).result === 'reached') {   // at the pier the phones meet
      const [x, y] = proximityPair();
      must((await Promise.all([guide.checkIn(b.id, x), arrive(b.a, b.id, y)]))[0], 'on board');
    }
    await Promise.all(booked.map(b => closed(b.a.party!, b.id)));
  } };
};
