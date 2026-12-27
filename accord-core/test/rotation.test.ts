// Смена ключей по объявленному заранее набору (spec 01 §Смена ключей, ADR 0022).
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generateKeyPair, rotateKeys, signBytes, verifyBytes, forgetKeySet, knownGen, keyPairFromSeed, utf8, toB64u, fromB64u, concat,
  createEnvelope, verifyEnvelope, signQuote, verifyQuote, seal, unseal, createKeyFile, loadKeyFile, rotateKeyFile,
  Log, MemoryLogStorage, verifyChain, RT_KEYS_ROTATED, signRecord, sigGen, recordId, canonicalBytes, hashId, type Json,
} from '../src/index.ts';

const msg = utf8('привет');
const secret = () => crypto.getRandomValues(new Uint8Array(32));

describe('смена ключей', () => {
  test('did тот же; подпись новым набором проверяет даже тот, кто о смене не слышал', () => {
    const next = secret();
    const k = generateKeyPair({ next });
    const did = k.did, oldSig = signBytes(k, msg);
    const rot = rotateKeys(k, next);
    expect(k.did).toBe(did);
    expect(rot.n).toBe(1);
    const sig = signBytes(k, msg);
    expect(sigGen(sig)).toBe(1);
    forgetKeySet(did);
    expect(verifyBytes(did, sig, msg)).toBe(true);      // история смен — в самой подписи
    expect(knownGen(did)).toBe(1);
    expect(verifyBytes(did, oldSig, msg)).toBe(true);   // старая подпись без времени — верна (история не теряется)
  });

  test('сменить можно только на объявленный набор', () => {
    const k = generateKeyPair({ next: secret() });
    expect(() => rotateKeys(k, secret())).toThrow(/не тот следующий набор/);
  });

  test('укравший нынешние ключи не может выдать свою смену', () => {
    const k = generateKeyPair({ next: secret() });
    const thief = keyPairFromSeed(k.secretKey, { next: secret() });     // те же нынешние ключи, но свой «следующий»
    expect(thief.did).not.toBe(k.did);                                  // next — часть набора: did уже другой
    // подделка: свой набор вместо объявленного под did владельца
    const fake = keyPairFromSeed(secret());
    const forged = { v: 1, did: k.did, n: 1, prev: hashId(k.inception as unknown as Json), keys: fake.keyset, at: new Date().toISOString(), sig: toB64u(new Uint8Array(64)) };
    const head = canonicalBytes({ inception: k.inception, rotations: [forged] } as unknown as Json);
    const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
    const own = signBytes(fake, msg), skip = 8 + new DataView(own.buffer, own.byteOffset).getUint32(4);
    const sig = concat(utf8('AXS2'), u32(head.length), head, own.subarray(skip));
    expect(verifyBytes(k.did, sig, msg)).toBe(false);
  });

  test('после смены прежний набор не годится для нового: конверт и котировка отвергнуты, прежние — верны', () => {
    const next = secret();
    const k = generateKeyPair({ next });
    const peer = generateKeyPair();
    const stolen = keyPairFromSeed(k.secretKey, { next: k.keyset.next });   // копия прежних ключей у вора
    const oldQuote = signQuote(k, { to: peer.did, profile: 'p', request: {}, terms: {}, ttlMs: 60_000, now: new Date(Date.now() - 1000) });
    rotateKeys(k, next);
    signBytes(k, msg) && verifyBytes(k.did, signBytes(k, msg), msg);         // проверяющий увидел подпись нового набора
    const env = createEnvelope(stolen, { to: peer.did, type: 'x.y', body: {} });
    expect(verifyEnvelope(env, { self: peer.did }).ok).toBe(false);
    expect(verifyEnvelope(createEnvelope(k, { to: peer.did, type: 'x.y', body: {} }), { self: peer.did }).ok).toBe(true);
    const q = signQuote(stolen, { to: peer.did, profile: 'p', request: {}, terms: {}, ttlMs: 60_000, now: new Date(Date.now() + 1000) });
    expect(verifyQuote(q).ok).toBe(false);
    expect(verifyQuote(oldQuote).ok).toBe(true);
  });

  test('запечатанное до смены открывается и после; новое — для нового набора', async () => {
    const next = secret();
    const k = generateKeyPair({ next });
    const before = await seal({ a: 1 }, [k.did]);
    rotateKeys(k, next);
    expect(await unseal(before, k)).toEqual({ a: 1 });
    expect(await unseal(await seal({ b: 2 }, [k.did]), k)).toEqual({ b: 2 });
  });

  test('журнал: запись о смене, после неё прежний набор — подлог', async () => {
    const next = secret();
    const k = generateKeyPair({ next });
    const stolen = keyPairFromSeed(k.secretKey, { next: k.keyset.next });
    const log = await Log.open(k, new MemoryLogStorage());
    await log.append({ type: 'note', body: { n: 1 } as Json });
    const rot = rotateKeys(k, next);
    await log.append({ type: RT_KEYS_ROTATED, body: rot as unknown as Json });
    await log.append({ type: 'note', body: { n: 2 } as Json });
    const recs = await log.list();
    expect(verifyChain(recs).ok).toBe(true);
    const head = recs.at(-1)!;
    const forged = signRecord(stolen, { type: 'note', body: { n: 3 } as Json, seq: head.seq + 1, prev: recordId(head), created_at: '2020-01-01T00:00:00Z' });
    const r = verifyChain([...recs, forged]);
    expect(r.ok).toBe(false);
    // и в продолжении от известной головы: смена уже известна проверяющему, задним числом прежний набор не проходит
    expect(knownGen(k.did) >= 1).toBe(true);
    expect(verifyChain([forged], { author: head.author, seq: head.seq, id: recordId(head) }).ok).toBe(false);
  });

  test('файл ключей: запасной секрет отдельно, смена, загрузка после смены', () => {
    const dir = mkdtempSync(join(tmpdir(), 'accord-rot-'));
    const path = join(dir, 'keys.json'), nextPath = join(dir, 'next-key.json');
    const k = createKeyFile(path, { nextPath });
    expect(existsSync(nextPath)).toBe(true);
    expect(() => rotateKeyFile(path, k)).toThrow(/запасной секрет/);
    rotateKeyFile(path, k, { nextPath });
    const again = loadKeyFile(path);
    expect(again.did).toBe(k.did);
    expect(again.gen).toBe(1);
    expect(verifyBytes(k.did, signBytes(again, msg), msg)).toBe(true);
    rotateKeyFile(path, again, { nextPath });               // и ещё раз — новым запасным секретом
    expect(loadKeyFile(path).gen).toBe(2);
    expect(toB64u(loadKeyFile(path).origin)).toBe(toB64u(k.origin));   // адрес кошелька не меняется
  });
});
