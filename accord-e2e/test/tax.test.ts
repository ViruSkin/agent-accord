// Tax in a deal (spec 12 §Tax in a deal, ADR 0099): the tax authority of a jurisdiction sets a rate per currency and a treasury; a payout
// that the plan declared taxable reaches the recipient minus the tax, the tax goes to the treasury. The amount and currency are hidden: the share
// is checked by a proof against the network's rate table.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair, hashId, signWarrant, type HashId } from '../../accord-core/src/index.ts';
import { Party, ChainClient, taxTerms, taxTermsCm, type TaxTerms, type PlanPublic } from '../../accord-chain/src/index.ts';
import { disclose } from '../../accord-auditor/src/index.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { startWorld, CUR, REPO, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8'));
const order = json('examples/commerce/order.json'), policy = { confirm_ms: 2000, handover_ms: 60_000 };
let w: World, collector: Party;
const parties: Party[] = [];
beforeAll(async () => { w = await startWorld({ dir: new URL('../.test-data/tax/', import.meta.url).pathname, policy, tax: l => l.product_code.startsWith('paint') ? 'reduced' : 'standard' }); }, 180_000);
afterAll(() => { parties.forEach(p => p.close()); w?.stop(); });
const open = async (name: string) => { const p = await Party.open({ dir: w.dir + name, keys: generateKeyPair(), url: w.chain.url, chain: w.chain.chain }); parties.push(p); return p; };
const seen = (p: Party, id: string, ok: (d: NonNullable<ReturnType<Party['deal']>>) => boolean) =>
  new Promise<void>(r => { const t = () => { const d = p.deal(id); return !!d && ok(d); }; const off = p.on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });

