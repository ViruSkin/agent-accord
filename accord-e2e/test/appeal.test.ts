// An appeal against a ruling (spec 06 §Appeal, ADR 0164): in an open deal and in a claim after a closed one. The arbiters are ordinary services: the second one takes
// the case only because the network has drawn it.
import { expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(170_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson, type HashId } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import { fileClaim } from '../../accord-agent/src/index.ts';
import { buy, disputeDeposit } from '../../accord-agent/examples/commerce/buy.ts';
import { startWorld, REPO, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8')), order = json('examples/commerce/order.json');
const policy = { confirm_ms: 2_000, handover_ms: 60_000 }, appeal = { ms: 60_000, judge_ms: 120_000 };
let w: World;
beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/appeal/', import.meta.url).pathname, policy });
  for (const { a } of w.arbiters) writeJson(join(a.node.dir, 'arbiter.json'), { ...a.config(), tariff: w.arbiterTariffs[0], answer_ms: 60_000, appeal });
}, 110_000);
afterAll(() => w?.stop());
const until = (p: Party, t: () => boolean) => new Promise<void>(r => { const off = p.on(() => queueMicrotask(() => { if (t()) { off(); r(); } })); if (t()) { off(); r(); } });
const me = () => w.agent.party!, shop = () => w.shop.node.party!;
const purchase = async () => {
  const r = await buy(w.agent, { query: json('examples/queries/paint-large.json'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy });
  if (!r.ok) throw new Error(JSON.stringify(r.refusals));
  return { id: r.agreementId as HashId, price: (r.summary.goods_max_total as { amount: number }).amount };
};
/** Who has the case and who is the other one. */
const bench = async (id: string) => { const d = (await w.agent.drawnArbiter(id)).did, i = w.arbiters.findIndex(x => x.a.did === d); return [w.arbiters[i]!.a, w.arbiters[1 - i]!.a] as const; };

test('an open deal: the shop appeals, the other arbiter has the last word', async () => {
  const { id, price } = await purchase();
  await w.shop.node.fact(id, 'handed_over');
  expect((await w.agent.deals.fact(id, 'disputed', { reason: 'dented' })).ok).toBe(true);
  expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
  await w.agent.openDispute(id, 'the tin is dented');
  const [one, two] = await bench(id);
  await expect(w.shop.node.appeal(id, 'hasty')).rejects.toThrow('no ruling that can be appealed');
  expect((await one.rule(id, { amounts: { seller: 0, carrier: 0 }, forfeit: ['seller'], reason: 'dented' })).ok).toBe(true);
  await until(shop(), () => !!shop().deal(id)?.standing);
  expect(shop().deal(id)!.lines.every(l => l.state === 'locked')).toBe(true);

  const c = await w.shop.node.appeal(id, 'the photo is of another tin');
  expect(c).toMatchObject({ status: 'open', opened_by: w.shop.node.did, appeal: { ruling: { forfeit: ['seller'] } } });
  await until(one.node.party!, () => !!one.case(id)!.appealed);
  await w.agent.openDispute(id, 'it is the same tin');
  await expect(one.rule(id, { amounts: {}, reason: 'again' })).rejects.toThrow('final');
  expect((await two.rule(id, { amounts: { seller: price, carrier: 0 }, forfeit: ['buyer'], reason: 'another tin' })).ok).toBe(true);
  await until(me(), () => !!me().deal(id)?.closed);
  const cert = (await me().closureCert(id)).closure as { forfeit: string[]; appealed?: string };
  expect(cert.forfeit).toEqual(['buyer']);
  expect(cert.appealed).toBeDefined();
  expect(two.case(id)!.status).toBe('ruled');
});

test('a claim: the buyer appeals, the new arbiter asks the shop again', async () => {
  const { id, price } = await purchase();
  await w.shop.node.fact(id, 'handed_over'); await w.agent.deals.fact(id, 'received');
  await until(me(), () => !!me().deal(id)?.closed); await until(shop(), () => !!shop().deal(id)?.closed);
  const heard: string[] = [], asked = (n: number) => new Promise<void>(r => { const off = w.shop.node.claims.on(c => { if (!heard.includes(c.arbiter.did)) heard.push(c.arbiter.did); if (heard.length === n) { queueMicrotask(() => off()); r(); } }); });
  const first = asked(1), c = await fileClaim(w.agent, { deal: id, role: 'seller', amount: price, statement: 'no return', url: w.shop.url });
  await first;
  const [one, two] = await bench(c.id);
  await w.shop.node.claims.answer(c.id, { text: 'the can was opened', deposit: true });
  expect((await one.rule(c.id, { amounts: { claimant: 0 }, reason: 'opened' })).ok).toBe(true);
  await until(me(), () => !!me().deal(c.id)?.standing);
  const second = asked(2);
  await w.agent.appeal(c.id, 'it was not opened');
  await second;
  expect(w.shop.node.claims.get(c.id)).toMatchObject({ appeal: true, arbiter: { did: two.did } });
  expect(w.shop.node.claims.state(w.shop.node.claims.get(c.id)!)).toBe('to_answer');
  await expect(two.rule(c.id, { amounts: { claimant: price }, reason: 'hasty' })).rejects.toThrow('may answer until');
  await w.shop.node.claims.answer(c.id, { text: 'it was opened, here is the photo' });
  expect((await two.rule(c.id, { amounts: { claimant: price }, reason: 'the seal is whole' })).ok).toBe(true);
  await until(me(), () => !!me().deal(c.id)?.closed);
  const cert = (await me().closureCert(c.id)).closure;
  expect(cert.forfeit).toEqual(['respondent']);
  expect(cert.unpaid).toBeUndefined();        // the deposit has been shown to the second arbiter too
});
