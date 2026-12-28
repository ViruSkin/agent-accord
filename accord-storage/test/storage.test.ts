// Storage (spec 13): journal mirror, private records, author offline, substitution; files by digest.
import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair, releaseBlob, storageReceiptErrors, type Did, type PossessionProof, Log, MemoryLogStorage, serveParticipant, handleLogGet, MT_LOG_GET, HttpChannel, askMirror, keepMirror, fetchMirroredLog, fetchLogAny, subscribeMirroredLog,
  putBlob, getBlob, blobId, checkStorage, RT_STORAGE, mirrorsOf, mirrorClosedRecords, request, createEnvelope, seal, MT_STORAGE_SEALED, MT_STORAGE_SEALED_STORED, type SignedRecord, type Json } from 'accord-core';
import { Storage } from '../src/index.ts';

const dir = new URL('../.test-data/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const author = generateKeyPair(), reader = generateKeyPair(), stranger = generateKeyPair();
const log = await Log.open(author, new MemoryLogStorage());
let authorSrv = serveParticipant({ keys: author, log, handlers: { [MT_LOG_GET]: env => handleLogGet(author, log, env) }, port: 0 });
const authorUrl = `http://127.0.0.1:${authorSrv.port}`;
const st = Storage.init(dir + 'st', { owners: [author.did] });
const srv = st.serve({ port: 0 });
const stUrl = `http://127.0.0.1:${srv.port}`;
const ch = new HttpChannel(stUrl);
afterAll(() => { srv.stop(true); authorSrv.stop(true); rmSync(dir, { recursive: true, force: true }); });

describe('journal mirror', () => {
  test('the author sets up a mirror; a reader gets new records through the mirror at once; the mirror does not see private ones', async () => {
    await log.append({ type: 'demo.price', body: { item: 'tea', price: 300 } });
    const r = await askMirror(new HttpChannel(stUrl), author, st.did, authorUrl);
    expect(r.author).toBe(author.did);
    await log.append({ type: RT_STORAGE, body: { mirrors: [{ did: st.did, url: stUrl }] } });
    const got: SignedRecord[] = [];
    let wake!: () => void; const arrived = new Promise<void>(res => { wake = res; });
    const sub = subscribeMirroredLog(stUrl, reader, st.did, author.did, { onRecords: rs => { got.push(...rs); if (got.some(x => (x.body as { item?: string }).item === 'coffee')) wake(); } });
    await sub.ready;
    await log.append({ type: 'demo.note', body: { text: 'secret note' }, visibility: { to: [stranger.did] } });
    await log.append({ type: 'demo.price', body: { item: 'coffee', price: 400 } });
    await arrived;
    sub.close();
    expect(got.map(x => x.type)).toEqual(['demo.price', RT_STORAGE, 'demo.price']);     // the private one is a redacted record, not given to the reader
    const files = readdirSync(join(dir, 'st', 'mirrors')).map(f => readFileSync(join(dir, 'st', 'mirrors', f), 'utf8')).join('');
    expect(files).not.toContain('secret');
    expect(mirrorsOf(got)).toEqual([{ did: st.did, url: stUrl }]);
  });

  test('the author is offline — the journal is read from the mirror and verified by the author\'s signatures', async () => {
    authorSrv.stop(true);
    const r = await fetchLogAny(reader, author.did, { author: new HttpChannel(authorUrl), mirrors: [{ did: st.did, channel: ch }] });
    expect(r.from).toBe(st.did);
    expect(r.head?.seq).toBe(3);
    expect(r.records.map(x => x.seq)).toEqual([0, 1, 3]);
    expect((await checkStorage({ url: stUrl, keys: reader, storage: st.did, ch, author: author.did, atLeastSeq: 3 })).ok).toBe(true);
    expect((await checkStorage({ url: stUrl, keys: reader, storage: st.did, ch, author: author.did, atLeastSeq: 9 })).ok).toBe(false);
  });

  test('the mirror substituted a record — the reader sees it', async () => {
    const f = join(dir, 'st', 'mirrors', readdirSync(join(dir, 'st', 'mirrors'))[0]!);
    const orig = readFileSync(f, 'utf8');
    writeFileSync(f, orig.replace('"price":300', '"price":1'));
    await expect(fetchMirroredLog(ch, reader, st.did, author.did)).rejects.toThrow(/verif/);
    writeFileSync(f, orig);
    // the author is back — the mirror is subscribed again at their request, new records get through
    authorSrv = serveParticipant({ keys: author, log, handlers: { [MT_LOG_GET]: env => handleLogGet(author, log, env) }, port: authorSrv.port! });
    await askMirror(new HttpChannel(stUrl), author, st.did, authorUrl);
    // wait by event: the reader's subscription to the mirror gets the record as soon as the mirror does
    const head = (await fetchMirroredLog(ch, reader, st.did, author.did)).head!;
    let wake!: () => void; const arrived = new Promise<void>(res => { wake = res; });
    const sub = subscribeMirroredLog(stUrl, reader, st.did, author.did, { anchor: head, onRecords: rs => { if (rs.some(x => (x.body as { item?: string }).item === 'sugar')) wake(); } });
    await sub.ready;
    await log.append({ type: 'demo.price', body: { item: 'sugar', price: 90 } });
    await arrived;
    sub.close();
    expect((await fetchMirroredLog(ch, reader, st.did, author.did)).head?.seq).toBe(4);
  });

  test('no mirror is set up without a contract', async () => {
    await expect(askMirror(ch, stranger, st.did, authorUrl)).rejects.toThrow(/contract/);
  });
});

describe('mirror term', () => {
  test('the mirror ends exactly at until: the subscriber gets storage.log.closed, then not_found; an extension moves the deadline', async () => {
    const a = generateKeyPair();
    const alog = await Log.open(a, new MemoryLogStorage());
    const asrv = serveParticipant({ keys: a, log: alog, handlers: { [MT_LOG_GET]: env => handleLogGet(a, alog, env) }, port: 0 });
    const aUrl = `http://127.0.0.1:${asrv.port}`;
    const s = Storage.init(dir + 'st-mirror-until', { owners: 'any' });
    const sv = s.serve({ port: 0 }), url = `http://127.0.0.1:${sv.port}`, c = new HttpChannel(url);
    try {
      await alog.append({ type: 'demo.price', body: { item: 'bread', price: 50 } });
      const r1 = await askMirror(c, a, s.did, aUrl, new Date(Date.now() + 600));
      // extension before the end of the first term: the deadline moves, the trigger is new
      const r2 = await askMirror(c, a, s.did, aUrl, new Date(Date.now() + 1500));
      expect(Date.parse(r2.until)).toBeGreaterThan(Date.parse(r1.until));
      let ended!: (r: string) => void;
      const endedP = new Promise<string>(res => { ended = res; });
      const sub = subscribeMirroredLog(url, reader, s.did, a.did, { onRecords: () => {}, onEnded: r => ended(r) });
      await sub.ready;
      await Bun.sleep(Date.parse(r1.until) - Date.now() + 200);
      expect((await fetchMirroredLog(c, reader, s.did, a.did)).head?.seq).toBe(0);      // the first deadline has passed, the mirror is alive
      expect(await endedP).toBe('expired');
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(r2.until));
      await expect(fetchMirroredLog(c, reader, s.did, a.did)).rejects.toThrow(/not_found|\bno\b/);
      expect(readdirSync(join(dir, 'st-mirror-until', 'mirrors'))).toEqual([]);
      await expect(askMirror(c, a, s.did, aUrl, new Date(Date.now() - 1000))).rejects.toThrow(/until/);
    } finally { sv.stop(true); asrv.stop(true); }
  });
});

