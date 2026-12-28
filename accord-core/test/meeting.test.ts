import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signMeeting, meetingErrors, meetingToQr, meetingFromQr, evalCond, planErrors, signFact, createOffer, type ReceivedFact, type HashId } from '../src/index.ts';

describe('meeting proof (ADR 0012)', () => {
  const k = generateKeyPair(), other = generateKeyPair();
  const escrow = 'sha256:' + '0'.repeat(64);
  test('token: signed with the role key, the same deal, fresh; QR there and back', () => {
    const t = signMeeting(k, { role: 'passenger', escrow });
    expect(meetingErrors(meetingFromQr(meetingToQr(t)), { key: k.did, escrow, now: Date.now() })).toEqual([]);
    expect(meetingErrors(t, { key: other.did, escrow, now: Date.now() })[0]).toMatch(/signature/);
    expect(meetingErrors(t, { key: k.did, escrow: 'sha256:' + '1'.repeat(64), now: Date.now() })[0]).toMatch(/another deal/);
    expect(meetingErrors(t, { key: k.did, escrow, now: Date.now() + 10 * 60_000 })[0]).toMatch(/out of date/);
  });
  test('offline meeting (ADR 0090): a near-channel token goes to the network later — no expiry, but not before the locking', () => {
    const peer = generateKeyPair().did, now = Date.now(), funded = now - 3 * 3600_000;
    const t = signMeeting(k, { role: 'buyer', escrow, challenge: 'AAAAAAAAAAAAAAAAAAAAAA', peer, now: now - 2 * 3600_000 });
    expect(meetingErrors(t, { key: k.did, escrow, now, since: funded, peer })).toEqual([]);
    // signed before the deal was locked — not valid
    expect(meetingErrors(t, { key: k.did, escrow, now, since: now - 3600_000, peer })[0]).toMatch(/out of date/);
    // from the future — not valid
    const f = signMeeting(k, { role: 'buyer', escrow, challenge: 'AAAAAAAAAAAAAAAAAAAAAA', peer, now: now + 10 * 60_000 });
    expect(meetingErrors(f, { key: k.did, escrow, now, since: funded, peer })[0]).toMatch(/future/);
    // a token without a challenge (a string) still lives for 5 minutes
    const s = signMeeting(k, { role: 'buyer', escrow, now: now - 10 * 60_000 });
    expect(meetingErrors(s, { key: k.did, escrow, now, since: funded })[0]).toMatch(/out of date/);
  });
  test('a proof with an act (about): valid only for a fact with the same act', () => {
    const t = signMeeting(k, { role: 'renter', escrow, about: 'sha256:' + 'a'.repeat(64) });
    expect(meetingErrors(t, { key: k.did, escrow, now: Date.now(), about: 'sha256:' + 'a'.repeat(64) })).toEqual([]);
    expect(meetingErrors(t, { key: k.did, escrow, now: Date.now(), about: 'sha256:' + 'b'.repeat(64) })[0]).toMatch(/another act/);
    expect(meetingErrors(t, { key: k.did, escrow, now: Date.now() })[0]).toMatch(/another act/);
    // a code without an act is not valid for a fact with an act
    expect(meetingErrors(signMeeting(k, { role: 'renter', escrow }), { key: k.did, escrow, now: Date.now(), about: 'sha256:' + 'a'.repeat(64) })[0]).toMatch(/does not cover the act/);
  });
  test('cosigned condition: a fact of a role with a proof from another role; roles in the plan are checked', () => {
    const car = generateKeyPair();
    const f = (data: unknown): ReceivedFact => ({ fact: signFact(car, { agreement: escrow as HashId, role: 'car', event: 'met', data: data as never }), received_at: 0 });
    const c = { cosigned: { fact: 'met', by: 'car', with: 'passenger' } };
    expect(evalCond(c, [f({})], 0, 0)).toBe(false);
    expect(evalCond(c, [f({ cosign: signMeeting(k, { role: 'passenger', escrow }) })], 0, 0)).toBe(true);
    const offer = createOffer(k, { profile: 'x', roles: { passenger: k.did, car: car.did }, terms: {}, ttlMs: 60_000 });
    const plan = { mode: 'escrow', ledger: k.did, payer: 'passenger', currency: 'RUB', payouts: [{ to: 'car', cap: 1, release: { cosigned: { fact: 'met', by: 'car', with: 'driver' } } }], refund_all: { deadline: { ms: 1 } } };
    expect(planErrors(plan, offer).join()).toMatch(/driver/);
  });
});
