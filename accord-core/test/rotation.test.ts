// Key rotation to a set announced in advance (spec 01 §Key rotation, ADR 0022).
import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  generateKeyPair, rotateKeys, signBytes, verifyBytes, forgetKeySet, knownGen, keyPairFromSeed, utf8, toB64u, fromB64u, concat,
  createEnvelope, verifyEnvelope, signQuote, verifyQuote, seal, unseal, createKeyFile, loadKeyFile, rotateKeyFile,
  Log, MemoryLogStorage, verifyChain, RT_KEYS_ROTATED, signRecord, sigGen, recordId, NO_NEXT, OTS_SIG_BYTES, anchorRotations, rotationId, lmotsCandidate, signDocument, draftDocument, verifyDocument, redactFor, FileLogStorage, fromHex, toHex, canonicalBytes, hashId, type Json,
} from '../src/index.ts';

const msg = utf8('hello');
const secret = () => crypto.getRandomValues(new Uint8Array(32));

describe('key rotation', () => {
  test('the did is the same; a signature by the new set is verified even by someone who has not heard of the rotation', () => {
    const next = secret();
    const k = generateKeyPair({ next });
    const did = k.did, oldSig = signBytes(k, msg);
    const rot = rotateKeys(k, next);
    expect(k.did).toBe(did);
    expect(rot.n).toBe(1);
    const sig = signBytes(k, msg);
    expect(sigGen(sig)).toBe(1);
    forgetKeySet(did);
    expect(verifyBytes(did, sig, msg, { live: true })).toBe(true);      // the rotation history is in the signature itself
    expect(knownGen(did)).toBe(1);
    expect(verifyBytes(did, oldSig, msg, { live: true })).toBe(false);
    expect(verifyBytes(did, oldSig, msg, { at: '2020-01-01T00:00:00Z' })).toBe(true);   // what was signed before is valid (history is not lost)
  });

  test('rotation is possible only to the announced set', () => {
    const k = generateKeyPair({ next: secret() });
    expect(() => rotateKeys(k, secret())).toThrow(/not the announced next set/);
  });

  test('whoever stole the current keys cannot issue their own rotation', () => {
    const k = generateKeyPair({ next: secret() });
    const thief = keyPairFromSeed(k.secretKey, { next: secret() });     // the same current keys but its own "next"
    expect(thief.did).not.toBe(k.did);                                  // next is part of the set: the did is already different
    // forgery: its own set instead of the announced one under the owner's did
    const fake = keyPairFromSeed(secret());
    const forged = { v: 1, did: k.did, n: 1, prev: hashId(k.inception as unknown as Json), keys: fake.inception.keys, next: NO_NEXT, at: new Date().toISOString(), leaked: false, sig: toB64u(new Uint8Array(OTS_SIG_BYTES)) };
    const head = canonicalBytes({ inception: k.inception, rotations: [forged], sign: fake.keyset.sign, kem: fake.keyset.kem } as unknown as Json);
    const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
    const own = signBytes(fake, msg), skip = 8 + new DataView(own.buffer, own.byteOffset).getUint32(4);
    const sig = concat(utf8('AXS3'), u32(head.length), head, own.subarray(skip));
    expect(verifyBytes(k.did, sig, msg, { live: true })).toBe(false);
  });

  test('after a rotation the previous set is not valid for new things: an envelope and a quote are rejected, earlier ones are valid', () => {
    const next = secret();
    const k = generateKeyPair({ next });
    const peer = generateKeyPair();
    const stolen = keyPairFromSeed(k.secretKey, { next: k.keyset.next });   // a thief's copy of the previous keys
    const oldQuote = signQuote(k, { to: peer.did, profile: 'p', request: {}, terms: {}, ttlMs: 60_000, now: new Date(Date.now() - 1000) });
    rotateKeys(k, next);
    signBytes(k, msg) && verifyBytes(k.did, signBytes(k, msg), msg, { live: true });         // the checker has seen a signature by the new set
    const env = createEnvelope(stolen, { to: peer.did, type: 'x.y', body: {} });
    expect(verifyEnvelope(env, { self: peer.did }).ok).toBe(false);
    expect(verifyEnvelope(createEnvelope(k, { to: peer.did, type: 'x.y', body: {} }), { self: peer.did }).ok).toBe(true);
    const q = signQuote(stolen, { to: peer.did, profile: 'p', request: {}, terms: {}, ttlMs: 60_000, now: new Date(Date.now() + 1000) });
    expect(verifyQuote(q).ok).toBe(false);
    expect(verifyQuote(oldQuote).ok).toBe(true);
  });

  test('data sealed before the rotation opens after it; new data is for the new set', async () => {
    const next = secret();
    const k = generateKeyPair({ next });
    const before = await seal({ a: 1 }, [k.did]);
    rotateKeys(k, next);
    expect(await unseal(before, k)).toEqual({ a: 1 });
    expect(await unseal(await seal({ b: 2 }, [k.did]), k)).toEqual({ b: 2 });
  });

  test('journal: a rotation record, after it the previous set is a forgery', async () => {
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
    // and in a continuation from a known head: the rotation is already known to the checker, the previous set does not
    // pass even backdated
    expect(knownGen(k.did) >= 1).toBe(true);
    expect(verifyChain([forged], { author: head.author, seq: head.seq, id: recordId(head) }).ok).toBe(false);
  });

  test('key file: a separate next-key secret, rotation, loading after the rotation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'accord-rot-'));
    const path = join(dir, 'keys.json'), nextPath = join(dir, 'next-key.json'), away = join(dir, 'away.json');
    const k = createKeyFile(path, { nextPath });
    expect(existsSync(nextPath)).toBe(true);
    renameSync(nextPath, away);                             // taken off the machine
    expect(() => rotateKeyFile(path, k, { nextPath })).toThrow(/next-key secret/);
    renameSync(away, nextPath);
    rotateKeyFile(path, k, { nextPath });
    const again = loadKeyFile(path);
    expect(again.did).toBe(k.did);
    expect(again.gen).toBe(1);
    expect(verifyBytes(k.did, signBytes(again, msg), msg, { live: true })).toBe(true);
    rotateKeyFile(path, again, { nextPath });               // and once more — with the new next-key secret
    expect(loadKeyFile(path).gen).toBe(2);
    expect(toB64u(loadKeyFile(path).origin)).toBe(toB64u(k.origin));   // the wallet address does not change
  });

  test('the signature hardly grows: a root participant signs after many rotations', () => {
    let next = secret();
    const k = generateKeyPair({ root: true, next }), before = signBytes(k, msg).length;
    for (let i = 0; i < 5; i++) { const after = secret(); rotateKeys(k, next, { after }); next = after; }
    const sig = signBytes(k, msg);
    expect(sig.length - before).toBeLessThan(5 * 2300);
    forgetKeySet(k.did);
    expect(verifyBytes(k.did, sig, msg, { live: true })).toBe(true);
  }, 60_000);

  test('a second branch of the history is not accepted, however long; the network decides which one is right', () => {
    const next = secret(), after = secret();
    const seed = secret();
    const owner = keyPairFromSeed(seed, { next }), thief = keyPairFromSeed(seed, { next });   // the thief has everything, the next-key secret too
    rotateKeys(owner, next);
    expect(verifyBytes(owner.did, signBytes(owner, msg), msg, { live: true })).toBe(true);
    rotateKeys(thief, next, { after }); rotateKeys(thief, after);
    expect(verifyBytes(owner.did, signBytes(thief, msg), msg, { live: true })).toBe(false);
    expect(verifyBytes(owner.did, signBytes(owner, msg), msg, { live: true })).toBe(true);
    // the network recorded the other branch: the checker follows it
    anchorRotations(owner.did, thief.rotations.map(r => ({ id: rotationId(r), time: Date.now(), leaked: false })));
    expect(verifyBytes(owner.did, signBytes(owner, msg), msg, { live: true })).toBe(false);
    expect(verifyBytes(owner.did, signBytes(thief, msg), msg, { live: true })).toBe(true);
  });

  test('a backdated rotation does not cancel what was signed before the network recorded it', () => {
    const next = secret(), k = generateKeyPair({ next }), t = Date.parse('2026-06-01T00:00:00Z');
    const sig = signBytes(k, msg);                                              // signed in June
    const rot = rotateKeys(k, next, { now: new Date('2026-01-01T00:00:00Z') });  // "rotated in January"
    anchorRotations(k.did, [{ id: rotationId(rot), time: Date.parse('2026-09-01T00:00:00Z'), leaked: false }]);
    expect(verifyBytes(k.did, sig, msg, { at: t })).toBe(true);
    expect(verifyBytes(k.did, sig, msg, { at: Date.parse('2026-09-02T00:00:00Z') })).toBe(false);
  });

  test('stolen previous secrets: neither a document now nor a backdated one; anchored time still counts', () => {
    const next = secret(), k = generateKeyPair({ next }), holder = generateKeyPair();
    const thief = keyPairFromSeed(k.secretKey, { next: k.keyset.next });
    rotateKeys(k, next, { leaked: true });
    signBytes(k, msg);
    const draft = (now: Date) => signDocument(thief, draftDocument({ type: 'prescription', holder: holder.did, fields: { a: 1 }, ttlMs: 9e9, now }).document);
    expect(verifyDocument(draft(new Date())).ok).toBe(false);
    expect(verifyDocument(draft(new Date(Date.now() - 86_400_000))).ok).toBe(false);
    const sig = signBytes(thief, msg);
    expect(verifyBytes(k.did, sig, msg, { at: Date.now() - 1000, anchored: true })).toBe(true);
  });

  test('a journal server cannot invent placeholders or hide a public record behind one', async () => {
    const k = generateKeyPair(), log = await Log.open(k, new MemoryLogStorage());
    await log.append({ type: 'note', body: 1 });
    await log.append({ type: 'accord.credential.revoke', body: { credential: 'x', reason: 'y' } });
    await log.append({ type: 'secret', body: 2, visibility: 'private' });
    const recs = await log.list(), served = recs.map(r => redactFor(r, null));
    const ok = verifyChain(served);
    expect(ok).toEqual({ ok: true, head: { author: k.did, seq: 2, id: recordId(recs[2]!) } });
    const stub = served[2] as object;
    expect(verifyChain([...served, { ...stub, seq: 3, prev: recordId(recs[2]!) }]).ok).toBe(false);
    const { type, schema, body, visibility, salt, ...rest } = recs[1]! as unknown as Record<string, unknown>;
    expect(verifyChain([served[0], { ...stub, ...rest }, served[2]]).ok).toBe(false);
    expect(verifyChain([served[0], { ...stub, ...rest, open: true }, served[2]]).ok).toBe(false);
  });

  test('journal file: two writers do not take one place, a torn line is not read', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'accord-log-')), 'log.jsonl'), k = generateKeyPair();
    const a = await Log.open(k, new FileLogStorage(path)), b = await Log.open(k, new FileLogStorage(path));
    await Promise.all([1, 2, 3, 4].flatMap(n => [a.append({ type: 'note', body: n }), b.append({ type: 'note', body: -n })]));
    appendFileSync(path, '{"v":0,"author"');
    expect((await b.list()).length).toBe(8);
    await a.append({ type: 'note', body: 9 });
    const recs = await b.list();
    expect(recs.length).toBe(9);
    expect(verifyChain(recs).ok).toBe(true);
  });

  test('RFC 8554, appendix F, test case 1: the one-time signature leads to the public key of the tree', () => {
    const v = JSON.parse(readFileSync(join(import.meta.dir, 'lms-rfc8554.json'), 'utf8')) as { I: string; q: number; root: string; msg: string; ots: string; path: string[] };
    const I = fromHex(v.I), be = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
    let node = 32 + v.q, h = sha256(concat(I, be(node), Uint8Array.of(0x82, 0x82), lmotsCandidate(I, v.q, fromHex(v.ots), fromHex(v.msg))!));
    for (const p of v.path.map(fromHex)) { h = sha256(concat(I, be(node >> 1), Uint8Array.of(0x83, 0x83), ...(node & 1 ? [p, h] : [h, p]))); node >>= 1; }
    expect(toHex(h)).toBe(v.root);
  });
});