describe('a break with the mirror', () => {
  test('the reader connects again by itself and gets what appeared meanwhile, without repeats', async () => {
    const a = generateKeyPair();
    const alog = await Log.open(a, new MemoryLogStorage());
    const asrv = serveParticipant({ keys: a, log: alog, handlers: { [MT_LOG_GET]: env => handleLogGet(a, alog, env) }, port: 0 });
    const s = Storage.init(dir + 'st-break', { owners: 'any' });
    let sv = s.serve({ port: 0 }); const port = sv.port!, url = `http://127.0.0.1:${port}`;
    await alog.append({ type: 'demo.price', body: { item: 'bread', price: 50 } });
    await askMirror(new HttpChannel(url), a, s.did, `http://127.0.0.1:${asrv.port}`);
    const got: number[] = []; let down!: () => void, second!: () => void;
    const downP = new Promise<void>(r => { down = r; }), secondP = new Promise<void>(r => { second = r; });
    const sub = subscribeMirroredLog(url, reader, s.did, a.did, { keep: true, onDown: () => down(), onRecords: rs => { got.push(...rs.map(r => r.seq)); if (got.includes(1)) second(); } });
    try {
      await sub.ready;
      sv.stop(true);
      await downP;
      await alog.append({ type: 'demo.price', body: { item: 'salt', price: 20 } });
      sv = s.serve({ port });
      await s.resume();
      await secondP;
      expect(got).toEqual([0, 1]);
    } finally { sub.close(); sv.stop(true); asrv.stop(true); }
  });
});

