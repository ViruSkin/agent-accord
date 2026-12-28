import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, HttpChannel, request, createEnvelope, unseal, arbiterQuoteRequest, MT_AGREEMENT_PROPOSE, MT_QUOTE_REQUEST, MT_QUOTE, type Quote, type Did } from 'accord-core';
import { ChainNode, bindGenesis, DEFAULT_PARAMS, shutdownZk, type PlanPublic } from '../../accord-chain/src/index.ts';
import { Arbiter, startServer } from '../src/index.ts';

const dir = new URL('../.test-data/arb/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const chainKeys = { v: generateKeyPair(), acc: generateKeyPair(), id: generateKeyPair() };
const t0 = Date.now();
const chainNode = new ChainNode({ dir: dir + 'chain', genesis: bindGenesis({ v: 0, chain: 't', ledger: chainKeys.id.did, time: t0, accreditors: [chainKeys.acc.did],
  accreditations: [{ subject: chainKeys.v.did, roles: ['validator'], until: t0 + 86_400_000 }], params: DEFAULT_PARAMS }), keys: chainKeys.v, port: 0 });
const arb = await Arbiter.init(dir + 'arbiter', { tariff: { currency: 'XTS', brackets: [{ upto: 5000, fee: 100 }, { upto: 50_000, fee: 500 }, { upto: null, fee: 10_000 }] } });
await arb.node.connectChain({ url: chainNode.url, chain: chainNode.state.chain });
const srv = startServer(arb, 0);
afterAll(async () => { srv.stop(true); arb.node.stopWatching(); chainNode.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);

// an invented sphere: watch repair
const client = generateKeyPair(), master = generateKeyPair();
const plan = (withRuling: boolean): PlanPublic => ({ payer: 'client',
  payouts: [{ to: 'master', release: withRuling ? { any: [{ fact: 'ok', by: 'client' }, { fact: 'ruling', by: 'arbiter' }] } : { fact: 'ok', by: 'client' } },
    { to: 'arbiter', release: { fact: 'ruling', by: 'arbiter' }, cancel: { fact: 'ok', by: 'client' }, from_deposits: true }],
  refund_all: { deadline: { ms: 1000 } } });
let quote: Quote;
const propose = (o: { withRuling?: boolean; currency?: string; key?: Did } = {}) => {
  const qt = quote.terms as { deal_key: Did; pay_to: unknown };
  const payment = { mode: 'chain-escrow', chain: chainKeys.id.did, currency: o.currency ?? 'XTS', plan: plan(o.withRuling ?? true),
    keys: { client: generateKeyPair().did, master: generateKeyPair().did, arbiter: o.key ?? qt.deal_key }, pay_to: { arbiter: qt.pay_to } };
  return request(ch, client, createEnvelope(client, { to: arb.did, type: MT_AGREEMENT_PROPOSE,
    body: { offer: createOffer(client, { profile: 'watch-demo/v0', roles: { client: client.did, master: master.did, arbiter: arb.did }, terms: { payment } as never, quotes: [quote], ttlMs: 60_000 }) } as never }));
};

describe('arbiter', () => {
  test('the arbiter\'s quote is its fee for the case (open), the deal amount only goes to the one who asked', async () => {
    // the arbiter does not take an open amount: the quote repeats the request, and all parties will see it
    await expect(request(ch, client, createEnvelope(client, { to: arb.did, type: MT_QUOTE_REQUEST, body: { total: { amount: 10000, currency: 'XTS' } } }), MT_QUOTE)).rejects.toThrow(/seal/);
    quote = ((await request(ch, client, createEnvelope(client, { to: arb.did, type: MT_QUOTE_REQUEST, body: await arbiterQuoteRequest('watch-demo/v0', { amount: 10000, currency: 'XTS' }, arb.did, client.did) }), MT_QUOTE)).body as unknown as { quote: Quote }).quote;
    expect(JSON.stringify(quote.request)).not.toContain('10000');
    const t = quote.terms as { fee: unknown; total: never; deal_key: string; pay_to: unknown };
    expect(t.fee).toEqual({ amount: 500, currency: 'XTS' });   // the "up to 50,000" bracket: one fee for the whole bracket
    expect(await unseal(t.total, client)).toEqual({ amount: 10000, currency: 'XTS' });
    await expect(unseal(t.total, master)).rejects.toThrow();
    expect(t.deal_key).toMatch(/^did:accord:z/);
    await expect(request(ch, client, createEnvelope(client, { to: arb.did, type: MT_QUOTE_REQUEST, body: {} }), MT_QUOTE)).rejects.toThrow(/deal amount/);
  });

  test('agrees to be the arbiter only if its ruling releases the payouts and the currency and key follow the quote', async () => {
    await expect(propose({ withRuling: false })).rejects.toThrow(/arbiter's ruling/);
    await expect(propose({ currency: 'YYY' })).rejects.toThrow(/our fee/);
    await expect(propose({ key: generateKeyPair().did })).rejects.toThrow(/key/);
    const r = await propose();
    expect(r.type).toBe('agreement.accept');
  });
});
