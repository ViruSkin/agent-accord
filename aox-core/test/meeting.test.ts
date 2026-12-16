import { describe, expect, test } from 'bun:test';
import { generateKeyPair, signMeeting, meetingErrors, meetingToQr, meetingFromQr, evalCond, planErrors, signFact, createOffer, type ReceivedFact, type HashId } from '../src/index.ts';

describe('подтверждение встречи (ADR 0012)', () => {
  const k = generateKeyPair(), other = generateKeyPair();
  const escrow = 'sha256:' + '0'.repeat(64);
  test('токен: подпись ключом роли, та же сделка, свежий; QR туда и обратно', () => {
    const t = signMeeting(k, { role: 'passenger', escrow });
    expect(meetingErrors(meetingFromQr(meetingToQr(t)), { key: k.did, escrow, now: Date.now() })).toEqual([]);
    expect(meetingErrors(t, { key: other.did, escrow, now: Date.now() })[0]).toMatch(/подпись/);
    expect(meetingErrors(t, { key: k.did, escrow: 'sha256:' + '1'.repeat(64), now: Date.now() })[0]).toMatch(/другой сделке/);
    expect(meetingErrors(t, { key: k.did, escrow, now: Date.now() + 10 * 60_000 })[0]).toMatch(/устарел/);
  });
  test('встреча без связи (ADR 0090): токен ближнего канала уходит в сеть позже — срока нет, но не раньше блокировки', () => {
    const peer = generateKeyPair().did, now = Date.now(), funded = now - 3 * 3600_000;
    const t = signMeeting(k, { role: 'buyer', escrow, challenge: 'AAAAAAAAAAAAAAAAAAAAAA', peer, now: now - 2 * 3600_000 });
    expect(meetingErrors(t, { key: k.did, escrow, now, since: funded, peer })).toEqual([]);
    // подписан раньше, чем сделка заблокирована, — не годится
    expect(meetingErrors(t, { key: k.did, escrow, now, since: now - 3600_000, peer })[0]).toMatch(/устарел/);
    // из будущего — не годится
    const f = signMeeting(k, { role: 'buyer', escrow, challenge: 'AAAAAAAAAAAAAAAAAAAAAA', peer, now: now + 10 * 60_000 });
    expect(meetingErrors(f, { key: k.did, escrow, now, since: funded, peer })[0]).toMatch(/будущего/);
    // токен без вызова (строка) по-прежнему живёт 5 минут
    const s = signMeeting(k, { role: 'buyer', escrow, now: now - 10 * 60_000 });
    expect(meetingErrors(s, { key: k.did, escrow, now, since: funded })[0]).toMatch(/устарел/);
  });
  test('подтверждение с актом (about): годится только для факта с тем же актом', () => {
    const t = signMeeting(k, { role: 'renter', escrow, about: 'sha256:' + 'a'.repeat(64) });
    expect(meetingErrors(t, { key: k.did, escrow, now: Date.now(), about: 'sha256:' + 'a'.repeat(64) })).toEqual([]);
    expect(meetingErrors(t, { key: k.did, escrow, now: Date.now(), about: 'sha256:' + 'b'.repeat(64) })[0]).toMatch(/другом акте/);
    expect(meetingErrors(t, { key: k.did, escrow, now: Date.now() })[0]).toMatch(/другом акте/);
    // код без акта не годится для факта с актом
    expect(meetingErrors(signMeeting(k, { role: 'renter', escrow }), { key: k.did, escrow, now: Date.now(), about: 'sha256:' + 'a'.repeat(64) })[0]).toMatch(/не покрывает акт/);
  });
  test('условие cosigned: факт роли с подтверждением другой роли; в плане роли проверяются', () => {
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
