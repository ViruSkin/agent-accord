// Tax in a deal (spec 12 §Tax in a deal, ADR 0099): the tax authority of a jurisdiction sets a rate per currency and a treasury; a payout
// that the plan declared taxable reaches the recipient minus the tax, the tax goes to the treasury. The amount and currency are hidden: the share
// is checked by a proof against the network's rate table.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createEnvelope, generateKeyPair, hashId, HttpChannel, proximityPair, request, seal, serveParticipant, signWarrant, unseal, type HashId, type Json, type KeyPair } from '../../accord-core/src/index.ts';
import { MT_TAX_BACK, Party, ChainClient, taxTerms, taxTermsCm, type TaxTerms, type PlanPublic } from '../../accord-chain/src/index.ts';
import { disclose, Treasury } from '../../accord-auditor/src/index.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { askReturn, handBack, startReturn } from '../../accord-agent/examples/commerce/returns.ts';
import { acceptReturnAtCounter } from '../../accord-node/examples/shop/shop-service.ts';
import { startWorld, CUR, REPO, type World } from '../src/world.ts';

const json = (p: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), p), 'utf8'));
const order = json('examples/commerce/order.json'), policy = { confirm_ms: 2000, handover_ms: 60_000 };
let w: World, collector: Party, bought: HashId, srv: ReturnType<typeof serveParticipant> | undefined;
const parties: Party[] = [];
beforeAll(async () => { w = await startWorld({ dir: new URL('../.test-data/tax/', import.meta.url).pathname, policy, tax: l => l.product_code.startsWith('paint') ? 'reduced' : 'standard' }); }, 180_000);
afterAll(() => { srv?.stop(true); parties.forEach(p => p.close()); w?.stop(); });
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
    const id = bought = r.agreementId as HashId;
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

  test('the purchase is returned: the treasury gives the tax back to the shop, once and only for a real return (ADR 0136)', async () => {
    const shop = w.shop.node.party!, office = w.auditors[1]!, at = { did: w.shop.node.did, url: w.shop.url };
    const treasury = await Treasury.open(w.dir + 'treasury', collector.keys, collector);
    const asked: string[] = [], h = treasury.handlers();
    const handlers = { ...h, [MT_TAX_BACK]: async (env: Parameters<NonNullable<typeof h[string]>>[0], ...rest: unknown[]) => { asked.push(JSON.stringify([env.from, await unseal((env.body as { sealed: never }).sealed, collector.keys)])); return (h[MT_TAX_BACK] as (...a: unknown[]) => never)(env, ...rest); } };
    const serve = (port: number) => serveParticipant({ keys: collector.keys, handlers, port, hostname: '127.0.0.1' });
    srv = serve(0);
    const port = srv.port!, url = `http://127.0.0.1:${port}`;
    const c = await ChainClient.connect(w.chain.url, office.a.keys, w.chain.chain);
    const rates = [{ kind: 'standard', bp: 2500 }, { kind: 'reduced', bp: 1200 }];     // the rates have changed since: what was withheld comes back
    try { expect((await c.send('tax.rate', { currency: CUR, rates, treasury: await treasury.address([CUR], url) } as never)).error ?? null).toBe(null); } finally { c.close(); }
    const paid = shop.taxPaid(bought, 0)!, tax = Math.floor(paid.amount / 10), had = collector.wallet.balance(CUR), before = shop.wallet.balance(CUR);
    expect(tax).toBeGreaterThan(0);
    srv.stop(true);                                                                   // the treasury is away: the shop asks again by itself

    const o = await askReturn(w.agent, at, bought);
    expect(o.refund.tax!.parts).toEqual([{ kind: 'reduced', share: paid.amount }]);
    await expect(startReturn(w.agent, at, bought, { ...o, refund: { amount: o.refund.amount, currency: CUR, items: o.refund.items } }, w.chain)).rejects.toThrow('not signed by the buyer');
    const news = new Promise<Record<string, unknown>>(r => { const off = w.shop.node.taxBack.on(n => { off(); r(n as never); }); });
    const rid = await startReturn(w.agent, at, bought, o, w.chain);
    await seen(w.agent.party!, rid, d => !!d.lines[0]?.opening);
    const [phone, counter] = proximityPair();
    await Promise.all([handBack(w.agent, rid, phone), acceptReturnAtCounter(w.shop.node, rid, counter)]);
    await seen(shop, rid, d => d.closed);
    srv = serve(port);
    expect(await news).toEqual({ back: rid, purchase: bought, refunded: tax });
    expect(asked).toHaveLength(1);
    for (const did of [w.agent.did, w.shop.node.did]) expect(asked[0]).not.toContain(did);          // the treasury does not learn who bought and who sold
    await shop.wallet.waitUntil(() => shop.wallet.balance(CUR) === before - paid.amount + tax);
    await collector.wallet.waitUntil(() => collector.wallet.balance(CUR) === had - tax);

    // asked again — the same note; somebody else, or other parts — nothing
    const back = shop.openingOf(rid, w.agent.party!.deal(rid)!.lines[0]!.cm)!, sig = w.shop.node.deals().deal(rid)!.agreement.offer.terms as unknown as { tax_sig: string };
    const ask = async (keys: KeyPair, change: Record<string, unknown> = {}) => (await request(new HttpChannel(url), keys, createEnvelope(keys, { to: collector.did, type: MT_TAX_BACK,
      body: { sealed: await seal({ purchase: paid, back, parts: o.refund.tax!.parts, sig: sig.tax_sig, pay_to: shop.address, ...change } as unknown as Json, [collector.did]) } as unknown as Json }), MT_TAX_BACK)).body as { refunded: number; cm: string };
    const key = shop.keyFor(bought);
    expect((await ask(key)).cm).toBe((await ask(key)).cm);
    await expect(ask(generateKeyPair())).rejects.toThrow('not from the recipient');
    await expect(ask(key, { parts: [{ kind: 'standard', share: paid.amount }] })).rejects.toThrow('not signed');
    await expect(ask(key, { purchase: { ...paid, amount: paid.amount * 2 } })).rejects.toThrow('does not give the tax');
    expect(collector.wallet.balance(CUR)).toBe(had - tax);
  });

  test('a representative has bought, the principal returns it: she signs with the key of the role, the shop gets the tax back (ADR 0148)', async () => {
    const shop = w.shop.node.party!, at = { did: w.shop.node.did, url: w.shop.url }, gran = await Agent.init(join(w.dir, 'gran'));
    await gran.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Malee', birth_date: '1950-03-08' });
    const passport = gran.awaitCredential(); await w.approveLast(); await passport;
    await gran.connectChain(w.chain); parties.push(gran.party!);
    await w.mint(gran.payTo(), 1_000_000); await gran.party!.wallet.waitBalance(CUR, 1_000_000);
    const home = serveParticipant({ keys: gran.keys, handlers: gran.onBehalf.handlers(), log: gran.log, port: 0, hostname: '127.0.0.1' });
    gran.onBehalf.online(`http://127.0.0.1:${home.port}`);
    const kit = gran.grantPowerKit(w.agent.did, { profiles: ['commerce'], roles: ['buyer'] }, { ttlMs: 86_400_000 });
    await w.agent.acceptPower(kit);
    const allowance = await gran.openAllowance(w.agent.allowanceKey('gran') as never, { amount: 900_000, currency: CUR, power: kit.power });
    w.agent.acceptAllowance(allowance, 'gran', gran.did);
    await seen(w.agent.party!, allowance, () => w.agent.allowanceLeft(allowance) === 900_000);
    const told = new Promise<void>(r => { const off = gran.onBehalf.on(() => { queueMicrotask(() => off()); r(); }); });
    const r = await buy(w.agent, { query: json('examples/queries/paint-large.json'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, onBehalf: { principal: gran.did, allowance } });
    if (!r.ok) throw new Error(JSON.stringify(r.refusals));
    const id = r.agreementId as HashId; await told;
    await w.shop.node.fact(id, 'handed_over');
    expect((await gran.deals.fact(id, 'received')).ok).toBe(true);
    await seen(shop, id, d => d.closed);
    const paid = shop.taxPaid(id, 0)!, o = await askReturn(gran, at, id), news = new Promise<Record<string, unknown>>(r => { const off = w.shop.node.taxBack.on(n => { off(); r(n as never); }); });
    const had = gran.party!.wallet.balance(CUR), rid = await startReturn(gran, at, id, o, w.chain);
    await seen(gran.party!, rid, d => !!d.lines[0]?.opening);
    const [phone, counter] = proximityPair();
    await Promise.all([handBack(gran, rid, phone), acceptReturnAtCounter(w.shop.node, rid, counter)]);
    expect(await news).toEqual({ back: rid, purchase: id, refunded: Math.floor(paid.amount * 12 / 100) });
    await gran.party!.wallet.waitUntil(() => gran.party!.wallet.balance(CUR) === had + o.refund.amount);
    home.stop(true); gran.close();
  });
});
