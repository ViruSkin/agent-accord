import { describe, expect, test } from 'bun:test';
import { generateKeyPair, Log, MemoryLogStorage, issueCredential, TrustView, RT, selectDisclosures, signCapture, verifyCapture, captureToken, parseCaptureToken, fileHash } from '../src/index.ts';

const DAY = 86_400_000;
async function world() {
  const state = generateKeyPair(), maker = generateKeyPair(), device = generateKeyPair();
  const accLog = await Log.open(state, new MemoryLogStorage());
  await accLog.append({ type: RT.accreditation, created_at: '2026-01-01T00:00:00Z', body: { verifier: maker.did, kinds: ['device'], valid_from: '2026-01-01T00:00:00Z', valid_until: '2027-01-01T00:00:00Z', deposit: null } });
  const view = new TrustView([state.did]); view.ingest(await accLog.list());
  const { credential, disclosures } = issueCredential(maker, { subject: device.did, kind: 'device', claims: { device: true, maker: 'Example', model: 'K-1', serial: 'S-1' }, ttlMs: 300 * DAY, now: new Date('2026-02-01T00:00:00Z') });
  const passport = { credential, disclosures: selectDisclosures(disclosures, ['maker', 'model']) };
  return { state, maker, device, view, passport, verLog: await Log.open(maker, new MemoryLogStorage()) };
}
const photo = new TextEncoder().encode('photo');

describe('capture proof', () => {
  test('the device signs a shot; verified are the signature and the device passport', async () => {
    const w = await world();
    const c = signCapture(w.device, { hash: fileHash(photo), taken_at: '2026-11-27T10:00:00Z', zone: { lat_e6: 1, lon_e6: 2 } }, w.passport);
    const r = verifyCapture(c, w.view, { now: new Date('2026-11-27T10:05:00Z') });
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.claims.model).toBe('K-1'); expect(r.claims.serial).toBeUndefined(); }
    const back = parseCaptureToken(captureToken(c));
    expect(back && verifyCapture(back, w.view, { now: new Date('2026-11-27T10:05:00Z') }).ok).toBe(true);
    expect(parseCaptureToken('sha256:00')).toBeNull();
  });
  test('a substituted shot, place or time, a foreign passport, the future — no', async () => {
    const w = await world();
    const now = { now: new Date('2026-11-27T10:05:00Z') };
    const c = signCapture(w.device, { hash: fileHash(photo), taken_at: '2026-11-27T10:00:00Z', zone: { lat_e6: 1, lon_e6: 2 } }, w.passport);
    expect(verifyCapture({ ...c, hash: fileHash(new TextEncoder().encode('another')) }, w.view, now).ok).toBe(false);
    expect(verifyCapture({ ...c, zone: { lat_e6: 5, lon_e6: 2 } }, w.view, now).ok).toBe(false);
    expect(verifyCapture({ ...c, taken_at: '2026-11-27T09:00:00Z' }, w.view, now).ok).toBe(false);
    const other = generateKeyPair();
    expect(() => signCapture(other, { hash: c.hash }, w.passport)).toThrow();
    expect(verifyCapture(c, new TrustView([generateKeyPair().did]), now).ok).toBe(false);         // the manufacturer is not accredited by those we trust
    expect(verifyCapture(c, w.view, { now: new Date('2026-11-27T09:00:00Z') }).ok).toBe(false);  // shot "in the future"
  });
  test('the device passport is revoked (the key is stolen) — the proof is not trusted', async () => {
    const w = await world();
    const c = signCapture(w.device, { hash: fileHash(photo) }, w.passport);
    await w.verLog.append({ type: RT.credentialRevoke, created_at: new Date().toISOString(), body: { credential: w.passport.credential.id, reason: 'device key compromised' } });
    w.view.ingest(await w.verLog.list());
    const r = verifyCapture(c, w.view);
    expect(r.ok).toBe(false);
  });
});
