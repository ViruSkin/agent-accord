// Parcels (ADR 0113): a courier, then a parcel locker. Every hand-over is a meeting under an act; the declared value is on whoever holds the parcel.
import { proximityPair, serveParticipant, type HashId, type ProximityLink } from 'accord-core';
import { stayRegistryPolicy } from '../../../accord-verifier/examples/stay-registry/policy.ts';
import { Holder, type HolderOptions } from '../../../accord-node/examples/parcel/holder-service.ts';
import type { Act } from '../../../accord-node/examples/parcel/profile.ts';
import { acceptParcel, handParcel, quoteWay, receiveParcel, recipientBehavior, recipientHandlers, secured, sendParcel } from '../../../accord-agent/examples/parcel/parcel.ts';
import { closed, MINUTE, must, until, type StartSphere } from './site.ts';

export const parcel: StartSphere = async s => {
  const registry = await s.registry('post-registry', 'Registry of Postal Services', stayRegistryPolicy(), ['person', 'organization']);
  /** What the scales and the scanner show now. */
  let real = { seal: 'S-1', weight_g: 1_000, defects: [] as string[] };
  const inspect = (a: Act) => a.seal === real.seal && a.weight_g === real.weight_g && a.defects.length === real.defects.length ? [] : ['the parcel is not as in the act'];
  const make = async (id: string, role: string, name: string, description: string, route: HolderOptions['routes'][number], pickup: boolean) => {
    let h!: Holder;
    const m = await s.member({ id, role, name, from: registry, claims: { legal_name: name }, where: { profile: { description } }, serve: n => {
      h = new Holder(n, { chains: [s.chain.did], arbiters: s.accepted, value_max: 500_000, storage_ms: 10 * MINUTE, claim_ms: 10_000, pickup, inspect, routes: [route] }); return { behavior: h.behavior(), extra: h.handlers() }; } });
    return { h, url: m.url, route };
  };
  const courier = await make('parcel-courier', 'post', 'Swift Hands, courier', 'Collects parcels at the door', { from: 'Rawai', to: 'Locker, Patong', per_kg: 40_00, currency: s.currency, hold_ms: 10 * MINUTE }, false);
  const locker = await make('parcel-locker', 'post', 'Blue Box, parcel locker', 'A machine in Patong: it takes, keeps and gives parcels by itself', { from: 'Locker, Patong', to: 'recipient', per_kg: 15_00, currency: s.currency, hold_ms: 60 * MINUTE }, true);
  const me = await s.person({ id: 'sender', name: 'Lena Fischer', from: registry, area: 'Rawai' }), kim = await s.person({ id: 'recipient', name: 'Kim Tran', from: registry, area: 'Patong' });
  const srv = serveParticipant({ keys: kim.keys, port: 0, handlers: { ...kim.handlers(recipientBehavior(kim, { chains: [s.chain.did], expects: from => from === me.did })), ...recipientHandlers(kim) } });
  s.onStop(() => { srv.stop(true); });
  const c = courier.h.node.party!, l = locker.h.node.party!, phone = me.party!;
  /** The taker looks at the act as soon as the giver has sent it and begins the meeting. */
  const meet = async (give: (x: ProximityLink) => Promise<{ ok: boolean; error?: string | null }>, take: (x: ProximityLink) => Promise<unknown>, what: string) => {
    const [a, b] = proximityPair();
    let begun!: () => void;
    const ready = new Promise<void>(r => { begun = r; }), giving = give({ ...a, send: f => { a.send(f); begun(); } });
    await Promise.race([ready, giving]);
    must((await Promise.all([giving, take(b)]))[0], what);
  };

  return { id: 'parcel', async story(t) {
    const lost = t.r.chance(0.2);
    courier.route.hold_ms = lost ? MINUTE : 10 * MINUTE;
    real = { seal: `S-${t.r.int(1000, 9999)}`, weight_g: t.r.int(3, 48) * 100, defects: [] };
    const value = t.r.int(5, 40) * 100_00;
    const way = await quoteWay(me, { legs: [{ did: courier.h.did, url: courier.url, from: 'Rawai', to: 'Locker, Patong' }, { did: locker.h.did, url: locker.url, from: 'Locker, Patong', to: 'recipient' }],
      recipient: { did: kim.did, url: `http://127.0.0.1:${srv.port}` }, weight_g: real.weight_g, value, max: 500_00, pickup_ms: 10 * MINUTE, door: 'Patong, the locker by the market' }, { arbiters: s.arbiters });
    const id: HashId = await sendParcel(me, way, s.chain);
    t.log(`parcel: ${real.weight_g / 1000} kg, worth ฿${value / 100}`);
    await until(phone, id, () => secured(me, id));
    await Promise.all([until(c, id, () => courier.h.node.hasLine(id, 2, 'leg_1')), until(l, id, () => locker.h.node.hasLine(id, 3, 'leg_2'))]);
    await t.pause(3, 8);
    await meet(x => handParcel(me, id, real, x), x => courier.h.take(id, x), 'to the courier');
    await until(c, id, () => courier.h.node.hasFact(id, 'passed', 'sender'));
    if (lost) { t.log('parcel: the courier lost it, the declared value goes to the sender'); return closed(phone, id); }
    await t.pause(8, 15);
    await meet(x => courier.h.give(id, real, x), x => locker.h.take(id, x), 'to the locker');
    await until(kim.party!, id, d => d.facts.some(f => f.event === 'ready'));
    await t.pause(5, 12);
    await meet(x => locker.h.give(id, real, x), x => receiveParcel(kim, id, x, inspect), 'to the recipient');
    await until(kim.party!, id, d => d.facts.some(f => f.event === 'passed' && f.role === 'leg_2'));
    must(await acceptParcel(kim, id), 'accepted');
    await closed(phone, id);
  } };
};
