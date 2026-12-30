// Search subscription (spec 03 §Search subscription, ADR 0055, 0066): the indexer publishes plans, the agent pays for a period through
// network escrow from a one-time wallet, gets a pass for a one-time key and searches with that key; the results are the same as without a subscription.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RT_PRICING, type Json, type Pricing } from '../../accord-core/src/index.ts';
import type { QueryTemplate } from '../../accord-agent/src/index.ts';
import { Indexer, SearchAccess, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { PassDesk } from '../../accord-indexer/examples/search-pass/pass-desk.ts';
import { buySearchPass, pricingOf } from '../../accord-agent/examples/search-pass/search-pass.ts';
import { Party } from '../../accord-chain/src/index.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

setDefaultTimeout(300_000);
const dir = new URL('../.test-data/search-pass/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
let w: World, paid: { ix: Indexer; url: string; desk: PassDesk; access: SearchAccess; party: Party; stop(): void };
const pricing: Pricing = { free_per_hour: 1, plans: [{ id: 'month', title: 'A month of search', period_ms: 30 * 86_400_000, price: { amount: 9_900, currency: CUR }, searches: 3 }] };
const paint: QueryTemplate = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/queries/paint-large.json'), 'utf8')) as QueryTemplate;

beforeAll(async () => {
  w = await startWorld({ dir });
  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/goods-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(join(dir, 'paid'), [schema as never], { accreditors: { [w.accreditor.did]: w.accreditorUrl }, required_claims: ['organization', 'legal_name'], chains: w.trustedChains });
  const party = await Party.open({ dir: join(dir, 'paid/chain'), keys: ix.keys, url: w.chain.url, chain: w.chain.chain });
  const access = new SearchAccess(ix, pricing);
  await access.use();
  const desk = new PassDesk(ix, access, party, { chains: [w.chain.did] });
  const s = await ixServe(ix, 0, '127.0.0.1', { extra: desk.handlers() });
  paid = { ix, url: `http://127.0.0.1:${s.port}`, desk, access, party, stop: () => s.stop(true) };
  await w.shop.node.fetchSchemas(ix.did, paid.url);
  await w.shop.node.register(ix.did, w.shopData.disclose);
  await w.agent.addIndexer(ix.did, paid.url);
});
afterAll(async () => { paid?.stop(); await w?.stop(); rmSync(dir, { recursive: true, force: true }); });

const search = () => { const b = w.agent.bind(paid.ix.did, paint)!; return w.agent.search(paid.ix.did, b.query, b.schema); };

describe('search subscription', () => {
  test('plans are in the indexer\'s journal and on request; without a subscription only the free quota', async () => {
    expect((await paid.ix.log.list()).filter(r => r.type === RT_PRICING).map(r => r.body)).toEqual([pricing as unknown as Json]);
    expect(await pricingOf(w.agent, { did: paid.ix.did, url: paid.url })).toEqual(pricing);
    const free = await search();
    expect(free.errors).toEqual([]);
    expect(free.hits.length).toBeGreaterThan(0);
    await expect(search()).rejects.toThrow(/payment_required/);
  });

  test('payment through escrow: a pass for a one-time key, the search is signed with it, the results are the same; searches on the pass are counted', async () => {
    const before = (await search().catch(() => null));
    expect(before).toBeNull();
    const bal = w.agent.party!.wallet.balance(CUR);
    const { id, pass } = await buySearchPass(w.agent, { did: paid.ix.did, url: paid.url }, 'month', { chain: w.chain, maxPrice: 10_000 });
    expect(pass.holder).not.toBe(w.agent.did);
    // the payment is not linked to the person (ADR 0066): the deal, the escrow line and the payment address hold only a one-time identity
    const seen = JSON.stringify({ deal: paid.desk.deals.deal(id), lines: paid.party.deal(id)?.lines });
    expect(seen).toContain(pass.holder);
    expect(seen).not.toContain(w.agent.did);
    expect(seen).not.toContain(w.agent.payTo().owner);
    expect(paid.party.deal(id)!.lines.find(l => l?.opening)!.opening!.payer.did).toBe(pass.holder);
    expect(w.agent.party!.wallet.balance(CUR)).toBe(bal - 9_900);
    expect(pass.searches).toBe(3);
    await paid.party.wallet.waitBalance(CUR, 9_900);                      // the pass was issued — payout to the indexer
    const a = await search(), b = await search(), c = await search();
    for (const x of [a, b, c]) expect(x.errors).toEqual([]);
    expect(a.hits.map(h => h.id)).toEqual(b.hits.map(h => h.id));
    expect(paid.access.pass(pass.holder)!.used).toBe(3);
    // the pass is used up: the one-time key has the same free quota, then a refusal
    expect((await search()).errors).toEqual([]);
    await expect(search()).rejects.toThrow(/have run out/);
  });

  test('the free share is for a person: an anonymous proof of the passport gives this hour\'s searches once, to a one-time key', async () => {
    // a person passport from a verifier accredited in the network
    const { issueCredential, generateKeyPair } = await import('../../accord-core/src/index.ts'), { searchHour } = await import('../../accord-chain/src/index.ts');
    const vk = generateKeyPair();
    await w.accreditChain(vk.did, ['verifier', 'people']);
    expect((await w.agent.party!.wallet.enroll(issueCredential(vk, { subject: w.agent.did, kind: 'person', claims: { human: true, anchor_network: `anchor:network:${'ab'.repeat(64)}` } as never, ttlMs: 86_400_000 }))).ok).toBe(true);
    const pass = await w.agent.freeSearchPass(paid.ix.did);
    expect(pass).toMatchObject({ plan: 'free', searches: 1 });
    expect(pass!.holder).not.toBe(w.agent.did);
    expect((await search()).errors).toEqual([]);
    expect(paid.access.pass(pass!.holder)!.used).toBe(1);
    // the same passport with another key: the tag of this hour is the same
    const k = generateKeyPair().did, proof = await w.agent.party!.wallet.searchProof(paid.ix.did, searchHour(), k);
    await expect(paid.access.freePass(k, proof)).rejects.toThrow(/already been given/);
    // someone else's proof does not fit another key
    await expect(paid.access.freePass(generateKeyPair().did, proof)).rejects.toThrow(/another key/);
  });

  test('the price is above what the person approved — the agent does not pay', async () => {
    await expect(buySearchPass(w.agent, { did: paid.ix.did, url: paid.url }, 'month', { chain: w.chain, maxPrice: 5_000 })).rejects.toThrow(/above the approved/);
  });
});
