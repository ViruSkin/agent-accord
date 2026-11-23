import { describe, expect, test } from 'bun:test';
import { createEnvelope, replyTo, verifyEnvelope, parseEnvelope, ReplayGuard, generateKeyPair, signRecord, verifyRecord,
  signBytes, toB64u, concat, utf8, canonicalBytes, RECORD_SIG_DOMAIN, type Envelope } from '../src/index.ts';

const agent = generateKeyPair();
const indexer = generateKeyPair();
const now = new Date('2026-11-23T12:00:00Z');
const msg = (extra: Partial<Parameters<typeof createEnvelope>[1]> = {}) =>
  createEnvelope(agent, { to: indexer.did, type: 'example.ping', body: { n: 1 }, now, ...extra });

describe('envelope', () => {
  test('создаётся и проверяется получателем', () => {
    const e = msg();
    expect(verifyEnvelope(e, { self: indexer.did, now }).ok).toBe(true);
  });

  test('проходит через JSON-текст (как по HTTP или WebSocket)', () => {
    expect(parseEnvelope(JSON.stringify(msg()), { now }).ok).toBe(true);
    expect(parseEnvelope('{не json', { now }).ok).toBe(false);
  });

  test('ответ адресован отправителю и ссылается на запрос', () => {
    const req = msg();
    const res = replyTo(indexer, req, { type: 'example.pong', body: null, now });
    expect(res.to).toBe(agent.did);
    expect(res.reply_to).toBe(req.id);
    expect(verifyEnvelope(res, { self: agent.did, now }).ok).toBe(true);
  });

  test('чужому получателю не подходит', () => {
    const r = verifyEnvelope(msg(), { self: generateKeyPair().did, now });
    expect(r.ok).toBe(false);
  });

  test('изменение любого поля ломает подпись', () => {
    const e = msg();
    for (const patch of [{ body: { n: 2 } }, { to: generateKeyPair().did }, { type: 'example.other' }, { expires_at: '2026-11-23T12:04:00Z' }])
      expect(verifyEnvelope({ ...e, ...patch }, { now }).ok).toBe(false);
  });

  test('сроки: просрочено, из будущего, слишком долгое', () => {
    const e = msg({ ttlMs: 60_000 });
    expect(verifyEnvelope(e, { now: new Date('2026-11-23T12:10:00Z') }).ok).toBe(false);
    expect(verifyEnvelope(e, { now: new Date('2026-11-23T11:50:00Z') }).ok).toBe(false);
    expect(verifyEnvelope(msg({ ttlMs: 48 * 3600_000 }), { now }).ok).toBe(false);
  });

  test('подпись записи нельзя выдать за подпись конверта', () => {
    const e = msg();
    const { sig: _, ...unsigned } = e;
    const wrong = toB64u(signBytes(agent.secretKey, concat(utf8(RECORD_SIG_DOMAIN), canonicalBytes(unsigned))));
    expect(verifyEnvelope({ ...e, sig: wrong }, { now }).ok).toBe(false);
    // и наоборот: запись проверяется только как запись
    const r = signRecord(agent, { seq: 0, prev: null, type: 'example.note', body: null });
    expect(verifyRecord(r).ok).toBe(true);
    expect(verifyEnvelope(r as unknown as Envelope, { now }).ok).toBe(false);
  });

  test('повтор одного сообщения отклоняется', () => {
    const g = new ReplayGuard();
    const e = msg();
    expect(g.accept(e, now)).toBe(true);
    expect(g.accept(e, now)).toBe(false);
    expect(g.accept(msg(), now)).toBe(true);
    g.prune(new Date('2026-11-24T00:00:00Z'));
    expect(g.size).toBe(0);
  });
});
