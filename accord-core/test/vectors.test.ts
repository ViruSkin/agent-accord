// Check against the test vectors from accord-protocol. spec: 02
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TrustView, verifyPresentation, verifyCredential, disclosureDigest, verifyEnvelope, envelopeSigningBytes, verifyChain, detectFork, fromHex, toHex, keyPairFromSeed, recordSigningBytes, verifyRecord, canonicalString, type SignedRecord } from '../src/index.ts';

const path = process.env.ACCORD_VECTORS ?? fileURLToPath(new URL('../../accord-protocol/test-vectors/v0/records.json', import.meta.url));
const present = existsSync(path);
if (!present) console.warn(`test vectors not found: ${path} — tests skipped`);

describe.skipIf(!present)('test vectors v0', () => {
  const v = present ? JSON.parse(readFileSync(path, 'utf8')) : { keys: [], valid: [], invalid: [] };

  test('keys are derived from the seed', () => {
    for (const k of v.keys) {
      const kp = keyPairFromSeed(fromHex(k.seed_hex));
      expect(kp.keyset).toEqual(k.keyset);
      expect(kp.did).toBe(k.did);
    }
  });

  test('valid records: signature bytes, canonical form, id', () => {
    for (const c of v.valid) {
      const r = c.record as SignedRecord;
      expect(toHex(recordSigningBytes(r))).toBe(c.signing_input_hex);
      expect(canonicalString(r)).toBe(c.canonical);
      const res = verifyRecord(r);
      expect(res).toEqual({ ok: true, id: c.id });
    }
  });

  test('invalid records are rejected', () => {
    for (const c of v.invalid) expect(verifyRecord(c.record).ok).toBe(false);
  });
});

const logsPath = process.env.ACCORD_LOG_VECTORS ?? fileURLToPath(new URL('../../accord-protocol/test-vectors/v0/logs.json', import.meta.url));
const logsPresent = existsSync(logsPath);
describe.skipIf(!logsPresent)('journal test vectors v0', () => {
  const v = logsPresent ? JSON.parse(readFileSync(logsPath, 'utf8')) : { valid: [], invalid: [], forks: [] };
  test('valid journals', () => {
    for (const c of v.valid) expect(verifyChain(c.records, c.anchor)).toEqual({ ok: true, head: c.expected_head });
  });
  test('invalid journals', () => {
    for (const c of v.invalid) expect(verifyChain(c.records, c.anchor).ok).toBe(false);
  });
  test('forks are detected', () => {
    for (const c of v.forks) expect(detectFork(c.records[0], c.records[1])).not.toBeNull();
  });
});

const envPath = process.env.ACCORD_ENV_VECTORS ?? fileURLToPath(new URL('../../accord-protocol/test-vectors/v0/envelopes.json', import.meta.url));
const envPresent = existsSync(envPath);
describe.skipIf(!envPresent)('envelope test vectors v0', () => {
  const v = envPresent ? JSON.parse(readFileSync(envPath, 'utf8')) : { valid: [], invalid: [], verify_at: '2026-01-01T00:00:00Z' };
  const now = new Date(v.verify_at);
  test('valid envelopes', () => {
    for (const c of v.valid) {
      expect(toHex(envelopeSigningBytes(c.envelope))).toBe(c.signing_input_hex);
      expect(verifyEnvelope(c.envelope, { self: c.receiver, now }).ok).toBe(true);
    }
  });
  test('invalid envelopes', () => {
    for (const c of v.invalid) expect(verifyEnvelope(c.envelope, { self: c.receiver, now }).ok).toBe(false);
  });
});

const credPath = process.env.ACCORD_CRED_VECTORS ?? fileURLToPath(new URL('../../accord-protocol/test-vectors/v0/credentials.json', import.meta.url));
const credPresent = existsSync(credPath);
describe.skipIf(!credPresent)('passport test vectors v0', () => {
  const v = credPresent ? JSON.parse(readFileSync(credPath, 'utf8')) : {};
  test('disclosures match the hashes in the passport', () => {
    for (const d of v.disclosures) expect(v.credential.digests).toContain(disclosureDigest(d));
  });
  test('a presentation is verified and gives only what is disclosed', () => {
    const view = new TrustView(v.trust_roots); view.ingest(v.accreditor_log);
    const r = verifyPresentation(v.presentation.envelope, view, { self: v.presentation.self, now: new Date(v.presentation.verify_at) });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.claims).toEqual(v.presentation.expected_claims);
  });
  test('after revocation the passport is not valid', () => {
    const view = new TrustView(v.trust_roots); view.ingest([...v.accreditor_log, ...v.revocation.verifier_log]);
    const r = verifyCredential(v.credential, view, { now: new Date(v.revocation.verify_at) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain(v.revocation.expected);
  });
});
