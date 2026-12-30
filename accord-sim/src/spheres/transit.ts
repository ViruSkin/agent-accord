// City transport (ADR 0114): a day costs no more than the maximum on any carrier; rides go by blind tokens, so nobody knows who rode where.
import { TransitNetwork } from '../../../accord-node/examples/transit/network-service.ts';
import { Gate } from '../../../accord-node/examples/transit/gate.ts';
import { buyDay, closeDay, ride, spentToday, watchDays } from '../../../accord-agent/examples/transit/ride.ts';
import { closed, MINUTE, type StartSphere } from './site.ts';

export const transit: StartSphere = async s => {
  const carrier = (id: string, name: string, description: string) => s.member({ id, role: 'transport', name, from: s.notary, claims: { legal_name: name }, where: { profile: { description } }, serve: () => ({ behavior: {} }) });
  const bus = await carrier('bus', 'Island Bus', 'Buses along the west coast'), tram = await carrier('tram', 'Old Town Tram', 'A tram around Phuket Town');
  let city!: TransitNetwork;
  const m = await s.member({ id: 'city-transport', role: 'transport', name: 'Phuket City Transport', from: s.notary, claims: { legal_name: 'Phuket City Transport' }, where: { profile: { description: 'One ticket for all carriers: no more than ฿100 a day' } },
    serve: n => { city = new TransitNetwork(n, { chains: [s.chain.did], arbiters: s.accepted, tariff: { currency: s.currency, fare: 30_00, day_max: 100_00, rides: 8 }, seed: crypto.getRandomValues(new Uint8Array(32)),
      timing: { return_ms: 60 * 60_000, bill_ms: 60 * 60_000, claim_ms: 20_000 }, operators: [bus, tram].map(x => ({ did: x.did, pay_to: x.node.payTo() })) }); return { behavior: city.behavior(), extra: city.handlers() }; } });
  s.onStop(() => city.stop());
  const gates = [bus, tram].map(x => new Gate(x.node, { did: city.did, url: m.url }));
  const me = await s.person({ id: 'commuter', name: 'Mali Suwan', from: s.notary, area: 'Phuket Town' });
  s.onStop(watchDays(me, () => {}));   // the agent accepts a bill equal to its own count and disputes any other
  let n = 0;
  /** Days that are paid but not yet shared between the carriers. */
  const paid: { day: string; end: number }[] = [];

  return { id: 'transit', async story(t) {
    const day = `${new Date().toISOString().slice(0, 10)}-${++n}`;
    // a finished day is shared between the carriers by the tokens each has collected
    while (paid[0] && paid[0].end < Date.now()) await city.settle(paid.shift()!.day);
    const end = Date.now() + 15 * MINUTE;   // a day takes a quarter of an hour here
    await city.openDay(day, new Date(end));
    const id = await buyDay(me, { did: city.did, url: m.url }, { day, max: 120_00, chain: s.chain, arbiters: s.arbiters }), rides = t.r.int(1, 6);
    t.log(`transit: a day, ${rides} rides`);
    for (let i = 0; i < rides; i++) { await t.pause(2, 5); const g = t.r.pick(gates), r = await ride(me, id, (d, token) => g.open(d, token)); if (!r.open) throw new Error(`the gate: ${r.reason}`); }
    const bill = spentToday(me, id);
    await closeDay(me, id);   // the unused tokens go back, the bill comes
    await closed(me.party!, id);
    paid.push({ day, end });
    t.log(`transit: paid ฿${bill / 100}`);
  } };
};
