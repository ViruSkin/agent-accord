// Hotels (ADR 0077): the full price at once, cancellation rules kept by the network, check-in and check-out are meetings under an act, the key is a document.
import { proximityPair, type HashId } from 'accord-core';
import { stayRegistryPolicy } from '../../../accord-verifier/examples/stay-registry/policy.ts';
import { Host, publishRooms, type RoomType } from '../../../accord-node/examples/stay/host-service.ts';
import { bookStay, cancelStay, quoteStay, signCheckin, signCheckout } from '../../../accord-agent/examples/stay/stay.ts';
import { areaByName } from '../phuket.ts';
import { closed, DAY, deposited, MINUTE, must, photos, until, type StartSphere } from './site.ts';

const HOTELS = [
  { id: 'hotel-bay', name: 'Coral Bay Hotel', area: 'Patong', amenities: ['pool', 'wifi'], rooms: [['CB-STD', 'Standard room', 1_800], ['CB-SEA', 'Deluxe room, sea view', 2_900]] as const },
  { id: 'hotel-palm', name: 'Little Palm House', area: 'Kata', amenities: ['wifi'], rooms: [['LP-DBL', 'Double room, garden view', 1_200]] as const },
];

export const stay: StartSphere = async s => {
  const registry = await s.registry('stay-registry', 'Registry of Hotels', stayRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-stay', 'Hotel Index', 'stay-indexer', { require_credential: ['organization', 'person'] });
  const hosts: Host[] = [];
  for (const h of HOTELS) {
    let host!: Host;
    const location = areaByName(h.area).geo;
    await s.member({ id: h.id, role: 'hotel', name: h.name, from: registry, claims: { legal_name: h.name, lodging_license: true }, where: { profile: { description: `${h.area}: ${h.rooms.map(r => r[1].toLowerCase()).join(', ')}` } },
      serve: n => { host = new Host(n, { chains: [s.chain.did], trust: s.feed, arbiters: s.accepted, night_ms: DAY, checkin_window_ms: DAY / 2, claim_ms: 10_000, grace_ms: 60 * MINUTE,
        cancel: [{ before_ms: 2 * DAY, refund_bp: 10_000 }, { before_ms: DAY, refund_bp: 5_000 }], taxes: [{ name: 'VAT', bp: 700 }] }); return { behavior: host.behavior(), extra: host.handlers() }; } });
    for (const [code, title, night] of h.rooms) host.addRoom({ code, property: h.id, title, capacity: 2, beds: 1, area_m2: 30, night: { amount: night * 100, currency: s.currency }, count: 60, location } satisfies RoomType);
    await host.node.fetchSchemas(ix.did, ix.url);
    await publishRooms(host, ix.did, [{ property: h.id, name: h.name, kind: 'hotel', location, amenities: [...h.amenities] }]);
    await host.node.register(ix.did, ['organization', 'legal_name']);
    hosts.push(host);
  }
  const me = await s.person({ id: 'guest', name: 'Sophie Laurent', from: registry, area: 'Kata', indexers: [ix] }), phone = me.party!;

  return { id: 'stay', async story(t) {
    const { hits } = await me.searchEverywhere({ schema: 'stay', type: 'stay.room', filters: [{ path: 'capacity', op: 'range', min: 2 }], near: { ...areaByName('Karon').geo, radius_m: 20_000 } });
    if (!hits.length) return t.log('stay: no rooms');
    const hit = t.r.pick(hits), host = hosts.find(h => h.did === hit.author)!, nights = t.r.int(1, 5);
    const q = await quoteStay(me, hit, { checkin: new Date(Date.now() + t.r.int(3, 9) * DAY).toISOString(), nights, guests: 2, arbiters: s.arbiters });
    const id: HashId = await bookStay(me, q, { chain: s.chain });
    t.log(`stay: ${q.terms.room_type} for ${nights} nights`);
    await deposited(host.node.party!, id, 'host');
    await until(phone, id, d => d.lines.some(l => l?.funder === 'guest' && !!(d.plan.payouts[l.payout] as { from_deposit?: string }).from_deposit));
    await t.pause(4, 8);
    if (t.r.chance(0.2)) { await cancelStay(me, id); t.log('stay: cancelled in time, everything came back'); return closed(phone, id); }
    const room = String(t.r.int(101, 512)), act = host.checkinAct(id, { room, photos: photos(t.r) });
    { const [desk, hand] = proximityPair(); must((await Promise.all([host.checkIn(id, act, desk), signCheckin(me, id, act, hand)]))[0], 'check-in'); }
    // the stay is paid when the time to object after the check-in is over
    await until(phone, id, d => d.lines.some(l => l?.state === 'released' || (l?.state === 'claimed' && l.funder === 'guest')));
    await t.pause(5, 15);
    const out = host.checkoutAct(id, { photos: photos(t.r) });
    { const [desk, hand] = proximityPair(); must((await Promise.all([host.checkOut(id, out, desk), signCheckout(me, id, out, hand)]))[0], 'check-out'); }
    await closed(phone, id);
  } };
};