describe('extension of the mirror by the author', () => {
  test('keepMirror extends until the end of the term; once stopped, the mirror ends at its own deadline', async () => {
    const a = generateKeyPair();
    const alog = await Log.open(a, new MemoryLogStorage());
    const asrv = serveParticipant({ keys: a, log: alog, handlers: { [MT_LOG_GET]: env => handleLogGet(a, alog, env) }, port: 0 });
    const aUrl = `http://127.0.0.1:${asrv.port}`;
    const s = Storage.init(dir + 'st-mirror-keep', { owners: 'any', term_ms: 1200 });   // the storage's limit is 1.2 s
    const sv = s.serve({ port: 0 }), url = `http://127.0.0.1:${sv.port}`, c = new HttpChannel(url);
    try {
      await alog.append({ type: 'demo.price', body: { item: 'salt', price: 20 } });
      const r = await askMirror(c, a, s.did, aUrl);
      const renewed: string[] = [];
      let third!: () => void; const thirdP = new Promise<void>(res => { third = res; });
      const keeper = keepMirror(c, a, s.did, aUrl, r, { onReceipt: x => { renewed.push(x.until); if (renewed.length === 3) third(); } });
      await thirdP;                                                            // three extensions — the mirror outlived three of its terms
      expect(Date.now()).toBeGreaterThan(Date.parse(r.until));
      expect((await fetchMirroredLog(c, reader, s.did, a.did)).head?.seq).toBe(0);
      keeper.stop();
      let ended!: (r: string) => void; const endedP = new Promise<string>(res => { ended = res; });
      const sub = subscribeMirroredLog(url, reader, s.did, a.did, { onRecords: () => {}, onEnded: e => ended(e) });
      await sub.ready;
      expect(await endedP).toBe('expired');
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(renewed.at(-1)!));
    } finally { sv.stop(true); asrv.stop(true); }
  });
});

