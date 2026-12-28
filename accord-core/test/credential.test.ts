import { describe, expect, test } from 'bun:test';
import { generateKeyPair, Log, MemoryLogStorage, issueCredential, verifyCredential, TrustView, RT, createPresentation, verifyPresentation,
  selectDisclosures, recordId, type SignedRecord, type Disclosure } from '../src/index.ts';

const DAY = 86_400_000;
const t = (s: string) => new Date(s);

async function world() {
  const state = generateKeyPair();          // accreditor
  const verifier = generateKeyPair();
  const holder = generateKeyPair();
  const shop = generateKeyPair();
  const accLog = await Log.open(state, new MemoryLogStorage());
  const verLog = await Log.open(verifier, new MemoryLogStorage());
  const acc = await accLog.append({ type: RT.accreditation, created_at: '2026-01-01T00:00:00Z', body: {
    verifier: verifier.did, kinds: ['person', 'organization'], valid_from: '2026-01-01T00:00:00Z', valid_until: '2027-01-01T00:00:00Z', deposit: null } });
  const view = () => { const v = new TrustView([state.did]); return v; };
  return { state, verifier, holder, shop, accLog, verLog, acc, view };
}

const claims = { human: true, age_over_18: true, name: 'John Smith', birth_date: '1990-05-01' };

describe('passport', () => {
  test('chain: passport → accredited verifier → trusted accreditor', async () => {
    const w = await world();
    const { credential } = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', claims, ttlMs: 30 * DAY, now: t('2026-11-01T00:00:00Z') });
    const v = w.view(); v.ingest(await w.accLog.list());
    const r = verifyCredential(credential, v, { now: t('2026-11-10T00:00:00Z') });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.accreditation.accreditor).toBe(w.state.did);
  });

  test('untrusted accreditor, expiry, forgery', async () => {
    const w = await world();
    const { credential } = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', claims, ttlMs: 30 * DAY, now: t('2026-11-01T00:00:00Z') });
    const stranger = new TrustView([generateKeyPair().did]); stranger.ingest(await w.accLog.list());
    expect(verifyCredential(credential, stranger, { now: t('2026-11-10T00:00:00Z') }).ok).toBe(false);
    const v = w.view(); v.ingest(await w.accLog.list());
    expect(verifyCredential(credential, v, { now: t('2026-12-15T00:00:00Z') }).ok).toBe(false);
    expect(verifyCredential({ ...credential, subject: w.shop.did }, v, { now: t('2026-11-10T00:00:00Z') }).ok).toBe(false);
  });

  test('revoking a passport before it expires', async () => {
    const w = await world();
    const { credential } = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', claims, ttlMs: 365 * DAY, now: t('2026-11-01T00:00:00Z') });
    await w.verLog.append({ type: RT.credentialRevoke, body: { credential: credential.id, reason: 'key_compromised' } });
    const v = w.view(); v.ingest([...(await w.accLog.list()), ...(await w.verLog.list())]);
    const r = verifyCredential(credential, v, { now: t('2026-11-10T00:00:00Z') });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain('the passport is revoked');
  });

  test('accreditation revoked: neither new passports nor earlier ones are valid — the date of issue is only the word of the revoked verifier', async () => {
    const w = await world();
    const old = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', claims, ttlMs: 90 * DAY, now: t('2026-10-01T00:00:00Z') }).credential;
    const fresh = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', claims, ttlMs: 90 * DAY, now: t('2026-11-05T00:00:00Z') }).credential;
    const now = t('2026-11-10T00:00:00Z'), before = w.view(); before.ingest(await w.accLog.list());
    await w.accLog.append({ type: RT.accreditationRevoke, body: { accreditation: recordId(w.acc), since: '2026-11-01T00:00:00Z', reason: 'compromised' } });
    const v = w.view(); v.ingest(await w.accLog.list());
    expect(verifyCredential(old, before, { now }).ok).toBe(true);
    for (const c of [old, fresh]) expect(verifyCredential(c, v, { now }).ok).toBe(false);
  });

  test('accreditation only for the required kind of passports', async () => {
    const w = await world();
    const narrow = generateKeyPair();
    await w.accLog.append({ type: RT.accreditation, body: { verifier: narrow.did, kinds: ['organization'], valid_from: '2026-01-01T00:00:00Z', valid_until: '2027-01-01T00:00:00Z', deposit: null } });
    const v = w.view(); v.ingest(await w.accLog.list());
    const p = issueCredential(narrow, { subject: w.holder.did, kind: 'person', claims, ttlMs: DAY, now: t('2026-11-01T00:00:00Z') }).credential;
    expect(verifyCredential(p, v, { now: t('2026-11-01T01:00:00Z') }).ok).toBe(false);
  });
});

