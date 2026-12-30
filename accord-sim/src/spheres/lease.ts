// A home for months (ADR 0037): the right to let is a document of the land office, the agent pays the rent by itself, the deposit goes by the move-out act.
import { draftDocument, proximityPair, selectDisclosures, signDocument, type Did, type HashId, type HeldDocument } from 'accord-core';
import { leaseRegistryPolicy } from '../../../accord-verifier/examples/lease-registry/policy.ts';
import { Landlord, publishUnits } from '../../../accord-node/examples/lease/landlord-service.ts';
import { TITLE_TYPE } from '../../../accord-node/examples/lease/profile.ts';
import { lease as contractOf, quoteLease, signCheckin, signLease, signMoveout, stopTimers } from '../../../accord-agent/examples/lease/lease.ts';
import { areaByName } from '../phuket.ts';
import { closed, DAY, deposited, MINUTE, must, photos, type StartSphere } from './site.ts';

const HOMES = [
  { id: 'andaman-homes', name: 'Andaman Homes', units: [['Kata, studio 12A', 'Kata', 'apartment', 1, 38, 14_000], ['Rawai, house 7', 'Rawai', 'house', 3, 120, 32_000]] },
  { id: 'old-town-rooms', name: 'Old Town Rooms', units: [['Phuket Town, room 3', 'Phuket Town', 'room', 1, 18, 6_500]] },
] as const;

export const lease: StartSphere = async s => {
  const registry = await s.registry('lease-registry', 'Registry of Landlords and Tenants', leaseRegistryPolicy(), ['person', 'organization']);
  const ix = await s.indexer('indexer-lease', 'Homes Index', 'lease-indexer', { require_credential: ['organization', 'person'] });
  const land = await s.member({ id: 'land-office', role: 'office', name: 'Phuket Land Office', from: registry, claims: { legal_name: 'Phuket Land Office', title_registry: true }, where: { profile: { description: 'Signs who owns what' } }, serve: () => ({ behavior: {} }) });
  const title = (holder: Did, property: string): HeldDocument => {
    const c = land.node.credentialState()!, { document, disclosures } = draftDocument({ type: TITLE_TYPE, holder, fields: { property, kind: 'realty', description: property }, ttlMs: 365 * DAY, decoys: 2 });
    return { document: signDocument(land.node.keys, document), disclosures, signers: [{ credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name', 'title_registry', 'organization']) }] };
  };
  const landlords: Landlord[] = [];
  for (const h of HOMES) {
    let l!: Landlord;
    // a month takes a minute here
    await s.member({ id: h.id, role: 'landlord', name: h.name, from: registry, claims: { legal_name: h.name }, where: { profile: { description: 'Homes for months' } },
      serve: n => { l = new Landlord(n, { chains: [s.chain.did], trust: s.feed, arbiters: s.accepted, timing: { checkin_ms: 10 * MINUTE, period_ms: MINUTE, claim_ms: 10_000, end_grace_ms: 10 * MINUTE } }); return { behavior: l.behavior(), extra: l.handlers() }; } });
    s.onStop(() => l.stop());
    for (const [id, area, kind, rooms, area_m2, rent] of h.units) l.addUnit({ id, kind, rooms, area_m2, rent: { amount: rent * 100, currency: s.currency }, deposit: { amount: rent * 100, currency: s.currency }, location: areaByName(area).geo, furnished: true, title: title(l.node.did, id) });
    await l.node.fetchSchemas(ix.did, ix.url);
    await publishUnits(l, ix.did, { name: h.name, kind: 'company' });
    await l.node.register(ix.did, ['organization', 'legal_name']);
    landlords.push(l);
  }
  const me = await s.person({ id: 'newcomer', name: 'Emma Novak', from: registry, area: 'Kata', indexers: [ix], funds: 50_000_000 }), phone = me.party!;
  s.onStop(() => stopTimers(me));

  return { id: 'lease', async story(t) {
    const { hits } = await me.searchEverywhere({ schema: 'lease', type: 'lease.unit', filters: [], near: { ...areaByName('Kata').geo, radius_m: 40_000 } });
    if (!hits.length) return t.log('lease: no homes');
    const hit = t.r.pick(hits), unit = (hit.record.body as { unit: string }).unit, l = landlords.find(x => x.node.did === hit.author)!;
    const id: HashId = await signLease(me, await quoteLease(me, hit, { months: 2, arbiters: s.arbiters }), { chain: s.chain, autopay: true });
    t.log(`lease: ${unit} for 2 months`);
    await deposited(l.node.party!, id, 'landlord');
    await t.pause(3, 6);
    const meters = { power_kwh: t.r.int(1_000, 9_000), water_m3: t.r.int(100, 500) }, [a, b] = proximityPair(), came = l.checkinAct(id, { photos: photos(t.r), meters, keys: 2 });
    must((await Promise.all([l.checkIn(id, came, a), signCheckin(me, id, came, unit, b)]))[0], 'check-in');
    // the second month is a payment of its own: the agent makes it by itself on the day
    await new Promise<void>(done => { let off = () => {}; const look = () => { if ((contractOf(me, id)?.paid.length ?? 0) >= 2 && l.paid(id).length >= 2) { off(); done(); } }; off = phone.on(e => { if (e.kind === 'line' || e.kind === 'closed') setTimeout(look, 300); }); });
    await t.pause(3, 8);
    const [c, d] = proximityPair(), bye = l.moveoutAct(id, { photos: photos(t.r), meters: { power_kwh: meters.power_kwh + t.r.int(80, 400), water_m3: meters.water_m3 + t.r.int(5, 30) }, keys: 2 });
    must((await Promise.all([l.checkOut(id, bye, c), signMoveout(me, id, bye, unit, d)]))[0], 'move-out');
    await closed(phone, id);
  } };
};
