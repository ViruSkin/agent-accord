// Finding arbiters through an indexer (spec 06 §Finding arbiters, ADR 0157) and the time for an answer in a dispute (ADR 0156).
import { expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(110_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARBITER_SCHEMA, writeJson, type HashId } from '../../accord-core/src/index.ts';
import { Arbiter, startServer } from '../../accord-arbiter/src/index.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { buy, disputeDeposit } from '../../accord-agent/examples/commerce/buy.ts';
import { startWorld, CUR, REPO, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8')), order = json('examples/commerce/order.json');
const policy = { confirm_ms: 60_000, handover_ms: 60_000 };
let w: World;
const stops: { stop(f?: boolean): void }[] = [];
beforeAll(async () => { w = await startWorld({ dir: new URL('../.test-data/arbiters/', import.meta.url).pathname, policy }); w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl); }, 110_000);
afterAll(() => { for (const s of stops) s.stop(true); w?.stop(); });

test('arbiters are found through an indexer; one that nobody has accredited is not among them', async () => {
  const ix = await Indexer.init(join(w.dir, 'arbiter-indexer'), [ARBITER_SCHEMA], { accreditors: {}, required_claims: [], require_credential: null });
  const s = await ixServe(ix, 0), url = `http://127.0.0.1:${s.port}`; stops.push(s);
  const stranger = await Arbiter.init(join(w.dir, 'stranger'), { name: 'Cheapest of all', tariff: { currency: CUR, brackets: [{ upto: null, fee: 1 }] } });
  const ss = startServer(stranger, 0); stops.push(ss); stranger.node.setConfig({ public_url: `http://127.0.0.1:${ss.port}` });
  await w.arbiters[0]!.a.list(ix.did, url, { profiles: ['commerce/v1'], languages: ['en', 'th'] });
  await w.arbiters[1]!.a.list(ix.did, url, { languages: ['en'] });
  await stranger.list(ix.did, url, { languages: ['en'] });
  await w.agent.addIndexer(ix.did, url);
  const dids = async (o: object) => (await w.agent.findArbiters({ currency: CUR, ...o })).map(x => x.did);
  const [one, two] = w.arbiters.map(x => x.a.did);
  expect((await w.agent.findArbiters({ currency: CUR, amount: 50_000 })).map(x => [x.did, x.fee])).toEqual([[one!, 2_000], [two!, 150_000]]);
  expect(await dids({ language: 'th' })).toEqual([one!]);
  expect(await dids({ profile: 'taxi/v0' })).toEqual([two!]);          // the second one judges any deals
  expect(await dids({ language: 'fr' })).toEqual([]);
});

test('the arbiter waits for the answers of those whose money is at stake, but not for ever', async () => {
  const arb = w.arbiters[0]!.a;
  writeJson(join(arb.node.dir, 'arbiter.json'), { ...arb.config(), dispute_answer_ms: 15_000 });
  const dispute = async () => {
    const r = await buy(w.agent, { query: json('examples/queries/paint-large.json'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy });
    if (!r.ok) throw new Error(JSON.stringify(r.refusals));
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    expect((await w.agent.deals.fact(id, 'disputed', { reason: 'dented' })).ok).toBe(true);
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    await w.agent.openDispute(id, 'the tin is dented');
    return id;
  };
  const id = await dispute(), ruling = { amounts: { seller: 0, carrier: 0 }, forfeit: ['seller'], reason: 'dented' };
  expect(arb.case(id)!.answer!.waiting.sort()).toEqual(['carrier', 'seller']);
  await expect(arb.rule(id, ruling)).rejects.toThrow('may answer until');
  await w.shop.node.openDispute(id, 'it left us whole');
  expect(arb.case(id)!.answer!.waiting).toEqual(['carrier']);
  await w.carrier.node.openDispute(id, 'it was whole when we took it');
  expect((await arb.rule(id, ruling)).ok).toBe(true);
  // nobody answers: the ruling comes when the time is over
  const silent = await dispute(), until = Date.parse(arb.case(silent)!.answer!.until);
  await new Promise(r => setTimeout(r, until - Date.now() + 100));
  expect((await arb.rule(silent, ruling)).ok).toBe(true);
});