describe('private records at a mirror', () => {
  test('the addressee reads a private record from the mirror while the author is offline; the mirror knows neither the content nor the addressee', async () => {
    // the author is online again (previous test): copies of the private records already made are sent at once, of new ones at the moment of the record
    const sync = mirrorClosedRecords(log, author, () => [{ did: st.did, channel: ch }]);
    await sync.ready;
    // the addressee is subscribed to the mirror: a new private record reaches them opened (a redacted record, then the copy)
    const got: SignedRecord[] = [];
    let wake!: () => void; const arrived = new Promise<void>(res => { wake = res; });
    const sub = subscribeMirroredLog(stUrl, stranger, st.did, author.did, { onRecords: rs => { got.push(...rs); if (got.some(x => (x.body as { text?: string }).text === 'second')) wake(); } });
    await sub.ready;
    await log.append({ type: 'demo.note', body: { text: 'second' }, visibility: { to: [stranger.did] } });
    await arrived;
    sub.close();
    sync.stop();
    expect(got.filter(x => x.type === 'demo.note').map(x => (x.body as { text: string }).text)).toEqual(['secret note', 'second']);
    // the author went offline: the addressee reads from the mirror, an outsider gets only redacted records
    authorSrv.stop(true);
    const mine = await fetchLogAny(stranger, author.did, { author: new HttpChannel(authorUrl), mirrors: [{ did: st.did, channel: ch }] });
    expect(mine.from).toBe(st.did);
    expect(mine.records.filter(x => x.type === 'demo.note')).toHaveLength(2);
    const other = await fetchMirroredLog(ch, reader, st.did, author.did);
    expect(other.records.some(x => x.type === 'demo.note')).toBe(false);
    const files = readdirSync(join(dir, 'st', 'sealed')).map(f => readFileSync(join(dir, 'st', 'sealed', f), 'utf8')).join('');
    expect(files).not.toContain('secret');
    expect(files).not.toContain(stranger.did);                                   // the addressees are hidden
  });

  test('a record cannot be slipped into another\'s place: the mirror will not accept it, the reader will not believe it', async () => {
    const pub = (await log.list()).find(x => x.visibility === 'public')!;
    const fake = { seq: pub.seq, id: 'x'.repeat(10), sealed: await seal({ any: 1 }, [stranger.did], { hideRecipients: true }) };
    await expect(request(ch, author, createEnvelope(author, { to: st.did, type: MT_STORAGE_SEALED, body: { copies: [fake] } as unknown as Json }), MT_STORAGE_SEALED_STORED)).rejects.toThrow(/different record/);
    await expect(request(ch, stranger, createEnvelope(stranger, { to: st.did, type: MT_STORAGE_SEALED, body: { copies: [] } }), MT_STORAGE_SEALED_STORED)).rejects.toThrow(/storage.mirror/);
  });
});

describe('files', () => {
  test('upload with a receipt, serving with permanent caching, substitution is visible', async () => {
    const bytes = new TextEncoder().encode('product photo: '.repeat(1000));
    const r = await putBlob(stUrl, author, st.did, bytes, new Date(Date.now() + 86_400_000));
    expect(r.blob).toBe(blobId(bytes));
    expect(await getBlob(stUrl, r.blob!)).toEqual(bytes);
    const res = await fetch(new URL('/blob/' + r.blob, stUrl));
    expect(res.headers.get('cache-control')).toContain('immutable');
    await expect(putBlob(stUrl, stranger, st.did, bytes, new Date())).rejects.toThrow(/contract/);
    writeFileSync(join(dir, 'st', 'blobs', r.blob!.slice(7)), new TextEncoder().encode('substitution'));
    await expect(getBlob(stUrl, r.blob!)).rejects.toThrow(/match/);
  });
});

