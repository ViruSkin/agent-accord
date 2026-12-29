// The principal acts in an open deal a representative has made for them (spec 04 §The principal acts, ADR 0152): the representative does nothing after the purchase.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(60_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, MT_ARBITER_WHERE, createEnvelope, fetchLog, proximityPair, request, serveParticipant, type Did, type HashId, type Json, type KeyPair } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { Gateway } from '../../accord-gateway/src/index.ts';
import { HitBook, coreTools, type Tool } from '../../accord-gateway/src/tools.ts';
import { commerceTools } from '../../accord-gateway/examples/commerce/purchase.ts';
import { startWorld, CUR, REPO, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8')), order = json('examples/commerce/order.json');
const policy = { confirm_ms: 2000, handover_ms: 60_000 };
let w: World, gw: Gateway, tools: Tool[], seq = 0, gran: Agent, srv: ReturnType<typeof serveParticipant>, allowance: string;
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

/** What her AI calls, and she confirms on her page. */
const tool = async (name: string, args: Record<string, unknown>) => {
  const { confirmation } = await tools.find(t => t.name === name)!.run(args as never) as { confirmation: string };
  await gw.decide(confirmation, true);
  for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; if (e.kind === 'action.failed') throw new Error(JSON.stringify(e.data)); if (e.kind === 'action.done' && (e.data as { id: string }).id === confirmation) return (e.data as { result: any }).result; }
};

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/principal/', import.meta.url).pathname, policy });
  gw = await Gateway.init(join(w.dir, 'gran')); gran = gw.agent;
  const book = new HitBook(); tools = [...coreTools(gw, book), ...commerceTools({ chain: w.chain, arbiters: w.buyerArbiters, policy })(gw, book)];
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
    await tool('accord_report', { agreement: id, event: 'cancel' });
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
    const r = await tool('commerce_dispute', { agreement: id, reason: 'nothing has come' });
    expect(r).toMatchObject({ case: 'open', arbiter: arb.did });
    expect(r.deposit).toBeGreaterThan(0);
    expect(arb.case(id)).toMatchObject({ opened_by: gran.did });
    // the arbiter sees what was bought only after she shows it; an address nobody has shown stays sealed (ADR 0155)
    const goods = async () => (await arb.terms(id)).terms as Record<string, any>;
    expect((await goods()).goods.items).toBeUndefined();
    await tool('accord_show_arbiter', { agreement: id, parts: ['goods'], text: 'this is what was ordered' });
    expect((await goods()).goods.items).toEqual((await gran.onBehalf.terms(id) as Record<string, any>).goods.items);
    expect(JSON.stringify(arb.case(id)!.evidence)).not.toContain((await goods()).goods.items[0].sku);          // the other parties see the case
    const sealed = Object.entries(await goods()).find(([, v]) => (v as { ct?: string } | null)?.ct);
    expect(sealed).toBeDefined();
    await expect(gran.showArbiter(id, ['nothing'], '')).rejects.toThrow('no sealed part');
    await arb.rule(id, { amounts: { seller: 0, carrier: 0 }, forfeit: ['carrier'], reason: 'lost on the way' });
    await closed(gran.party!, id);
    await cash(start + put);
  });

  test('gran settles with the shop and the carrier; the shop moves later, and she still finds it, though the arbiters know only the representative (ADR 0153)', async () => {
    const id = await bought(), shop = w.shop.node, start = gran.party!.wallet.balance(CUR), put = gran.party!.putIn(id)!.amount;
    await shop.fact(id, 'handed_over');
    await gran.deals.fact(id, 'disputed', { reason: 'scratched' });
    await seen(shop.party!, () => shop.party!.deal(id)?.facts.some(f => f.event === 'disputed'));
    await tool('commerce_settle', { agreement: id, seller: 10_000, carrier: 2_000 });
    const said = () => shop.party!.deal(id)!.facts.find(f => f.event === 'settlement');
    await seen(shop.party!, said);
    const data = said()!.data as Record<string, Json>;
    await shop.fact(id, 'settlement', data);
    await w.carrier.node.fact(id, 'settlement', data);
    await closed(gran.party!, id);
    await cash(start + put - 12_000);

    const old = w.shop.url;
    await w.shop.move(); await shop.whereabouts.at(w.shop.url);
    expect(w.shop.url).not.toBe(old);
    expect(await gran.locate(id, shop.did)).toBe(w.shop.url);
    expect(await gran.at(shop.did, old)).toBe(w.shop.url);
    // somebody who has only seen the deal is told nothing
    const other = await Agent.init(join(w.dir, 'other')), q = (gran.agreementOf(id).offer.terms as { arbiter_quotes: { id: string; issuer: Did }[] }).arbiter_quotes.find(q => q.issuer === w.arbiters[0]!.a.did)!;
    const ask = (k: KeyPair, body: Json) => request(new HttpChannel(w.arbiters[0]!.url), k, createEnvelope(k, { to: q.issuer, type: MT_ARBITER_WHERE, body }), MT_ARBITER_WHERE);
    await expect(ask(other.keys, { quote: q.id, side: shop.did, deal: gran.agreementOf(id) as unknown as Json })).rejects.toThrow('no such quote');
    // no arbiters to ask: an indexer that serves its records knows
    await gran.addIndexer(w.indexers[0]!.ix.did, w.indexers[0]!.url);
    await shop.reconnectIndexers();
    const fresh = await Agent.init(join(w.dir, 'fresh')); await fresh.addIndexer(w.indexers[0]!.ix.did, w.indexers[0]!.url);
    expect(new URL(await fresh.at(shop.did, old)).origin).toBe(w.shop.url);
    expect((await fetchLog(fresh.reach(shop.did, old), fresh.keys, shop.did)).records.length).toBeGreaterThan(0);
    expect(await fresh.at(other.did, old)).toBe(old);
    fresh.close(); other.close();
  });
});
