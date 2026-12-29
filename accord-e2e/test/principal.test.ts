// The principal acts in an open deal a representative has made for them (spec 04 §The principal acts, ADR 0152): the representative does nothing after the purchase.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(60_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { proximityPair, serveParticipant, type HashId, type Json } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { buy, disputeDeposit } from '../../accord-agent/examples/commerce/buy.ts';
import { cancelOrder } from '../../accord-agent/examples/commerce/returns.ts';
import { startWorld, CUR, REPO, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8')), order = json('examples/commerce/order.json');
const policy = { confirm_ms: 2000, handover_ms: 60_000 };
let w: World, gran: Agent, srv: ReturnType<typeof serveParticipant>, allowance: string;
const seen = (p: Party, ok: () => unknown) => new Promise<void>(r => { const t = () => { if (ok()) { off(); r(); } }, off = p.on(t); t(); });
const closed = (p: Party, id: string) => seen(p, () => p.deal(id)?.closed);
const cash = async (v: number) => gran.party!.wallet.waitUntil(() => gran.party!.wallet.balance(CUR) === v);
/** Our agent buys for gran; she is told at once. */
const bought = async (): Promise<HashId> => {
  const r = await buy(w.agent, { query: json('examples/queries/paint-large.json'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, onBehalf: { principal: gran.did, allowance } });
  if (!r.ok) throw new Error(JSON.stringify(r.refusals));
  const id = r.agreementId as HashId;
  await new Promise<void>(r => { const off = gran.onBehalf.on(t); function t() { if (gran.onBehalf.get(id)) { queueMicrotask(() => off()); r(); } } t(); });
  await seen(gran.party!, () => gran.party!.deal(id));
  return id;
};

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/principal/', import.meta.url).pathname, policy });
  gran = await Agent.init(join(w.dir, 'gran'));
  await gran.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Malee', birth_date: '1950-03-08' });
  const passport = gran.awaitCredential(); await w.approveLast(); await passport;
  await gran.connectChain(w.chain);
  await w.mint(gran.payTo(), 1_000_000); await gran.party!.wallet.waitBalance(CUR, 1_000_000);
  srv = serveParticipant({ keys: gran.keys, handlers: gran.onBehalf.handlers(), log: gran.log, port: 0, hostname: '127.0.0.1' });
  gran.onBehalf.online(`http://127.0.0.1:${srv.port}`);
  const kit = gran.grantPowerKit(w.agent.did, { profiles: ['commerce'], roles: ['buyer'] }, { ttlMs: 86_400_000 });
  await w.agent.acceptPower(kit);
  allowance = await gran.openAllowance(w.agent.allowanceKey('gran') as never, { amount: 900_000, currency: CUR, power: kit.power });
  w.agent.acceptAllowance(allowance, 'gran', gran.did);
  await seen(w.agent.party!, () => w.agent.allowanceLeft(allowance) === 900_000);
}, 110_000);
afterAll(() => { srv?.stop(true); gran?.close(); w?.stop(); });

describe('the representative has bought and is gone', () => {
  test('gran cancels the order before it is sent: the money is back with her', async () => {
    const id = await bought(), had = gran.party!.wallet.balance(CUR), put = gran.party!.putIn(id)!.amount;
    expect((await cancelOrder(gran, id)).ok).toBe(true);
    await closed(gran.party!, id);
    await cash(had + put);
    await expect(gran.party!.rollKey(id)).rejects.toThrow('by the representative');
  });

  test('gran meets the courier herself and confirms that it has come: the shop is paid', async () => {
    const id = await bought(), shop = w.shop.node, had = shop.party!.wallet.balance(CUR);
    await shop.fact(id, 'handed_over');
    const [courier, near] = proximityPair();
    const [cosign] = await Promise.all([w.carrier.node.meet(id, courier, { with: 'buyer' }), gran.answerMeeting(near, () => true)]);
    expect((await w.carrier.node.fact(id, 'delivered', { cosign: cosign as unknown as Json })).ok).toBe(true);
    expect((await gran.deals.fact(id, 'received')).ok).toBe(true);
    await Promise.all([closed(gran.party!, id), closed(shop.party!, id)]);
    await shop.party!.wallet.waitUntil(() => shop.party!.wallet.balance(CUR) > had);
  });

  test('it has not come: gran opens a dispute, the arbiter hears her, the money and the deposit come back to her', async () => {
    const id = await bought(), arb = w.arbiters[0]!.a, start = gran.party!.wallet.balance(CUR), put = gran.party!.putIn(id)!.amount;
    await w.shop.node.fact(id, 'handed_over');
    expect((await gran.deals.fact(id, 'disputed', { reason: 'nothing has come' })).ok).toBe(true);
    const d = await disputeDeposit(gran, id);
    expect(d.ok).toBe(true);
    expect(await gran.openDispute(id, 'nothing has come')).toMatchObject({ status: 'open', opened_by: gran.did });
    await arb.rule(id, { amounts: { seller: 0, carrier: 0 }, forfeit: ['carrier'], reason: 'lost on the way' });
    await closed(gran.party!, id);
    await cash(start + put);
  });
});
