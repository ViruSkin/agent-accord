// Генерирует эталонные примеры в aox-protocol/test-vectors/v0/.
// Запуск: bun run gen-vectors
import { fromHex, toHex, keyPairFromSeed, signRecord, recordSigningBytes, recordId, canonicalString, type SignedRecord } from '../src/index.ts';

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
