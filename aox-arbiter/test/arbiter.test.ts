import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, HttpChannel, request, createEnvelope, MT_AGREEMENT_PROPOSE, type EscrowPlan } from 'aox-core';
import { Arbiter, startServer } from '../src/index.ts';

const dir = new URL('../.test-data/arb/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const arb = await Arbiter.init(dir);
const srv = startServer(arb, 0);
afterAll(() => { srv.stop(true); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);

// выдуманная сфера: ремонт часов
const client = generateKeyPair(), master = generateKeyPair();
const plan = (withRuling: boolean): EscrowPlan => ({ mode: 'escrow', ledger: generateKeyPair().did, payer: 'client', currency: 'XTS',
  payouts: [{ to: 'master', cap: 100, release: withRuling ? { any: [{ fact: 'ok', by: 'client' }, { fact: 'ruling', by: 'arbiter' }] } : { fact: 'ok', by: 'client' } }],
  refund_all: { deadline: { ms: 1000 } } });
const propose = (withRuling: boolean) => request(ch, client, createEnvelope(client, { to: arb.did, type: MT_AGREEMENT_PROPOSE,
  body: { offer: createOffer(client, { profile: 'watch-demo/v0', roles: { client: client.did, master: master.did, arbiter: arb.did }, terms: { payment: plan(withRuling) as never }, ttlMs: 60_000 }) } as never }));

describe('арбитр', () => {
  test('соглашается быть арбитром, только если его решение освобождает выплаты', async () => {
    await expect(propose(false)).rejects.toThrow(/решение арбитра/);
    const r = await propose(true);
    expect(r.type).toBe('agreement.accept');
  });
});
