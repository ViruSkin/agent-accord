// Trips (ADR 0112): a station says once when a trip left and arrived, and every deal of everybody on board is settled by it, compensation for a delay included.
import { proximityPair, selectDisclosures, type HashId } from 'accord-core';
import { Station } from '../../../accord-node/examples/travel/station.ts';
import { Carrier, type StationRef, type Trip } from '../../../accord-node/examples/travel/carrier-service.ts';
import { atDoor, bookTrip, quoteTrip } from '../../../accord-agent/examples/travel/travel.ts';
import { closed, deposited, MINUTE, must, type StartSphere } from './site.ts';

const STATIONS = { HKT: 'Phuket Airport', BKK: 'Bangkok Airport', PBT: 'Phuket Bus Terminal', KBI: 'Krabi Bus Terminal' };
const LINES = [
  { id: 'air', name: 'Monsoon Air', description: 'Flights to Bangkok', from: 'HKT', to: 'BKK', fare: 1_900_00, minutes: 85, code: 'MA' },
  { id: 'coach', name: 'Southern Coaches', description: 'Coaches to Krabi', from: 'PBT', to: 'KBI', fare: 250_00, minutes: 180, code: 'SC' },
] as const;

export const travel: StartSphere = async s => {
  const stations = new Map<string, Station>(), refs: StationRef[] = [];
  for (const [code, name] of Object.entries(STATIONS)) {
    const m = await s.member({ id: `station-${code.toLowerCase()}`, role: 'station', name, from: s.notary, claims: { legal_name: name, station: code }, where: { profile: { description: 'Says when a trip left and arrived; sells nothing' } }, serve: () => ({ behavior: {} }) });
    must(await m.node.bindPassport(), name);
    const c = m.node.credentialState()!;
    stations.set(code, new Station(m.node, code));
    refs.push({ code, did: m.did, credential: { credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['station', 'legal_name']) } });
  }
  const lines: { l: typeof LINES[number]; c: Carrier; url: string; trips: Trip[] }[] = [];
  for (const l of LINES) {
    let c!: Carrier;
    const trips: Trip[] = [];
    const m = await s.member({ id: l.id, role: 'transport', name: l.name, from: s.notary, claims: { legal_name: l.name }, where: { profile: { description: l.description } },
      serve: n => { c = new Carrier(n, { chains: [s.chain.did], arbiters: s.accepted, trips, stations: refs, change_min: 30, timing: { cancel_before_ms: MINUTE, deposit_ms: 10 * MINUTE, claim_ms: 10_000, silent_after_ms: 24 * 60 * MINUTE } }); return { behavior: c.behavior() }; } });
    lines.push({ l, c, url: m.url, trips });
  }
  const me = await s.person({ id: 'traveler', name: 'Marco Rossi', from: s.notary, area: 'Chalong' }), phone = me.party!;

  return { id: 'travel', async story(t) {
    const { l, c, url, trips } = t.r.pick(lines), dep = Math.ceil((Date.now() + 40 * MINUTE) / (10 * MINUTE)) * 10 * MINUTE;
    const trip: Trip = { trip: `${l.code}${t.r.int(100, 999)}`, from: l.from, to: l.to, departs_at: new Date(dep).toISOString(), arrives_at: new Date(dep + l.minutes * MINUTE).toISOString(), seats: 40, fare: l.fare, currency: s.currency,
      tiers: [{ late_min: 60, amount: Math.round(l.fare / 5) }, { late_min: 120, amount: Math.round(l.fare / 4) }], refund_late_min: 120 };
    trips.splice(0, trips.length, trip);   // the next trip of the timetable
    const id: HashId = await bookTrip(me, await quoteTrip(me, { carrier: { did: c.did, url }, trip: trip.trip, from: l.from, to: l.to, max: 5_000_00 }, { arbiters: s.arbiters }), s.chain);
    t.log(`travel: ${trip.trip}, ${STATIONS[l.from]} to ${STATIONS[l.to]}`);
    await deposited(phone, id, 'carrier');
    await t.pause(4, 8);
    const from = stations.get(l.from)!, to = stations.get(l.to)!, at = { trip: trip.trip, what: 'departure' as const, at: trip.departs_at };
    if (t.r.chance(0.12)) { must(await from.post(at, { cancelled: 1 }), 'cancelled'); t.log('travel: cancelled, the fare and the whole compensation go to the passenger'); return closed(phone, id); }
    const [door, hand] = proximityPair();
    must((await Promise.all([c.board(id, door), atDoor(me, id, hand)]))[0], 'boarding');
    must(await from.post(at, { late_min: t.r.int(0, 12) }), 'departure');
    await t.pause(8, 15);
    const late = t.r.chance(0.3) ? t.r.int(65, 150) : t.r.int(0, 20);
    must(await to.post({ trip: trip.trip, what: 'arrival', at: trip.arrives_at }, { late_min: late }), 'arrival');
    if (late >= 60) t.log(`travel: ${late} minutes late, the compensation comes by itself`);
    await closed(phone, id);
  } };
};