describe('tax in a deal', () => {
  test('the tax authority sets the rate; a taxable payout reaches the recipient without the tax, the tax goes to the treasury; a non-taxable one arrives in full', async () => {
    const [court, tax] = w.auditors;
    const treasury = await open('treasury'), seller = await open('seller'), buyer = await open('buyer');
    const send = async (k: typeof tax, body: Record<string, unknown>) => {
      const c = await ChainClient.connect(w.chain.url, k!.a.keys, w.chain.chain);
      try { return await c.send('tax.rate', body as never); } finally { c.close(); }
    };
    const rate = { currency: CUR, rates: [{ kind: 'standard', bp: 2000 }, { kind: 'reduced', bp: 1000 }, { kind: 'zero', bp: 0 }], treasury: await treasury.treasury([CUR]) };
    expect((await send(court, rate)).error).toContain('tax authority');           // the court does not set rates
    expect((await send(tax, { ...rate, currency: 'THB' })).error).toContain('tax authority');   // another jurisdiction
    expect((await send(tax, { ...rate, rates: [{ kind: 'standard', bp: 20_000 }] })).error).toContain('bp');
    expect((await send(tax, { ...rate, rates: [rate.rates[0], rate.rates[0]] })).error).toContain('different');
    expect((await send(tax, { ...rate, treasury: treasury.address })).error).toContain('treasury.key');
    expect((await send(tax, rate)).error ?? null).toBe(null);
    expect(await fetch(new URL('/tax', w.chain.url)).then(r => r.json())).toMatchObject([{ currency: CUR, rates: rate.rates }]);

    await w.mint(buyer.address, 20_000); await buyer.wallet.waitBalance(CUR, 20_000);
    const deal = async (terms: TaxTerms | null) => {
      const id = hashId({ deal: crypto.randomUUID() });
      buyer.bind(id, id); seller.bind(id, id);
      const plan: PlanPublic = { payer: 'b', payouts: [{ to: 's', release: { fact: 'ok', by: 'b' }, ...(terms ? { tax: taxTermsCm(terms) } : {}) }], refund_all: { fact: 'no', by: 's' } };
      if (terms) await expect(buyer.lock(id, { plan, keys: { b: buyer.dealKey(id).did, s: seller.dealKey(id).did }, currency: CUR, lines: [{ cap: 10_000, to: seller.address, tax: taxTerms('zero') }] })).rejects.toThrow('terms of tax');
      expect((await buyer.lock(id, { plan, keys: { b: buyer.dealKey(id).did, s: seller.dealKey(id).did }, currency: CUR, lines: [{ cap: 10_000, to: seller.address, ...(terms ? { tax: terms } : {}) }] })).ok).toBe(true);
      await seen(buyer, id, d => !!d.lines[0]?.opening);
      expect((await buyer.fact(id, 'b', 'ok')).ok).toBe(true);
      await seen(seller, id, d => d.closed);
    };
    await deal(taxTerms('standard'));
    await seller.wallet.waitUntil(() => seller.wallet.balance(CUR) === 8_000);
    await treasury.wallet.waitUntil(() => treasury.wallet.balance(CUR) === 2_000);
    // nothing written by the seller's side was needed, and a treasury that was away finds the tax afterwards
    treasury.close();
    const again = await Party.open({ dir: w.dir + 'treasury', keys: treasury.keys, url: w.chain.url, chain: w.chain.chain }); parties.push(again); collector = again;
    await again.wallet.waitUntil(() => again.wallet.balance(CUR) === 2_000);
    await deal(null);
    await seller.wallet.waitUntil(() => seller.wallet.balance(CUR) === 18_000);
    expect(again.wallet.balance(CUR)).toBe(2_000);
    // one payout for things of different kinds: 6 000 at 10 %, 4 000 at 0 %
    await w.mint(buyer.address, 10_000); await buyer.wallet.waitBalance(CUR, 10_000);
    await deal(taxTerms([{ kind: 'reduced', share: 6_000 }, { kind: 'zero', share: 4_000 }]));
    await seller.wallet.waitUntil(() => seller.wallet.balance(CUR) === 27_400);
    await again.wallet.waitUntil(() => again.wallet.balance(CUR) === 2_600);
  });

  test('a purchase in a shop: the shop names the kind of tax, the network sees only a hash, a warrant opens it (ADR 0135)', async () => {
    const shop = w.shop.node.party!, before = shop.wallet.balance(CUR), had = collector.wallet.balance(CUR);
    const r = await buy(w.agent, { query: json('examples/queries/paint-large.json'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy });
    if (!r.ok) throw new Error(JSON.stringify(r.refusals));
    const id = r.agreementId as HashId;
    await seen(shop, id, d => !!d.lines[0]?.opening);
    const price = shop.deal(id)!.lines[0]!.opening!.cap;
    expect(w.agent.party!.deal(id)!.plan.payouts[0]!.tax).toMatch(/^0x[0-9a-f]{64}$/);
    expect(JSON.stringify(w.agent.party!.deal(id)!.plan)).not.toContain('reduced');
    await w.shop.node.fact(id, 'handed_over');
    await w.agent.deals.fact(id, 'received');
    const tax = Math.floor(price / 10);
    expect(price).toBeGreaterThan(0);
    await shop.wallet.waitUntil(() => shop.wallet.balance(CUR) === before + price - tax);
    await collector.wallet.waitUntil(() => collector.wallet.balance(CUR) === had + tax);
    const [court, office] = w.auditors, warrant = signWarrant(court!.a.keys, { to: office!.a.did, scope: { escrow: id }, reason: 'what it was for', ttlMs: 3_600_000 });
    const opened = await disclose(office!.a.keys, w.auditors.map(x => ({ did: x.a.did, url: x.url })), warrant, { chainUrl: w.chain.url });
    const claim = opened.items.map(x => x).find(x => x.payload.kind === 'claim' && x.payload.tax_terms)!;
    expect(claim.errors).toEqual([]);
    expect(claim.payload.kind === 'claim' && claim.payload.tax_terms!.parts).toEqual([{ kind: 'reduced', share: price }]);
  });
});
