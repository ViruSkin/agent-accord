// End-to-end "insurance" scenarios (insurance/v0, ADR 0170, ADR 0169): a policy under a reserve everybody can check, a payment by a posted fact without
// the person, damage by an assessor's document, a refusal before the arbiter, no room in the reserve, giving the policy up.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { postedTopic, type HashId, type Json } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import type { Node } from '../../accord-node/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { startRegulator } from '../src/reserves.ts';
import { PolicyInsurer, assess } from '../../accord-insurer/examples/policy/policy-insurer.ts';
import { claim, disputeClaim, giveUp, insure, quotePolicy, watchPolicy, type PolicyNews } from '../../accord-agent/examples/insurance/insurance.ts';

let w: World, ins: PolicyInsurer, url: string, station: Node, assessor: Node, reg: Awaited<ReturnType<typeof startRegulator>>, trip = 0;
const topic = (t: string) => postedTopic({ train: t } as Json), stops: (() => void)[] = [];
const bal = (p: Party) => p.wallet.balance(CUR), waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));
const me = () => w.agent.party!, them = () => ins.node.party!;
beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/insurance/', import.meta.url).pathname, buyerFunds: 2_000_000 });
  reg = await startRegulator(w, { min_bp: 2_500, every_ms: 60_000 });
  station = (await w.org('station', { legal_name: 'Central Station' }, () => ({}))).node;
  assessor = (await w.org('assessor', { legal_name: 'Independent Assessors' }, () => ({}))).node;
  const org = await w.org('cover', { legal_name: 'Harbor Mutual', insurance_license: true }, n => {
    ins = new PolicyInsurer(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, currency: CUR, trust: w.trustView, products: [
      { code: 'trip', offer: a => ({ object: `train ${a.train}`, rules: [{ kind: 'delay', posted: { by: station.did, topic: topic(String(a.train)), field: 'late_min', min: 60 }, pays: 30_000 }], limit: 30_000, premium: 2_000, plan: { parts: 1, period_ms: 60_000, cover_ms: 30_000, claim_ms: 20_000 } }) },
      { code: 'home', offer: a => Number(a.value) > 0 ? { object: 'a home', rules: [{ kind: 'water', assessors: [assessor.did], deductible: 10_000 }], limit: Number(a.value), premium: 5_000, plan: { parts: 4, period_ms: 45_000, cover_ms: 30_000, claim_ms: 20_000 } } : null }] });
    return { behavior: ins.behavior(), extra: ins.reserve.handlers() };
  });
  url = org.url;
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await w.mint(ins.node.payTo(), 1_000_000); await them().wallet.waitBalance(CUR, 1_000_000);
  await reg.lock(ins.reserve, 100_000);                                            // bears promises of 400 000 in all
}, 240_000);
afterAll(() => { for (const s of stops) s(); ins?.stop(); w?.stop(); });

const quote = (product: string, ask: Record<string, Json>, kind: string, min_limit: number, reserves = reg.trust) =>
  quotePolicy(w.agent, { did: ins.did, url }, { product, ask, kinds: [kind], min_limit, max_premium: 20_000, witnesses: [station.did, assessor.did], reserves, arbiters: w.buyerArbiters });
const stated = () => w.chainNode.state.stakes[ins.reserve.id]!.promised!.total;
const damage = (policy: HashId, amount: number, at = new Date()) => { const d = assess(assessor, w.agent.did, { policy, kind: 'water', at: at.toISOString(), damage: { amount, currency: CUR } }); w.agent.documents.add([d]); return d.document.id; };

