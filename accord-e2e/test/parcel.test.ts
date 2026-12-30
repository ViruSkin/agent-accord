// End-to-end "parcels" scenarios (parcel/v0, ADR 0113): a parcel goes sender → courier → parcel locker → recipient; every hand-over is a
// meeting under an act, the declared value is on whoever holds the parcel; lost, damaged on the way, not collected.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, serveParticipant, type Did, type HashId } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { Holder } from '../../accord-node/examples/parcel/holder-service.ts';
import type { Act } from '../../accord-node/examples/parcel/profile.ts';
import { quoteWay, sendParcel, secured, handParcel, cancelParcel, takeBack, receiveParcel, acceptParcel, disputeParcel, actsOf, recipientBehavior, recipientHandlers, watchParcels, type ParcelNotice } from '../../accord-agent/examples/parcel/parcel.ts';

const VALUE = 400_000, FARE = 2 * 10_000 + 2 * 5_000, SEAL = { seal: 'S-481', weight_g: 1_600, defects: [] as string[] };
let w: World, courier: Holder, locker: Holder, courierUrl: string, lockerUrl: string, kim: Agent, kimSrv: { stop(f?: boolean): void; port?: number }, off: () => void;
/** What the scales and the scanner of each holder show now. */
let real = { ...SEAL };
const looks = (a: Act) => a.seal === real.seal && a.weight_g === real.weight_g && a.defects.length === real.defects.length ? [] : ['the parcel is not as in the act'];
const notices: ParcelNotice[] = [], waiting = new Set<() => void>();
const notice = (id: string, kind: ParcelNotice['kind']) => new Promise<ParcelNotice>(r => { const f = () => { const n = notices.find(x => x.id === id && x.kind === kind); if (n) { waiting.delete(f); r(n); } }; waiting.add(f); f(); });
const bal = (p: Party) => p.wallet.balance(CUR), waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));
const until = (p: Party, ok: () => boolean) => new Promise<void>(r => { if (ok()) return r(); const o = p.on(() => { setTimeout(() => { if (ok()) { o(); r(); } }, 50); }); });
const me = () => w.agent.party!, c = () => courier.node.party!, l = () => locker.node.party!;

beforeAll(async () => {
  w = await startWorld({ dir: new URL(`../.test-data/parcel${process.env.PART ?? ''}/`, import.meta.url).pathname, buyerFunds: 2_000_000 });
  const make = async (name: string, routes: { from: string; to: string; per_kg: number; hold_ms: number }[], pickup: boolean) => {
    let h!: Holder;
    const o = await w.org(name, { legal_name: name }, n => { h = new Holder(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, value_max: 500_000, storage_ms: 12_000, claim_ms: 4_000, pickup, inspect: looks, routes: routes.map(r => ({ ...r, currency: CUR })) }); return { behavior: h.behavior(), extra: h.handlers() }; });
    await w.mint(h.node.payTo(), 2_000_000); await h.node.party!.wallet.waitBalance(CUR, 2_000_000);
    return { h, url: o.url };
  };
  ({ h: courier, url: courierUrl } = await make('courier', [{ from: 'home', to: 'locker-7', per_kg: 10_000, hold_ms: 60_000 }, { from: 'home', to: 'locker-8', per_kg: 10_000, hold_ms: 4_000 }], false));
  ({ h: locker, url: lockerUrl } = await make('locker', ['7', '8'].map(k => ({ from: `locker-${k}`, to: 'recipient', per_kg: 5_000, hold_ms: 60_000 })), true));
  kim = await Agent.init(new URL(`../.test-data/parcel${process.env.PART ?? ''}/kim/`, import.meta.url).pathname);
  await kim.connectChain({ url: w.chain.url, chain: w.chain.chain });
  kimSrv = serveParticipant({ keys: kim.keys, port: 0, handlers: { ...kim.handlers(recipientBehavior(kim, { chains: [w.chain.did], expects: from => from === w.agent.did })), ...recipientHandlers(kim) } });
  await w.agent.connectChain({ url: w.chain.url, chain: w.chain.chain });
  off = watchParcels(w.agent, n => { notices.push(n); for (const f of [...waiting]) f(); });
}, 300_000);
afterAll(() => { off?.(); kim?.close(); kimSrv?.stop(true); w?.stop(); });