describe('one file, several owners (storage per pair owner, file)', () => {
  const owners = () => { const a = generateKeyPair(), b = generateKeyPair(); return { a, b }; };
  const open = (name: string) => {
    const s = Storage.init(dir + name, { owners: 'any' });
    const sv = s.serve({ port: 0 });
    return { s, sv, url: `http://127.0.0.1:${sv.port}` };
  };
  const ended = (s: Storage, owner: Did) => new Promise<boolean>(res => { const off = s.onHoldingEnd(e => { if (e.owner === owner) { off(); res(e.file_removed); } }); });
  const usage = (name: string) => JSON.parse(readFileSync(join(dir, name, 'usage.json'), 'utf8')) as Record<string, number>;

  test('one owner\'s term has ended — the other still has the file; each has their own quota', async () => {
    const { s, sv, url } = open('st-two-expire');
    const { a, b } = owners();
    try {
      const bytes = new TextEncoder().encode('shared file: '.repeat(500));
      const longUntil = new Date(Date.now() + 86_400_000);
      const rb = await putBlob(url, b, s.did, bytes, longUntil);
      const gone = ended(s, a.did);
      const ra = await putBlob(url, a, s.did, bytes, new Date(Date.now() + 400));
      expect(ra.blob).toBe(rb.blob!);
      expect(Date.parse(ra.until)).toBeLessThan(Date.parse(rb.until));         // each has their own term in the receipt
      expect(usage('st-two-expire')).toEqual({ [a.did]: bytes.length, [b.did]: bytes.length });
      expect(await gone).toBe(false);                                           // a one-shot trigger at the end of a's term; the file is not erased
      expect(s.holding(a.did, rb.blob!)).toBeNull();
      expect(s.holding(b.did, rb.blob!)?.until).toBe(rb.until);
      expect(await getBlob(url, rb.blob!)).toEqual(bytes);
      expect(usage('st-two-expire')).toEqual({ [b.did]: bytes.length });
      // the last storage has ended — the file is erased
      const last = ended(s, b.did);
      expect(s.release(b.did, rb.blob!)).toBe(true);
      expect(await last).toBe(true);
      expect((await fetch(`${url}/blob/${rb.blob}`)).status).toBe(404);
    } finally { sv.stop(true); }
  });

  test('one owner released the storage — the other\'s remains; another owner\'s storage can be neither extended nor removed', async () => {
    const { s, sv, url } = open('st-two-release');
    const { a, b } = owners();
    try {
      const bytes = new TextEncoder().encode('contract: '.repeat(300));
      const ra = await putBlob(url, a, s.did, bytes, new Date(Date.now() + 2 * 86_400_000));
      const rb = await putBlob(url, b, s.did, bytes, new Date(Date.now() + 86_400_000));
      // a repeated upload by a with a distant deadline extends only a's storage
      const ra2 = await putBlob(url, a, s.did, bytes, new Date(Date.now() + 3 * 86_400_000));
      expect(Date.parse(ra2.until)).toBeGreaterThan(Date.parse(ra.until));
      expect(s.holding(b.did, rb.blob!)?.until).toBe(rb.until);
      // release is a signed storage.release message; the response is a receipt that a's storage has ended
      const rel = await releaseBlob(url, a, s.did, ra.blob!);
      expect(rel.released).toBe(true);
      expect(rel.until).toBe(rel.at);
      expect(storageReceiptErrors(rel, { storage: s.did, owner: a.did, blob: ra.blob! })).toEqual([]);
      expect(s.holding(a.did, ra.blob!)).toBeNull();
      expect(readFileSync(join(dir, 'st-two-release', 'releases.jsonl'), 'utf8')).toContain(a.did);   // the owner's request is evidence
      await expect(releaseBlob(url, a, s.did, ra.blob!)).rejects.toThrow(/not_found|has no storage/);   // its own is gone, and the other's is not its to release
      expect(s.release(a.did, ra.blob!)).toBe(false);
      expect(s.holding(b.did, rb.blob!)?.until).toBe(rb.until);
      expect(await getBlob(url, rb.blob!)).toEqual(bytes);
      await expect(putBlob(url, b, s.did, bytes, new Date(Date.now() - 1000))).rejects.toThrow(/until/);
    } finally { sv.stop(true); }
  });

  test('proofs of storage — each owner has their own deadlines; owner in a proof says whose storage it is', async () => {
    const { s, sv, url } = open('st-two-proofs');
    const { a, b } = owners();
    s.useBeacon(async at => ({ chain: 'test', height: 1, time: at, id: 'beacon-' + at }));
    try {
      const bytes = crypto.getRandomValues(new Uint8Array(20_000));
      const until = new Date(Date.now() + 86_400_000);
      const ca = new Date(Date.now() + 300), cb = new Date(Date.now() + 600);
      const got: PossessionProof[] = [];
      const both = new Promise<void>(res => { const off = s.onProof(p => { got.push(p); if (got.length === 2) { off(); res(); } }); });
      const ra = await putBlob(url, a, s.did, bytes, until, { checks: [ca] });
      await putBlob(url, b, s.did, bytes, until, { checks: [cb] });        // b's deadlines do not overwrite a's deadlines
      await both;
      expect(got.map(p => [p.owner, p.check])).toEqual([[a.did, ca.toISOString()], [b.did, cb.toISOString()]]);
      expect(s.proofs(ra.blob!, a.did).map(p => p.check)).toEqual([ca.toISOString()]);
      expect(s.proofs(ra.blob!, b.did).map(p => p.check)).toEqual([cb.toISOString()]);
      // proof deadlines later than the end of storage are not accepted
      await expect(putBlob(url, a, s.did, bytes, new Date(Date.now() + 60_000), { checks: [new Date(Date.now() + 120_000)] })).rejects.toThrow(/later/);
    } finally { sv.stop(true); }
  });
});
