// Storage contract (spec 13): a payment plan in the condition language of section 05.
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, createOffer, offerId, signFact, planErrors, evalCond, payoutAmount, storagePlan, blobId, signStorageReceipt, storageReceiptErrors, type ReceivedFact } from '../src/index.ts';

const owner = generateKeyPair(), storage = generateKeyPair(), arbiter = generateKeyPair();
const DAY = 86_400_000;
const plan = storagePlan({ ledger: generateKeyPair().did, currency: 'RUB', price: 30_000, stake: 100_000, period_ms: 30 * DAY, start_ms: DAY });
const offer = createOffer(owner, { profile: 'storage/v0', roles: { owner: owner.did, storage: storage.did, arbiter: arbiter.did }, terms: { payment: plan } as never, ttlMs: DAY });
const id = offerId(offer);
const f = (k: typeof owner, role: string, event: string, at: number, data: object | null = null): ReceivedFact => ({ fact: signFact(k, { agreement: id, role, event, data: data as never }), received_at: at });

describe('storage contract', () => {
  test('the plan has no errors', () => expect(planErrors(plan, offer)).toEqual([]));
  test('the term passed without a dispute — the fee goes to the storage, its deposit is untouched', () => {
    const facts = [f(storage, 'storage', 'started', 1000)];
    expect(evalCond(plan.payouts[0]!.release, facts, 0, 1000 + 30 * DAY)).toBe(true);
    expect(evalCond(plan.payouts[0]!.release, facts, 0, 1000 + 29 * DAY)).toBe(false);
    expect(evalCond(plan.payouts[1]!.cancel!, facts, 0, 1000 + 30 * DAY)).toBe(true);
  });
  test('dispute: the storage did not serve — by the ruling of the arbiter, to the owner from the deposit, to the storage — as much as ruled', () => {
    const facts = [f(storage, 'storage', 'started', 1000), f(owner, 'owner', 'disputed', 5 * DAY), f(arbiter, 'arbiter', 'ruling', 6 * DAY, { storage: 5000, owner: 100_000 })];
    expect(evalCond(plan.payouts[0]!.release, facts.slice(0, 2), 0, 40 * DAY)).toBe(false);   // the dispute holds the fee
    expect(evalCond(plan.payouts[0]!.release, facts, 0, 6 * DAY)).toBe(true);
    expect(payoutAmount(plan.payouts[0]!, facts)).toBe(5000);
    expect(payoutAmount(plan.payouts[1]!, facts)).toBe(100_000);
  });
  test('the storage did not start by the deadline — everything goes back', () => {
    expect(evalCond(plan.refund_all!, [], 0, 2 * DAY)).toBe(true);
    expect(evalCond(plan.refund_all!, [f(storage, 'storage', 'started', 1000)], 0, 2 * DAY)).toBe(false);
  });
  test('storage receipt', () => {
    const b = blobId(new TextEncoder().encode('x'));
    const r = signStorageReceipt(storage, { owner: owner.did, blob: b, size: 1, until: '2027-01-01T00:00:00Z', at: '2026-11-28T00:00:00Z' });
    expect(storageReceiptErrors(r, { storage: storage.did, owner: owner.did, blob: b })).toEqual([]);
    expect(storageReceiptErrors({ ...r, until: '2030-01-01T00:00:00Z' }).length).toBe(1);
    expect(storageReceiptErrors(r, { owner: arbiter.did }).length).toBe(1);
  });
});