async function send(point = 'locker-7') {
  await Promise.all([me().idle(), c().idle(), l().idle()]);
  real = { ...SEAL };
  const b = { me: bal(me()), c: bal(c()), l: bal(l()) };
  const way = await quoteWay(w.agent, { legs: [{ did: courier.did as Did, url: courierUrl, from: 'home', to: point }, { did: locker.did as Did, url: lockerUrl, from: point, to: 'recipient' }], recipient: { did: kim.did, url: `http://127.0.0.1:${kimSrv.port}` },
    weight_g: SEAL.weight_g, value: VALUE, max: 40_000, pickup_ms: 60_000, door: 'locker 7, cell for Kim' }, { arbiters: w.buyerArbiters });
  expect(way.total).toBe(FARE);
  const id = await sendParcel(w.agent, way, w.chain);
  await until(me(), () => secured(w.agent, id));
  await Promise.all([until(c(), () => courier.node.hasLine(id, 2, 'leg_1')), until(l(), () => locker.node.hasLine(id, 3, 'leg_2'))]);
  return { id, b };
}
const meet = async <T>(give: (x: ReturnType<typeof proximityPair>[0]) => Promise<{ ok: boolean; error?: string | null }>, take: (x: ReturnType<typeof proximityPair>[0]) => Promise<T>) => {
  const [a, b] = proximityPair(); let sent!: () => void; const ready = new Promise<void>(r => { sent = r; });
  // the taker looks at the act once the giver has sent it: here — a moment later
  setTimeout(sent, 700);
  const [g] = await Promise.all([give(a), ready.then(() => take(b))]);
  expect(g.error ?? null).toBe(null);
};
const toCourier = (id: HashId) => meet(x => handParcel(w.agent, id, real, x), x => courier.take(id, x));
const toLocker = async (id: HashId) => { await until(c(), () => courier.node.hasFact(id, 'passed', 'sender')); await meet(x => courier.give(id, real, x), x => locker.take(id, x)); };

describe('parcels', () => {
  test('through a courier and a locker: nobody but the holder answers for it; each leg is paid', async () => {
    const { id, b } = await send();
    expect(await locker.door(id)).toEqual({ address: 'locker 7, cell for Kim' });
    await expect(courier.door(id)).rejects.toThrow();                       // the address is only for the last leg
    await toCourier(id); await toLocker(id);
    await notice(id, 'ready');
    await until(kim.party!, () => !!kim.party!.deal(id)?.facts.some(f => f.event === 'ready'));
    await meet(x => locker.give(id, real, x), x => receiveParcel(kim, id, x, looks));
    await notice(id, 'delivered');
    expect((await acceptParcel(kim, id)).ok).toBe(true);
    await Promise.all([waitBal(me(), b.me - FARE), waitBal(c(), b.c + 20_000), waitBal(l(), b.l + 10_000)]);
  });

  test('a courier does not take a parcel that is not as in the act; changed their mind — everything back', async () => {
    const { id, b } = await send();
    const [a, p] = proximityPair();
    void handParcel(w.agent, id, { ...real, seal: 'S-000' }, a).catch(() => {});
    await new Promise(r => setTimeout(r, 700));
    await expect(courier.take(id, p)).rejects.toThrow('not as in the act');
    expect((await cancelParcel(w.agent, id)).ok).toBe(true);
    await Promise.all([waitBal(me(), b.me), waitBal(c(), b.c), waitBal(l(), b.l)]);
  });

  test('the courier lost it: the declared value comes to the sender by itself, the locker owes nothing', async () => {
    const { id, b } = await send('locker-8');                               // this courier holds a parcel for at most 4 seconds
    await toCourier(id);
    expect((await notice(id, 'lost')).text).toContain('leg_1');
    await Promise.all([waitBal(me(), b.me + VALUE), waitBal(c(), b.c - VALUE), waitBal(l(), b.l)]);
  });

  test('the seal broke at the courier: the locker takes it only with this in the act, the sender disputes, the courier pays', async () => {
    const { id, b } = await send();
    await toCourier(id);
    real = { ...real, defects: ['the seal is broken'] };
    await toLocker(id);
    expect((await notice(id, 'damaged')).text).toContain('leg_1');
    expect((await actsOf(w.agent, id, 1)).in!.defects).toEqual(['the seal is broken']);
    expect((await disputeParcel(w.agent, id, 'handed over sealed, the courier passed it on open')).status).toBe('open');
    const drawn = await w.agent.drawnArbiter(id), arb = w.arbiters.find(x => x.a.did === drawn.did)!.a;
    expect((await arb.rule(id, { amounts: { fare_1: 0, fare_2: 10_000, value_1: 150_000, value_2: 0 }, forfeit: ['leg_1'], reason: 'by the acts the seal broke in the hands of the courier' })).ok).toBe(true);
    await Promise.all([waitBal(me(), b.me - 10_000 + 150_000), waitBal(l(), b.l + 10_000)]);
    expect(bal(c())).toBeLessThan(b.c - 150_000);
  });

  test('not collected: the sender takes it back from the locker; or nobody comes — the locker is paid for storage and owes nothing', async () => {
    const one = await send();
    await toCourier(one.id); await toLocker(one.id); await notice(one.id, 'ready');
    await meet(x => locker.give(one.id, real, x, { back: true }), x => takeBack(w.agent, one.id, x, looks));
    await notice(one.id, 'returned');
    await Promise.all([waitBal(me(), one.b.me - FARE), waitBal(l(), one.b.l + 10_000)]);
    const two = await send();
    await toCourier(two.id); await toLocker(two.id);
    await Promise.all([waitBal(me(), two.b.me - FARE), waitBal(c(), two.b.c + 20_000), waitBal(l(), two.b.l + 10_000)]);
  });
});
