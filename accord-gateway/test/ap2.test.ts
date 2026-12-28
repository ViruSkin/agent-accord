import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import type { Json } from 'accord-core';
import { Gateway, generateEcKey, closeMandate, signJws, verifyJws, issueSd, chainString, parseChain, sha256b64u, VCT, nextAllowedDate, checkPayment, type EcKeyPair, type PaymentRequest } from '../src/index.ts';

const dir = new URL('../.test-data/ap2/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const gw = await Gateway.init(dir);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const shop = { id: 'did:accord:shop', name: 'Corner shop' };
const pay = (amount: number, payee = shop): PaymentRequest => ({ payee, amount: { amount, currency: 'THB' }, items: [{ id: 'tea', title: 'Tea', quantity: 2 }] });

/** Wait for an event that matches the condition (events arrive by themselves, without polling). */
async function waitFor(kind: string, pred: (d: Record<string, unknown>) => boolean, after = 0) {
  for (;;) { const e = await gw.nextEvent(after); after = e.seq; if (e.kind === kind && pred(e.data as Record<string, unknown>)) return e.data as Record<string, unknown>; }
}

/** The person grants open mandates: the AI asks, the person confirms on their page. */
async function openMandates(agent: EcKeyPair, payment: Record<string, unknown>[], checkout: Record<string, unknown>[] = [{ type: 'checkout.allowed_merchants', allowed: [shop] }]) {
  const r = gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: checkout, payment_constraints: payment }) as { confirmation: string };
  const from = gw.lastSeq();
  await gw.decide(r.confirmation, true);
  const done = await waitFor('action.done', d => d.id === r.confirmation, from);
  return done.result as { checkout_mandate: string; payment_mandate: string };
}

/** A payment awaiting confirmation, and the closed mandates prepared by the AI. */
async function attempt(agent: EcKeyPair, m: { checkout_mandate: string; payment_mandate: string }, amount: number, opts: { fail?: boolean; nonce?: string; aud?: string; payee?: typeof shop } = {}) {
  let ran = 0;
  const c = gw.requestConfirmation('Pay for tea', {}, async () => { ran++; if (opts.fail) throw new Error('the network did not accept it'); return { agreement: 'a1' }; }, undefined, pay(amount, opts.payee));
  const p = await gw.ap2.checkout(c.id);
  const aud = opts.aud ?? gw.did, nonce = opts.nonce ?? p.nonce;
  const ck = await closeMandate(m.checkout_mandate, agent, { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash }, aud, nonce);
  const pm = await closeMandate(m.payment_mandate, agent, { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: { id: 'accord', type: 'accord.money', description: 'issuers\' money on the Accord network (escrow)' } }, aud, nonce);
  const from = gw.lastSeq();
  const out = await gw.ap2.pay(c.id, ck, pm) as { status: string; error?: string; error_description?: string; checkout_receipt: string };
  return { c, out, ran: () => ran, from, ck, pm };
}
const receipt = async (id: string, from: number) => (await waitFor('ap2.payment_receipt', d => d.confirmation === id, from)).status;

test('ES256: a signature verifies, a tampered one does not', async () => {
  const k = await generateEcKey('t');
  const jws = await signJws({ typ: 'JWT' }, { a: 1 }, k);
  expect((await verifyJws(jws, k.publicJwk)).payload.a).toBe(1);
  const [h, , s] = jws.split('.');
  await expect(verifyJws(`${h}.${Buffer.from('{"a":2}').toString('base64url')}.${s}`, k.publicJwk)).rejects.toThrow();
  expect(await signJws({}, { a: 1 }, k)).not.toBe(await signJws({}, { a: 1 }, k));   // ECDSA is randomised (AP2: a non-deterministic signature)
});

test('without the person: a payment within the mandate goes through once, the receipts are signed by the gateway', async () => {
  const agent = await generateEcKey();
  const m = await openMandates(agent, [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }]);
  const a = await attempt(agent, m, 30_000);
  expect(a.out.status).toBe('accepted');
  expect(await receipt(a.c.id, a.from)).toBe('Success');
  expect(a.ran()).toBe(1);
  expect(gw.confirmation(a.c.id)?.status).toBe('confirmed');
  expect((await verifyJws(a.out.checkout_receipt, await gw.ap2.publicJwk())).payload.status).toBe('Success');
  // the same open mandate cannot be used a second time (without agent_recurrence a mandate is single-use)
  const b = await attempt(agent, m, 10_000);
  expect(b.out.status).toBe('rejected');
  expect(b.out.error_description).toContain('already been used');
  expect(b.ran()).toBe(0);
  expect(gw.confirmation(b.c.id)?.status).toBe('pending');   // the person can confirm it themselves
});

test('violated constraints: an amount above the cap, another merchant, someone else\'s nonce and aud — refused with a receipt', async () => {
  const agent = await generateEcKey();
  const m = await openMandates(agent, [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }]);
  const over = await attempt(agent, m, 60_000);
  expect(over.out.error).toBe('unresolved_constraint');
  expect((await verifyJws(over.out.checkout_receipt, await gw.ap2.publicJwk())).payload.status).toBe('Error');
  expect((await attempt(agent, m, 1000, { payee: { id: 'did:accord:other', name: 'Another' } })).out.error).toBe('unresolved_constraint');
  expect((await attempt(agent, m, 1000, { nonce: 'x' })).out.error_description).toContain('nonce');
  expect((await attempt(agent, m, 1000, { aud: 'did:accord:else' })).out.error_description).toContain('aud');
  expect((await attempt(agent, m, 40_000)).out.status).toBe('accepted');   // refusals do not use up the mandate
});

