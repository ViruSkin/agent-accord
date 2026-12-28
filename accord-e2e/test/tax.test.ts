// Tax in a deal (spec 12 §Tax in a deal, ADR 0099): the tax authority of a jurisdiction sets a rate per currency and a treasury; a payout
// that the plan declared taxable reaches the recipient minus the tax, the tax goes to the treasury. The amount and currency are hidden: the share
// is checked by a proof against the network's rate table.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { generateKeyPair, hashId } from '../../accord-core/src/index.ts';
import { Party, ChainClient, type PlanPublic } from '../../accord-chain/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';

let w: World;
const parties: Party[] = [];
beforeAll(async () => { w = await startWorld({ dir: new URL('../.test-data/tax/', import.meta.url).pathname }); }, 180_000);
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
    const rate = { currency: CUR, bp: 2000, treasury: await treasury.treasury([CUR]) };
    expect((await send(court, rate)).error).toContain('tax authority');           // the court does not set rates
    expect((await send(tax, { ...rate, currency: 'THB' })).error).toContain('tax authority');   // another jurisdiction
    expect((await send(tax, { ...rate, bp: 20_000 })).error).toContain('bp');
    expect((await send(tax, { ...rate, treasury: treasury.address })).error).toContain('treasury.key');
    expect((await send(tax, rate)).error ?? null).toBe(null);
    expect(await fetch(new URL('/tax', w.chain.url)).then(r => r.json())).toMatchObject([{ currency: CUR, bp: 2000 }]);

    await w.mint(buyer.address, 20_000); await buyer.wallet.waitBalance(CUR, 20_000);
    const deal = async (taxed: boolean) => {
      const id = hashId({ deal: crypto.randomUUID() });
      buyer.bind(id, id); seller.bind(id, id);
      const plan: PlanPublic = { payer: 'b', payouts: [{ to: 's', release: { fact: 'ok', by: 'b' }, ...(taxed ? { tax: true } : {}) }], refund_all: { fact: 'no', by: 's' } };
      expect((await buyer.lock(id, { plan, keys: { b: buyer.dealKey(id).did, s: seller.dealKey(id).did }, currency: CUR, lines: [{ cap: 10_000, to: seller.address }] })).ok).toBe(true);
      await seen(buyer, id, d => !!d.lines[0]?.opening);
      expect((await buyer.fact(id, 'b', 'ok')).ok).toBe(true);
      await seen(seller, id, d => d.closed);
    };
    await deal(true);
    await seller.wallet.waitUntil(() => seller.wallet.balance(CUR) === 8_000);
    await treasury.wallet.waitUntil(() => treasury.wallet.balance(CUR) === 2_000);
    // nothing written by the seller's side was needed, and a treasury that was away finds the tax afterwards
    treasury.close();
    const again = await Party.open({ dir: w.dir + 'treasury', keys: treasury.keys, url: w.chain.url, chain: w.chain.chain }); parties.push(again);
    await again.wallet.waitUntil(() => again.wallet.balance(CUR) === 2_000);
    await deal(false);
    await seller.wallet.waitUntil(() => seller.wallet.balance(CUR) === 18_000);
    expect(again.wallet.balance(CUR)).toBe(2_000);
  });
});
