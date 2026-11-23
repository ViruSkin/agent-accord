import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, HttpChannel, request, createEnvelope, MT_AGREEMENT_PROPOSE, MT_QUOTE_REQUEST, MT_QUOTE, type EscrowPlan, type Quote } from 'aox-core';
import { Arbiter, startServer } from '../src/index.ts';

const dir = new URL('../.test-data/arb/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const arb = await Arbiter.init(dir, { tariff: { bp: 500, min: 100, max: 10000, currency: 'XTS' } });
const srv = startServer(arb, 0);
afterAll(() => { srv.stop(true); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);

// выдуманная сфера: ремонт часов
const client = generateKeyPair(), master = generateKeyPair();
const plan = (withRuling: boolean, fee = 500): EscrowPlan => ({ mode: 'escrow', ledger: generateKeyPair().did, payer: 'client', currency: 'XTS',
  payouts: [{ to: 'master', cap: 100, release: withRuling ? { any: [{ fact: 'ok', by: 'client' }, { fact: 'ruling', by: 'arbiter' }] } : { fact: 'ok', by: 'client' } },
    { to: 'arbiter', cap: fee, release: { fact: 'ruling', by: 'arbiter' }, cancel: { fact: 'ok', by: 'client' }, from_deposits: true }],
  refund_all: { deadline: { ms: 1000 } } });
let quote: Quote;
const propose = (withRuling: boolean, fee = 500) => request(ch, client, createEnvelope(client, { to: arb.did, type: MT_AGREEMENT_PROPOSE,
  body: { offer: createOffer(client, { profile: 'watch-demo/v0', roles: { client: client.did, master: master.did, arbiter: arb.did }, terms: { payment: plan(withRuling, fee) as never }, quotes: [quote], ttlMs: 60_000 }) } as never }));

describe('арбитр', () => {
  test('котировка арбитра — его плата за дело', async () => {
    quote = ((await request(ch, client, createEnvelope(client, { to: arb.did, type: MT_QUOTE_REQUEST, body: { total: { amount: 10000, currency: 'XTS' } } }), MT_QUOTE)).body as unknown as { quote: Quote }).quote;
    expect((quote.terms as { fee: unknown }).fee).toEqual({ amount: 500, currency: 'XTS' });   // 5% от 10000
    await expect(request(ch, client, createEnvelope(client, { to: arb.did, type: MT_QUOTE_REQUEST, body: {} }), MT_QUOTE)).rejects.toThrow(/сумма сделки/);
  });

  test('соглашается быть арбитром, только если его решение освобождает выплаты и плата — по котировке', async () => {
    await expect(propose(false)).rejects.toThrow(/решение арбитра/);
    await expect(propose(true, 1)).rejects.toThrow(/плат/);
    const r = await propose(true);
    expect(r.type).toBe('agreement.accept');
  });
});