test('a foreign key: a mandate the gateway did not issue, and closing with the wrong key, are not accepted', async () => {
  const agent = await generateEcKey(), thief = await generateEcKey();
  const m = await openMandates(agent, [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }]);
  expect((await attempt(thief, m, 1000)).out.error).toBe('invalid_credential');
  // a root of the same form, but not signed by the gateway
  const forged = await issueSd({ typ: 'dc+sd-jwt', claims: { iss: gw.did, iat: 1 }, mandate: { vct: VCT.paymentOpen, constraints: [], cnf: { jwk: agent.publicJwk } }, key: thief });
  const r = await attempt(agent, { ...m, payment_mandate: chainString([forged]) }, 1000);
  expect(r.out.error_description).toContain('did not issue');
});

test('revocation by the person takes effect immediately', async () => {
  const agent = await generateEcKey();
  const m = await openMandates(agent, [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }]);
  gw.ap2.revoke(sha256b64u(parseChain(m.payment_mandate)[0]!.jwt));
  expect((await attempt(agent, m, 1000)).out.error_description).toContain('revoked');
});

test('recurring payments: within the budget and the number of times', async () => {
  const agent = await generateEcKey();
  const m = await openMandates(agent, [{ type: 'payment.amount_range', currency: 'THB', max: 30_000 }, { type: 'payment.budget', currency: 'THB', max: 500 },
    { type: 'payment.agent_recurrence', frequency: 'ON_DEMAND', max_occurrences: 3 }]);
  for (const n of [20_000, 20_000]) { const a = await attempt(agent, m, n); expect(a.out.status).toBe('accepted'); await receipt(a.c.id, a.from); }
  const third = await attempt(agent, m, 20_000);   // 600 > 500
  expect(third.out.error_description).toContain('budget');
  const small = await attempt(agent, m, 5_000);
  expect(small.out.status).toBe('accepted');
});

test('recurrence frequency: once a month — a second payment in the same month is refused', async () => {
  const agent = await generateEcKey();
  const m = await openMandates(agent, [{ type: 'payment.amount_range', currency: 'THB', max: 30_000 }, { type: 'payment.budget', currency: 'THB', max: 3000 },
    { type: 'payment.agent_recurrence', frequency: 'MONTHLY', max_occurrences: 12 }]);
  const a = await attempt(agent, m, 20_000); expect(a.out.status).toBe('accepted'); await receipt(a.c.id, a.from);
  const again = await attempt(agent, m, 20_000);
  expect(again.out.error_description).toContain('frequency MONTHLY');
});

test('recurrence frequency: calendar dates', () => {
  expect(nextAllowedDate('2026-01-31T23:00:00Z', 'MONTHLY')).toBe('2026-02-28');
  expect(nextAllowedDate('2026-03-15T08:00:00Z', 'MONTHLY')).toBe('2026-04-15');
  expect(nextAllowedDate('2026-12-30T08:00:00Z', 'WEEKLY')).toBe('2027-01-06');
  expect(nextAllowedDate('2026-11-30T08:00:00Z', 'QUARTERLY')).toBe('2027-02-28');
  expect(nextAllowedDate('2026-05-01T00:00:00Z', 'ON_DEMAND')).toBe(null);
  const open = { vct: 'x', cnf: { jwk: {} }, constraints: [{ type: 'payment.agent_recurrence', frequency: 'MONTHLY' }] } as never;
  const closed = { payment_amount: { amount: 1, currency: 'THB' }, payee: { id: 'p', name: 'p' }, payment_instrument: { id: 'i', type: 't' } } as never;
  const usage = { total_amount: 1, total_uses: 1, last_at: '2026-03-15T20:00:00Z' };
  expect(checkPayment(open, closed, usage, null, new Date('2026-04-14T23:59:00Z'))[0]).toContain('not before 2026-04-15');
  expect(checkPayment(open, closed, usage, null, new Date('2026-04-15T00:01:00Z'))).toEqual([]);
});

test('the payment failed — the mandate can be used again, the receipt carries an error', async () => {
  const agent = await generateEcKey();
  const m = await openMandates(agent, [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }]);
  const a = await attempt(agent, m, 1000, { fail: true });
  expect(a.out.status).toBe('accepted');
  expect(await receipt(a.c.id, a.from)).toBe('Error');
  expect((await attempt(agent, m, 1000)).out.status).toBe('accepted');
});

test('with the person: they confirmed it themselves — closed mandates in their name and receipts', async () => {
  const c = gw.requestConfirmation('Pay', {}, async () => ({ ok: true }) as Json, undefined, pay(1000));
  const p = await gw.ap2.checkout(c.id);
  const from = gw.lastSeq();
  await gw.decide(c.id, true);
  const ev = await waitFor('ap2.mandates', d => d.confirmation === c.id, from);
  const pm = parseChain(String(ev.payment_mandate));
  const v = await verifyJws(pm[0]!.jwt, await gw.ap2.publicJwk());
  expect(v.header.typ).toBe('dc+sd-jwt');
  expect(await receipt(c.id, from)).toBe('Success');
  expect(p.checkout_hash).toBe(sha256b64u(p.checkout_jwt));
});

test('an open mandate without a payment cap or with an unknown constraint is not issued', async () => {
  const agent = await generateEcKey();
  expect(() => gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [], payment_constraints: [{ type: 'payment.budget', currency: 'THB', max: 10 }] })).toThrow('payment.amount_range');
  expect(() => gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [{ type: 'checkout.mystery' }], payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 1 }] })).toThrow('does not check');
  expect(() => gw.ap2.requestOpen({ agent_key: { ...agent.publicJwk, d: 'x' }, checkout_constraints: [], payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 1 }] })).toThrow('private part');
});