describe('insurance', () => {
  test('a late train: the station posts it, the money comes by itself; the second time nothing is paid', async () => {
    await expect(quote('trip', { train: 'X' }, 'delay', 30_000, { ...reg.trust, min_bp: 5_000 })).rejects.toThrow('too weak');
    await expect(quote('trip', { train: 'X' }, 'theft', 30_000)).rejects.toThrow('does not insure');
    const t = `T${++trip}`, a0 = bal(me()), id = await insure(w.agent, await quote('trip', { train: t }, 'delay', 30_000), { chain: w.chain });
    expect(stated()).toBe(30_000);
    const news: PolicyNews[] = [], come = Promise.withResolvers<void>();
    stops.push(watchPolicy(w.agent, id, { chain: w.chain }, n => { news.push(n); come.resolve(); }));
    expect((await station.party!.post(topic(t), { late_min: 95 })).ok).toBe(true);
    await come.promise;
    expect(news[0]).toMatchObject({ kind: 'paid', amount: 30_000 });
    await waitBal(me(), a0 - 2_000 + 30_000);
    expect(await claim(w.agent, id, 'delay', { chain: w.chain })).toMatchObject({ ok: false, reason: 'this has already been paid' });
  });

  test('water damage: the document of the assessor, the deductible and the limit; the policy is given up — the rest of the premium is back', async () => {
    const a0 = bal(me()), id = await insure(w.agent, await quote('home', { value: 200_000 }, 'water', 200_000), { chain: w.chain });
    expect(await claim(w.agent, id, 'water', { chain: w.chain, document: damage(id, 9_000) })).toMatchObject({ ok: false, expected: 0 });
    expect(await claim(w.agent, id, 'water', { chain: w.chain, document: damage(id, 60_000, new Date(Date.now() - 3_600_000)) })).toMatchObject({ ok: false, reason: 'it did not happen while the policy covered' });
    expect(await claim(w.agent, id, 'water', { chain: w.chain, document: damage(id, 130_000) })).toMatchObject({ ok: true, amount: 120_000 });
    expect(await claim(w.agent, id, 'water', { chain: w.chain, document: damage(id, 500_000) })).toMatchObject({ ok: true, amount: 80_000 });
    await giveUp(w.agent, id);
    await waitBal(me(), a0 + 200_000 - 5_000 * Math.ceil((Date.now() - me().deal(id)!.funded_at!) / 45_000));
  });

  test('more than the reserve can bear cannot be sold: the agent sees it before paying', async () => {
    await expect(quote('home', { value: 500_000 }, 'water', 500_000)).rejects.toThrow('too small');
  });

  test('a refusal without a reason: the arbiter names the sum, it is paid from what the insurer had to put up; an unpaid ruling is taken from the reserve', async () => {
    const id = await insure(w.agent, await quote('home', { value: 100_000 }, 'water', 100_000), { chain: w.chain }), a0 = bal(me()), s0 = bal(them());
    const doc = damage(id, 50_000), before = ins.opts.trust;
    (ins.opts as { trust: unknown }).trust = () => { throw new Error('no time'); };      // the insurer does not decide
    const r = await claim(w.agent, id, 'water', { chain: w.chain, document: doc });
    (ins.opts as { trust: unknown }).trust = before;
    expect(r).toMatchObject({ ok: false, expected: 40_000 });
    await disputeClaim(w.agent, id, 'the document is in order, no answer');
    const drawn = await w.agent.drawnArbiter(id), arb = w.arbiters.find(x => x.a.did === drawn.did)!.a, fee = w.agent.arbiterSeat(id)!.fee.amount;
    await new Promise<void>(ok => { let off = () => {}; const look = () => { if ((me().deal(id)?.lines ?? []).filter(l => l?.funder === 'insurer').length === 2) { off(); ok(); } }; off = me().on(look); look(); });
    expect((await arb.rule(id, { amounts: { claim: 40_000, premium: 5_000 }, forfeit: ['insurer'], reason: 'the damage is proven' })).ok).toBe(true);
    await waitBal(me(), a0 + 40_000);
    await them().wallet.waitUntil(() => bal(them()) >= s0 - 40_000 - fee);
    // had it not paid, the regulator would take the same sum from the reserve
    await reg.take(ins.reserve.id, 40_000, w.agent.did, 'a ruling has not been paid');
    expect(w.openBal(w.agent.did)).toBe(40_000);
    await expect(quote('home', { value: 200_000 }, 'water', 200_000)).rejects.toThrow('too small');
  });
});
