import { describe, expect, test } from 'bun:test';
import { generateKeyPair, Log, MemoryLogStorage, issueCredential, TrustView, RT, issueUserCredential, verifyUserCredential, signHybridJws, verifyHybridJws,
  JOSE_ALG, VCT_USER } from '../src/index.ts';

// Удостоверение человека для мандатов AP2 и JWS на гибридной подписи ядра (spec 14 §Мандаты от удостоверения человека, ADR 0069)
const DAY = 86_400_000;
const t = (s: string) => new Date(s);

async function world() {
  const state = generateKeyPair(), verifier = generateKeyPair(), holder = generateKeyPair(), device = generateKeyPair();
  const accLog = await Log.open(state, new MemoryLogStorage()), verLog = await Log.open(verifier, new MemoryLogStorage());
  await accLog.append({ type: RT.accreditation, created_at: '2026-01-01T00:00:00Z', body: {
    verifier: verifier.did, kinds: ['person'], valid_from: '2026-01-01T00:00:00Z', valid_until: '2027-01-01T00:00:00Z', deposit: null } });
  const view = async () => { const v = new TrustView([state.did]); v.ingest(await accLog.list()); v.ingest(await verLog.list()); return v; };
  const { credential: base } = issueCredential(verifier, { subject: holder.did, kind: 'person', claims: { human: true }, ttlMs: 60 * DAY, now: t('2026-11-01T00:00:00Z') });
  return { state, verifier, holder, device, verLog, view, base };
}
const at = t('2026-11-10T00:00:00Z');

describe('JWS на гибридной подписи', () => {
  test('подпись сходится; подмена содержимого, чужой kid и чужой алгоритм — нет', () => {
    const k = generateKeyPair(), other = generateKeyPair();
    const jws = signHybridJws(k, { typ: 'JWT' }, { a: 1 });
    const v = verifyHybridJws(jws, k.did);
    expect(v.payload.a).toBe(1);
    expect(v.header.alg).toBe(JOSE_ALG);
    const [h, , s] = jws.split('.');
    expect(() => verifyHybridJws(`${h}.${Buffer.from('{"a":2}').toString('base64url')}.${s}`)).toThrow('не сходится');
    expect(() => verifyHybridJws(jws, other.did)).toThrow('не тот');
    const es = `${Buffer.from(JSON.stringify({ alg: 'ES256', kid: k.did })).toString('base64url')}.${jws.split('.')[1]}.${s}`;
    expect(() => verifyHybridJws(es)).toThrow('ES256');
  });
});

describe('удостоверение человека', () => {
  test('выдано на ключ устройства, did человека раскрывается выборочно', async () => {
    const w = await world();
    const { sdjwt, id } = issueUserCredential(w.verifier, { base: w.base, device: w.device.did, now: at });
    const r = verifyUserCredential(sdjwt, await w.view(), { now: at });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.info).toMatchObject({ id, issuer: w.verifier.did, device: w.device.did, subject: w.holder.did });
    expect(JSON.parse(Buffer.from(sdjwt.split('.')[1]!, 'base64url').toString()).vct).toBe(VCT_USER);
    expect(sdjwt.split('.')[1]).not.toContain(Buffer.from(w.holder.did).toString('base64url').slice(0, 20));
    // без раскрытия — действует, но чей, не видно
    const bare = sdjwt.split('~')[0] + '~';
    const b = verifyUserCredential(bare, await w.view(), { now: at });
    expect(b.ok && b.info.subject).toBe(null);
  });

  test('отзыв паспорта с id удостоверения в copies — удостоверение отозвано', async () => {
    const w = await world();
    const { sdjwt, id } = issueUserCredential(w.verifier, { base: w.base, device: w.device.did, now: at });
    await w.verLog.append({ type: RT.credentialRevoke, body: { credential: w.base.id, reason: 'утерян', copies: [id] } });
    const r = verifyUserCredential(sdjwt, await w.view(), { now: at });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toContain('отозвано');
  });

  test('неаккредитованный верификатор, срок, чужое раскрытие, не тот ключ — отказ', async () => {
    const w = await world();
    const rogue = generateKeyPair();
    const { credential: base2 } = issueCredential(rogue, { subject: w.holder.did, kind: 'person', claims: {}, ttlMs: 60 * DAY, now: t('2026-11-01T00:00:00Z') });
    const r1 = verifyUserCredential(issueUserCredential(rogue, { base: base2, device: w.device.did, now: at }).sdjwt, await w.view(), { now: at });
    expect(!r1.ok && r1.errors.join()).toContain('аккредитован');
    const { sdjwt } = issueUserCredential(w.verifier, { base: w.base, device: w.device.did, now: at });
    const r2 = verifyUserCredential(sdjwt, await w.view(), { now: t('2027-02-01T00:00:00Z') });
    expect(!r2.ok && r2.errors.join()).toContain('истекло');
    const other = issueUserCredential(w.verifier, { base: w.base, device: w.device.did, now: at }).sdjwt;
    const mixed = sdjwt.split('~')[0] + '~' + other.split('~')[1] + '~';
    const r3 = verifyUserCredential(mixed, await w.view(), { now: at });
    expect(!r3.ok && r3.errors.join()).toContain('не из этого');
    expect(() => issueUserCredential(w.verifier, { base: w.base, device: w.holder.did, now: at })).toThrow('не did человека');
  });
});
