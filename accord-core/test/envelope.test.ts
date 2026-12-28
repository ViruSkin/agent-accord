import { describe, expect, test } from 'bun:test';
import { createEnvelope, replyTo, verifyEnvelope, parseEnvelope, ReplayGuard, generateKeyPair, signRecord, verifyRecord,
  signBytes, toB64u, concat, utf8, canonicalBytes, RECORD_SIG_DOMAIN, type Envelope } from '../src/index.ts';

const agent = generateKeyPair();
const indexer = generateKeyPair();
const now = new Date('2026-11-23T12:00:00Z');
const msg = (extra: Partial<Parameters<typeof createEnvelope>[1]> = {}) =>
  createEnvelope(agent, { to: indexer.did, type: 'example.ping', body: { n: 1 }, now, ...extra });

describe('envelope', () => {
  test('is created and verified by the recipient', () => {
    const e = msg();
    expect(verifyEnvelope(e, { self: indexer.did, now }).ok).toBe(true);
  });

  test('survives JSON text (as over HTTP or WebSocket)', () => {
    expect(parseEnvelope(JSON.stringify(msg()), { now }).ok).toBe(true);
    expect(parseEnvelope('{not json', { now }).ok).toBe(false);
  });

  test('a reply is addressed to the sender and refers to the request', () => {
    const req = msg();
    const res = replyTo(indexer, req, { type: 'example.pong', body: null, now });
    expect(res.to).toBe(agent.did);
    expect(res.reply_to).toBe(req.id);
    expect(verifyEnvelope(res, { self: agent.did, now }).ok).toBe(true);
  });

  test('does not fit another recipient', () => {
    const r = verifyEnvelope(msg(), { self: generateKeyPair().did, now });
    expect(r.ok).toBe(false);
  });

  test('changing any field breaks the signature', () => {
    const e = msg();
    for (const patch of [{ body: { n: 2 } }, { to: generateKeyPair().did }, { type: 'example.other' }, { expires_at: '2026-11-23T12:04:00Z' }])
      expect(verifyEnvelope({ ...e, ...patch }, { now }).ok).toBe(false);
  });

  test('times: expired, from the future, too long', () => {
    const e = msg({ ttlMs: 60_000 });
    expect(verifyEnvelope(e, { now: new Date('2026-11-23T12:10:00Z') }).ok).toBe(false);
    expect(verifyEnvelope(e, { now: new Date('2026-11-23T11:50:00Z') }).ok).toBe(false);
    expect(verifyEnvelope(msg({ ttlMs: 48 * 3600_000 }), { now }).ok).toBe(false);
  });

  test('a record signature cannot be passed off as an envelope signature', () => {
    const e = msg();
    const { sig: _, ...unsigned } = e;
    const wrong = toB64u(signBytes(agent, concat(utf8(RECORD_SIG_DOMAIN), canonicalBytes(unsigned))));
    expect(verifyEnvelope({ ...e, sig: wrong }, { now }).ok).toBe(false);
    // and vice versa: a record is verified only as a record
    const r = signRecord(agent, { seq: 0, prev: null, type: 'example.note', body: null });
    expect(verifyRecord(r).ok).toBe(true);
    expect(verifyEnvelope(r as unknown as Envelope, { now }).ok).toBe(false);
  });

  test('a repeat of the same message is rejected', () => {
    const g = new ReplayGuard(undefined, now.getTime() - 60_000);
    const e = msg();
    expect(new ReplayGuard(undefined, now.getTime() + 60_000).accept(e, now)).toBe(false);   // created before the start: what we saw then is forgotten
    expect(g.accept(e, now)).toBe(true);
    expect(g.accept(e, now)).toBe(false);
    expect(g.accept(msg(), now)).toBe(true);
    g.prune(new Date('2026-11-24T00:00:00Z'));
    expect(g.size).toBe(0);
  });
});
