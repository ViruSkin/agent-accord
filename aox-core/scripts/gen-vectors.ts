// Генерирует эталонные примеры в aox-protocol/test-vectors/v0/.
// Запуск: bun run gen-vectors
import { createEnvelope, replyTo, signBytes, concat, utf8, canonicalBytes, toB64u, RECORD_SIG_DOMAIN, envelopeSigningBytes, verifyChain, fromHex, toHex, keyPairFromSeed, signRecord, recordSigningBytes, recordId, canonicalString, type SignedRecord } from '../src/index.ts';

const out = new URL('../../aox-protocol/test-vectors/v0/', import.meta.url);

// Детерминированные ключи: Ed25519 даёт одинаковую подпись для одних и тех же данных.
const alice = keyPairFromSeed(fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'));
const shop = keyPairFromSeed(fromHex('a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf'));

const r0 = signRecord(shop, {
  seq: 0, prev: null, type: 'example.note', created_at: '2026-11-23T10:00:00Z',
  body: { text: 'Первая запись журнала', tags: ['пример', 'v0'] },
});
const r1 = signRecord(shop, {
  seq: 1, prev: recordId(r0), type: 'example.note', schema: 'sha256:' + '0'.repeat(64),
  created_at: '2026-11-23T10:05:00.250Z',
  body: { text: 'Вторая запись, ссылается на первую', count: 42, nested: { z: true, a: null } },
});
const r2 = signRecord(shop, {
  seq: 2, prev: recordId(r1), type: 'example.direct', created_at: '2026-11-23T10:06:00Z',
  visibility: { to: [alice.did] }, body: { text: 'Адресовано конкретному участнику' },
});

const valid = (r: SignedRecord) => ({
  record: r,
  signing_input_hex: toHex(recordSigningBytes(r)),
  canonical: canonicalString(r),
  id: recordId(r),
});

const tampered = { ...r1, body: { ...(r1.body as object), count: 43 } };
const wrongAuthor = { ...r0, author: alice.did };

const vectors = {
  description: 'AOX v0: эталонные примеры записей. См. aox-protocol/spec/02-records-and-journal.md',
  keys: [
    { name: 'shop', seed_hex: toHex(shop.secretKey), public_key_hex: toHex(shop.publicKey), did: shop.did },
    { name: 'alice', seed_hex: toHex(alice.secretKey), public_key_hex: toHex(alice.publicKey), did: alice.did },
  ],
  valid: [valid(r0), valid(r1), valid(r2)],
  invalid: [
    { reason: 'изменено тело после подписи', record: tampered },
    { reason: 'подменён автор', record: wrongAuthor },
    { reason: 'лишнее поле', record: { ...r0, extra: 1 } },
    { reason: 'дробное число в теле', record: { ...r0, body: { x: 1.5 } } },
    { reason: 'prev у первой записи не null', record: { ...r0, prev: recordId(r1) } },
  ],
};

await Bun.write(new URL('records.json', out), JSON.stringify(vectors, null, 2) + '\n');
console.log('записано:', new URL('records.json', out).pathname);

// --- журналы ---
const r3 = signRecord(shop, { seq: 3, prev: recordId(r2), type: 'example.note', created_at: '2026-11-23T10:07:00Z', body: { text: 'Четвёртая' } });
const forkedR1 = signRecord(shop, { seq: 1, prev: recordId(r0), type: 'example.note', created_at: '2026-11-23T10:05:00Z', body: { text: 'Другая версия второй записи' } });
const chain = [r0, r1, r2, r3];
const head = (r: SignedRecord) => ({ author: r.author, seq: r.seq, id: recordId(r) });
const logs = {
  description: 'AOX v0: эталонные примеры журналов. См. aox-protocol/spec/02-records-and-journal.md §Журнал',
  keys_from: 'records.json',
  valid: [
    { name: 'целый журнал с начала', records: chain, expected_head: head(r3) },
    { name: 'продолжение от известной головы', anchor: head(r1), records: [r2, r3], expected_head: head(r3) },
  ],
  invalid: [
    { name: 'пропуск записи', records: [r0, r2, r3] },
    { name: 'перестановка', records: [r0, r2, r1, r3] },
    { name: 'подменённая запись в середине', records: [r0, forkedR1, r2, r3] },
    { name: 'не продолжает голову', anchor: head(r0), records: [r2, r3] },
  ],
  forks: [
    { name: 'две версии seq 1', records: [r1, forkedR1] },
  ],
};
for (const c of logs.valid) if (!verifyChain(c.records, c.anchor).ok) throw new Error('генератор: valid не проходит: ' + c.name);
await Bun.write(new URL('logs.json', out), JSON.stringify(logs, null, 2) + '\n');
console.log('записано:', new URL('logs.json', out).pathname);

// --- конверты ---
const t0 = new Date('2026-11-23T12:00:00Z');
const e1 = createEnvelope(alice, { to: shop.did, type: 'example.request', id: 'AAECAwQFBgcICQoLDA0ODw', now: t0, ttlMs: 300_000, body: { q: 'пример запроса', limit: 10 } });
const e2 = replyTo(shop, e1, { type: 'example.response', id: 'EBESExQVFhcYGRobHB0eHw', now: new Date('2026-11-23T12:00:01Z'), body: { items: [] } });
const { sig: _s, ...e1u } = e1;
const envelopes = {
  description: 'AOX v0: эталонные примеры конвертов. См. aox-protocol/spec/10-envelope.md',
  keys_from: 'records.json',
  verify_at: '2026-11-23T12:00:30Z',
  valid: [
    { name: 'запрос', receiver: shop.did, envelope: e1, signing_input_hex: toHex(envelopeSigningBytes(e1)) },
    { name: 'ответ', receiver: alice.did, envelope: e2, signing_input_hex: toHex(envelopeSigningBytes(e2)) },
  ],
  invalid: [
    { name: 'изменено тело', receiver: shop.did, envelope: { ...e1, body: { q: 'другой запрос', limit: 10 } } },
    { name: 'адресовано другому получателю', receiver: alice.did, envelope: e1 },
    { name: 'подпись с префиксом записи', receiver: shop.did, envelope: { ...e1, sig: toB64u(signBytes(alice.secretKey, concat(utf8(RECORD_SIG_DOMAIN), canonicalBytes(e1u)))) } },
    { name: 'срок жизни больше суток', receiver: shop.did, envelope: createEnvelope(alice, { to: shop.did, type: 'example.request', id: 'ICEiIyQlJicoKSorLC0uLw', now: t0, ttlMs: 25 * 3600_000, body: null }) },
  ],
};
await Bun.write(new URL('envelopes.json', out), JSON.stringify(envelopes, null, 2) + '\n');
console.log('записано:', new URL('envelopes.json', out).pathname);