describe('presentation and selective disclosure', () => {
  test('showing only "over 18", the rest is hidden', async () => {
    const w = await world();
    const { credential, disclosures } = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', claims, ttlMs: 30 * DAY, decoys: 3, now: t('2026-11-01T00:00:00Z') });
    expect(credential.digests.length).toBe(7);
    const now = t('2026-11-10T00:00:00Z');
    const env = createPresentation(w.holder, { to: w.shop.did, credential, disclosures: selectDisclosures(disclosures, ['age_over_18']), now });
    expect(JSON.stringify(env)).not.toContain('John');
    const v = w.view(); v.ingest(await w.accLog.list());
    const r = verifyPresentation(env, v, { self: w.shop.did, now });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.claims).toEqual({ age_over_18: true });
  });

  test('a substituted claim value does not pass', async () => {
    const w = await world();
    const { credential, disclosures } = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', claims, ttlMs: 30 * DAY, now: t('2026-11-01T00:00:00Z') });
    const now = t('2026-11-10T00:00:00Z');
    const fake: Disclosure[] = selectDisclosures(disclosures, ['birth_date']).map(d => ({ ...d, value: '2010-01-01' }));
    const env = createPresentation(w.holder, { to: w.shop.did, credential, disclosures: fake, now });
    const v = w.view(); v.ingest(await w.accLog.list());
    expect(verifyPresentation(env, v, { self: w.shop.did, now }).ok).toBe(false);
  });

  test('someone else cannot present the passport, a forwarded presentation does not fit', async () => {
    const w = await world();
    const { credential, disclosures } = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', claims, ttlMs: 30 * DAY, now: t('2026-11-01T00:00:00Z') });
    expect(() => createPresentation(w.shop, { to: w.holder.did, credential, disclosures })).toThrow();
    const now = t('2026-11-10T00:00:00Z');
    const env = createPresentation(w.holder, { to: w.shop.did, credential, disclosures, now });
    const v = w.view(); v.ingest(await w.accLog.list());
    expect(verifyPresentation(env, v, { self: generateKeyPair().did, now }).ok).toBe(false);
  });

  test('a temporary audience-bound passport is valid only for its recipient', async () => {
    const w = await world();
    const operator = generateKeyPair();
    const { credential, disclosures } = issueCredential(w.verifier, { subject: w.holder.did, kind: 'person', audience: operator.did,
      claims: { name: 'John Smith', document: 'series 0000 number 000000' }, ttlMs: DAY, now: t('2026-11-10T00:00:00Z') });
    const now = t('2026-11-10T01:00:00Z');
    const v = w.view(); v.ingest(await w.accLog.list());
    expect(verifyPresentation(createPresentation(w.holder, { to: operator.did, credential, disclosures, now }), v, { self: operator.did, now }).ok).toBe(true);
    expect(verifyPresentation(createPresentation(w.holder, { to: w.shop.did, credential, disclosures, now }), v, { self: w.shop.did, now }).ok).toBe(false);
  });
});

describe('TrustView', () => {
  test('accreditations from untrusted ones and broken records are skipped', async () => {
    const w = await world();
    const other = await Log.open(generateKeyPair(), new MemoryLogStorage());
    await other.append({ type: RT.accreditation, body: { verifier: w.verifier.did, kinds: ['person'], valid_from: '2026-01-01T00:00:00Z', valid_until: '2027-01-01T00:00:00Z', deposit: null } });
    const v = w.view();
    const skipped = v.ingest([...(await other.list()), { ...(w.acc as SignedRecord), body: { x: 1 } }]);
    expect(skipped.length).toBe(2);
    expect(v.accreditationFor(w.verifier.did, 'person', t('2026-06-01T00:00:00Z'))).toBeNull();
  });
});
