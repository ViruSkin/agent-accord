// Classifieds (ADR 0018): people sell to people. A listing costs a small deposit that comes back; the money waits in the network until the two meet.
import { proximityPair, serveParticipant } from 'accord-core';
import { Board } from '../../../accord-indexer/examples/board/board-service.ts';
import { idRegistryPolicy } from '../../../accord-verifier/examples/id-registry/policy.ts';
import { buyListing, handOver, postListing, quoteListing, sellerBehavior, withdrawListing } from '../../../accord-agent/examples/board/board.ts';
import { LISTING, SCHEMA } from '../../../accord-agent/examples/board/profile.ts';
import { areaByName } from '../phuket.ts';
import { closed, DAY, must, type StartSphere } from './site.ts';

const THINGS: [string, string, number][] = [['Surfboard 7 ft', 'Used for one season', 4_500], ['Road bicycle', 'Size M, new tyres', 6_200], ['Acoustic guitar', 'With a case', 2_800], ['Baby stroller', 'Folds with one hand', 1_900], ['Camera lens 50 mm', 'No scratches', 5_400], ['Writing desk', 'Solid wood', 1_500]];

export const board: StartSphere = async s => {
  const registry = await s.registry('people-registry', 'Registry of Identity Documents', idRegistryPolicy(), ['person']);
  const ix = await s.indexer('board', 'Second Hand Phuket', 'board', { require_credential: ['person', 'organization'] }, async (x, wallet) => {
    const b = new Board(x, wallet, { max_active: 5, max_per_hour: 20, deposit: { amount: 10_00, currency: s.currency }, listing_ms: 30 * DAY, arbiter_fee_max: 500_00 }, { chains: [s.chain.did] });
    await b.use();
    return b.handlers();
  });
  const people = await Promise.all(([['seller-1', 'Oscar Lind', 'Rawai'], ['seller-2', 'Fah Charoen', 'Kamala'], ['seller-3', 'Diego Ruiz', 'Patong']] as const).map(async ([id, name, area]) => {
    const a = await s.person({ id, name, from: registry, area, indexers: [ix] });
    const srv = serveParticipant({ keys: a.keys, port: 0, handlers: a.handlers(sellerBehavior(a, { chains: [s.chain.did], chain: s.chain })) });
    s.onStop(() => { srv.stop(true); });
    return { a, area, url: `http://127.0.0.1:${srv.port}` };
  }));

  return { id: 'board', async story(t) {
    const from = t.r.pick(people), to = t.r.pick(people.filter(p => p !== from)), [title, text, thb] = t.r.pick(THINGS), venue = { did: ix.did, url: ix.url };
    const l = await postListing(from.a, venue, { title, text, price: { amount: thb * 100, currency: s.currency }, zone: areaByName(from.area).geo, deals: ['safe'] }, { chain: s.chain, publicUrl: from.url });
    if (!l.accepted) throw new Error(`the board: ${l.errors.join('; ')}`);
    t.log(`board: ${title}, ฿${thb}`);
    await t.pause(3, 6);
    const { hits } = await to.a.searchEverywhere({ schema: SCHEMA, type: LISTING, text: title.split(' ')[0] }), hit = hits.find(h => h.author === from.a.did);
    if (!hit?.url) throw new Error('the listing is not found');
    const peer = { did: hit.author, url: hit.url }, sale = await buyListing(to.a, peer, await quoteListing(to.a, peer, l.code, 'safe'), { chain: s.chain });
    await t.pause(6, 12);
    // they meet: the phones confirm the handover
    const [x, y] = proximityPair();
    await Promise.all([handOver(from.a, sale.id, x), to.a.answerMeeting(y, q => q.escrow === sale.id && q.peerRole === 'seller')]);
    must(await to.a.deals.fact(sale.id, 'received'), 'received');
    await closed(to.a.party!, sale.id);
    await withdrawListing(from.a, venue, l.code);
    await closed(from.a.party!, l.deposit);
  } };
};
