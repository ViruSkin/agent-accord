import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, createOffer, acceptOffer, offerId, signFact, HttpChannel, openEscrow, submitFact, depositToEscrow, planErrors,
  type EscrowPlan, type Agreement, type KeyPair } from 'accord-core';
import { Ledger, startServer } from '../src/index.ts';

const dir = new URL('../.test-data/insurance/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const ledger = await Ledger.init(dir);
const srv = startServer(ledger, 0, '127.0.0.1');
afterAll(() => { srv.stop(true); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);

// A made-up order: a client pays a craftsman; the craftsman insures the work with a guarantor; a judge decides the dispute.
const client = generateKeyPair(), maker = generateKeyPair(), guarantor = generateKeyPair(), judge = generateKeyPair();
const roles = { client: client.did, maker: maker.did, guarantor: guarantor.did, judge: judge.did };
const ruling = { fact: 'ruling', by: 'judge' };
const plan: EscrowPlan = { mode: 'escrow', ledger: ledger.did, payer: 'client', currency: 'XTS',
  payouts: [
    { to: 'maker', cap: 10000, amount_from: { fact: 'ruling', by: 'judge', field: 'maker' }, release: { any: [{ fact: 'done', by: 'client' }, ruling] } },
    // the premium to the guarantor — from the craftsman's deposit
    { to: 'guarantor', cap: 300, release: { any: [{ fact: 'done', by: 'client' }, ruling] }, from_deposit: 'maker' },
    // the indemnity to the craftsman — from the guarantor's deposit, only by a ruling
    { to: 'maker', cap: 8000, amount_from: { fact: 'ruling', by: 'judge', field: 'indemnity' }, release: ruling, cancel: { fact: 'done', by: 'client' }, from_deposit: 'guarantor' },
  ],
  refund_all: { all: [{ deadline: { ms: 3600_000 } }, { not: { deposited: { by: 'guarantor', min: 8000 } } }] } };

function deal(): Agreement {
  const offer = createOffer(client, { profile: 'demo/v0', roles, terms: { payment: plan as never }, ttlMs: 60_000 });
  return { offer, acceptances: [maker, guarantor, judge].map(k => acceptOffer(k, offer)) };
}
const fact = (k: KeyPair, a: Agreement, role: string, event: string, data: object | null = null) =>
  submitFact(ch, k, ledger.did, signFact(k, { agreement: offerId(a.offer), role, event, data: data as never }));
const bal = (k: KeyPair) => ledger.balance(k.did, 'XTS');
for (const k of [client, maker, guarantor]) ledger.mint(k.did, 100_000, 'XTS');

test('a plan with payouts from roles\' deposits passes the check; the payer locks only their own part', async () => {
  const a = deal();
  expect(planErrors(plan, a.offer)).toEqual([]);
  const e = await openEscrow(ch, client, ledger.did, a);
  expect(e.locked).toBe(10000);
});

test('no dispute: the premium to the guarantor from the craftsman\'s deposit, the guarantor\'s deposit is returned in full', async () => {
  const c0 = bal(client), m0 = bal(maker), g0 = bal(guarantor);
  const a = deal();
  await openEscrow(ch, client, ledger.did, a);
  await depositToEscrow(ch, maker, ledger.did, offerId(a.offer), 300, 'maker');
  await depositToEscrow(ch, guarantor, ledger.did, offerId(a.offer), 8000, 'guarantor');
  const v = await fact(client, a, 'client', 'done');
  expect(v.state).toBe('settled');
  expect(bal(client) - c0).toBe(-10000);
  expect(bal(maker) - m0).toBe(10000 - 300);
  expect(bal(guarantor) - g0).toBe(300);
});

test('an insured event: the indemnity from the guarantor\'s deposit, a full refund to the client', async () => {
  const c0 = bal(client), m0 = bal(maker), g0 = bal(guarantor);
  const a = deal();
  await openEscrow(ch, client, ledger.did, a);
  await depositToEscrow(ch, maker, ledger.did, offerId(a.offer), 300, 'maker');
  await depositToEscrow(ch, guarantor, ledger.did, offerId(a.offer), 8000, 'guarantor');
  // the judge: 0 to the craftsman from the payment, an indemnity of 9000 (more than the cover — it will be 8000)
  const v = await fact(judge, a, 'judge', 'ruling', { maker: 0, indemnity: 9000 });
  expect(v.state).toBe('settled');
  expect(bal(client) - c0).toBe(0);                  // the client lost nothing
  expect(bal(maker) - m0).toBe(8000 - 300);          // the indemnity minus the premium
  expect(bal(guarantor) - g0).toBe(300 - 8000);      // the premium minus the indemnity
  expect(v.closure?.shares).toEqual({ maker: 0 });   // insurance payouts are not part of the certificate
});

test('the guarantor did not make a deposit by the deadline — a full refund, the craftsman\'s deposit goes back', async () => {
  // a separate ledger with its own clock
  let t = Date.parse('2026-11-23T12:00:00Z');
  const d2 = dir + 'l2/';
  const l2 = await Ledger.init(d2, () => t);
  const s2 = startServer(l2, 0, '127.0.0.1');
  const ch2 = new HttpChannel(`http://127.0.0.1:${s2.port}`);
  try {
    l2.mint(client.did, 20000, 'XTS'); l2.mint(maker.did, 1000, 'XTS');
    const p2 = { ...plan, ledger: l2.did };
    const offer = createOffer(client, { profile: 'demo/v0', roles, terms: { payment: p2 as never }, ttlMs: 60_000, now: new Date(t) });
    const a = { offer, acceptances: [maker, guarantor, judge].map(k => acceptOffer(k, offer, new Date(t))) };
    await openEscrow(ch2, client, l2.did, a);
    await depositToEscrow(ch2, maker, l2.did, offerId(offer), 300, 'maker');
    t += 3600_000 + 1;
    const v = l2.evaluate(l2.escrow(offerId(offer))!);
    expect(v.state).toBe('refunded');
    expect(l2.balance(client.did, 'XTS')).toBe(20000);
    expect(l2.balance(maker.did, 'XTS')).toBe(1000);
  } finally { s2.stop(true); }
});
