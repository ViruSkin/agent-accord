// Device agents in other spheres (ADR 0110): a door panel orders food and takes the bag from the courier; a player buys a track and plays it.
import { expect, test, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(90_000);
import { join } from 'node:path';
import { proximityPair, type Did, type HashId, type Json } from '../../accord-core/src/index.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { Device, type DeviceService } from '../../accord-agent/src/index.ts';
import { foodForDevice } from '../../accord-agent/examples/food/device.ts';
import { mediaForDevice } from '../../accord-agent/examples/media/device.ts';
import { play } from '../../accord-agent/examples/media/media.ts';
import { startFoodWorld, CUR as FOOD_CUR } from '../src/food-world.ts';
import { startMediaWorld } from '../src/media-world.ts';
import { CUR } from '../src/world.ts';

const m = (amount: number, currency = FOOD_CUR) => ({ amount, currency }), until = new Date(Date.now() + 86_400_000).toISOString();
const here = { lat_e6: 7_820_000, lon_e6: 98_300_000 };
const stops: (() => void)[] = [];
afterAll(() => { for (const s of stops.reverse()) s(); });
type Chain = { did: Did; url: string; chain: string };

/** An owner with money and a device allowed to order by itself in one sphere. */
async function household(dir: string, chain: Chain, passport: (gw: Gateway) => Promise<void>, mint: (gw: Gateway) => Promise<void>, service: DeviceService, cur = FOOD_CUR) {
  const gw = await Gateway.init(join(dir, 'gw'), { zone: here, address: { house: '7', street: 'Kata Road' } });
  await passport(gw);
  const srv = await startGateway(gw, { port: 0, chain }); stops.push(() => { srv.stop(true); gw.agent.close(); });
  await mint(gw); await gw.agent.party!.wallet.waitBalance(cur, 1_000_00);
  const d = await Device.init(join(dir, 'device'), [service]); stops.push(() => d.stop());
  await d.start({ chain, port: 0 });
  await gw.devices.grant(d.pairing(), 'Device', { until, otherwise: 'refuse', rules: [{ name: 'usual', service: service.name, mode: 'auto', max: m(500_00, cur), limits: [{ per_ms: 86_400_000, count: 1 }] }] }, m(600_00, cur));
  return { gw, d };
}

/** The owner is told what the device has bought (ADR 0148). */
const told = (gw: Gateway, id: HashId) => new Promise<void>(r => { const off = gw.agent.onBehalf.on(t); function t() { if (gw.agent.onBehalf.get(id)) { queueMicrotask(() => off()); r(); } } t(); });

test('food: the panel orders a dish, the kitchen and the courier agree to the power of attorney, the bag is checked at the door', async () => {
  const w = await startFoodWorld({ dir: new URL('../.test-data/device-food/', import.meta.url).pathname }); stops.push(() => w.stop());
  const thai = await w.addKitchen('Krua Thai', { cuisine: 'thai', license: true, location: here, cook_ms: 1_000, menu: [{ code: 'pad-thai', title: 'Pad Thai with shrimp', cuisine: 'thai', price: m(120_00), veg: false }] });
  const niran = await w.addCourier('Niran', { location: here, base: m(40_00), per_pickup: m(20_00), ride_ms: 1_000 });
  const { gw, d } = await household(w.dir, w.chain, async gw => { await gw.agent.applyCredential(w.registry.did, w.registryUrl, { name: 'Anna', document: { country: 'TH', number: 'anna' } }); await gw.agent.awaitCredential(); },
    gw => w.mint(gw.agent.payTo(), 1_000_00), foodForDevice({ chain: w.chain, timing: { accept_ms: 15_000, ready_ms: 40_000, deliver_ms: 60_000 } }));
  d.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await d.agent.addIndexer(w.indexer.ix.did, w.indexer.url);
  let id: HashId | undefined;
  const cooking = new Promise<void>(r => thai.onStart(() => r()));
  d.need({ id: 'dinner', service: 'food', want: { filters: [{ path: 'cuisine', op: 'eq', value: 'thai' }], quantity: 1 } as unknown as Record<string, Json> });
  const done = await d.until('dinner');
  expect(done).toMatchObject({ state: 'done', amount: m(180_00) });
  id = done.agreement as HashId;
  await cooking;
  thai.ready(id);
  expect((await niran.pickUp(id, 0)).ok).toBe(true);
  const [door, near] = proximityPair();
  expect((await Promise.all([niran.deliver(id, 0, door), d.answerMeeting(near)]))[0].ok).toBe(true);
  expect(d.allowanceLeft()).toBe(420_00);
  await told(gw, id);
});

test('media: the player buys a track with its owner\'s money and plays it itself', async () => {
  const w = await startMediaWorld({ dir: new URL('../.test-data/device-media/', import.meta.url).pathname }); stops.push(() => w.stop());
  const { gw, d } = await household(w.dir, w.chain, async gw => { await gw.agent.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Anna', birth_date: '1985-03-08' }); const p = gw.agent.awaitCredential(); await w.approveLast(); await p; },
    gw => w.mint(gw.agent.payTo(), 1_000_00), mediaForDevice({ chain: w.chain, services: [w.svc.music.ref] }), CUR);
  d.need({ id: 'song', service: 'media', want: { item: 't-morning' } });
  const done = await d.until('song');
  expect(done).toMatchObject({ state: 'done' });
  await told(gw, done.agreement as HashId);
  expect((await play(d.agent, w.svc.music.ref, 't-morning')).content.length).toBeGreaterThan(0);
});
