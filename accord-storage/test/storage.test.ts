// Хранилище (spec 13): зеркало журнала, закрытые записи, автор не на связи, подмена; файлы по отпечатку.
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

describe('зеркало журнала', () => {
  test('автор заводит зеркало; читатель получает новое через зеркало сразу; закрытого зеркало не видит', async () => {
    await log.append({ type: 'demo.price', body: { item: 'чай', price: 300 } });
    const r = await askMirror(new HttpChannel(stUrl), author, st.did, authorUrl);
    expect(r.author).toBe(author.did);
    await log.append({ type: RT_STORAGE, body: { mirrors: [{ did: st.did, url: stUrl }] } });
    const got: SignedRecord[] = [];
    let wake!: () => void; const arrived = new Promise<void>(res => { wake = res; });
    const sub = subscribeMirroredLog(stUrl, reader, st.did, author.did, { onRecords: rs => { got.push(...rs); if (got.some(x => (x.body as { item?: string }).item === 'кофе')) wake(); } });
    await sub.ready;
    await log.append({ type: 'demo.note', body: { text: 'секретная заметка' }, visibility: { to: [stranger.did] } });
    await log.append({ type: 'demo.price', body: { item: 'кофе', price: 400 } });
    await arrived;
    sub.close();
    expect(got.map(x => x.type)).toEqual(['demo.price', RT_STORAGE, 'demo.price']);     // закрытая — заглушкой, читателю не отдана
    const files = readdirSync(join(dir, 'st', 'mirrors')).map(f => readFileSync(join(dir, 'st', 'mirrors', f), 'utf8')).join('');
    expect(files).not.toContain('секретная');
    expect(mirrorsOf(got)).toEqual([{ did: st.did, url: stUrl }]);
  });

  test('автор не на связи — журнал читается из зеркала и проверяется подписями автора', async () => {
    authorSrv.stop(true);
    const r = await fetchLogAny(reader, author.did, { author: new HttpChannel(authorUrl), mirrors: [{ did: st.did, channel: ch }] });
    expect(r.from).toBe(st.did);
    expect(r.head?.seq).toBe(3);
    expect(r.records.map(x => x.seq)).toEqual([0, 1, 3]);
    expect((await checkStorage({ url: stUrl, keys: reader, storage: st.did, ch, author: author.did, atLeastSeq: 3 })).ok).toBe(true);
    expect((await checkStorage({ url: stUrl, keys: reader, storage: st.did, ch, author: author.did, atLeastSeq: 9 })).ok).toBe(false);
  });

  test('зеркало подменило запись — читатель видит', async () => {
    const f = join(dir, 'st', 'mirrors', readdirSync(join(dir, 'st', 'mirrors'))[0]!);
    const orig = readFileSync(f, 'utf8');
    writeFileSync(f, orig.replace('"price":300', '"price":1'));
    await expect(fetchMirroredLog(ch, reader, st.did, author.did)).rejects.toThrow(/не прошёл проверку/);
    writeFileSync(f, orig);
    // автор вернулся — зеркало снова подписано по его просьбе, новое доходит
    authorSrv = serveParticipant({ keys: author, log, handlers: { [MT_LOG_GET]: env => handleLogGet(author, log, env) }, port: authorSrv.port! });
    await askMirror(new HttpChannel(stUrl), author, st.did, authorUrl);
    // ждать по событию: подписка читателя на зеркало получит запись, как только её получит зеркало
    const head = (await fetchMirroredLog(ch, reader, st.did, author.did)).head!;
    let wake!: () => void; const arrived = new Promise<void>(res => { wake = res; });
    const sub = subscribeMirroredLog(stUrl, reader, st.did, author.did, { anchor: head, onRecords: rs => { if (rs.some(x => (x.body as { item?: string }).item === 'сахар')) wake(); } });
    await sub.ready;
    await log.append({ type: 'demo.price', body: { item: 'сахар', price: 90 } });
    await arrived;
    sub.close();
    expect((await fetchMirroredLog(ch, reader, st.did, author.did)).head?.seq).toBe(4);
  });

  test('без договора зеркало не заводится', async () => {
    await expect(askMirror(ch, stranger, st.did, authorUrl)).rejects.toThrow(/договора/);
  });
});

describe('срок зеркала', () => {
  test('ровно в until зеркало кончается: подписчик получает storage.log.closed, дальше — not_found; продление переносит срок', async () => {
    const a = generateKeyPair();
    const alog = await Log.open(a, new MemoryLogStorage());
    const asrv = serveParticipant({ keys: a, log: alog, handlers: { [MT_LOG_GET]: env => handleLogGet(a, alog, env) }, port: 0 });
    const aUrl = `http://127.0.0.1:${asrv.port}`;
    const s = Storage.init(dir + 'st-mirror-until', { owners: 'any' });
    const sv = s.serve({ port: 0 }), url = `http://127.0.0.1:${sv.port}`, c = new HttpChannel(url);
    try {
      await alog.append({ type: 'demo.price', body: { item: 'хлеб', price: 50 } });
      const r1 = await askMirror(c, a, s.did, aUrl, new Date(Date.now() + 600));
      // продление до конца первого срока: срок переносится, триггер — новый
      const r2 = await askMirror(c, a, s.did, aUrl, new Date(Date.now() + 1500));
      expect(Date.parse(r2.until)).toBeGreaterThan(Date.parse(r1.until));
      let ended!: (r: string) => void;
      const endedP = new Promise<string>(res => { ended = res; });
      const sub = subscribeMirroredLog(url, reader, s.did, a.did, { onRecords: () => {}, onEnded: r => ended(r) });
      await sub.ready;
      await Bun.sleep(Date.parse(r1.until) - Date.now() + 200);
      expect((await fetchMirroredLog(c, reader, s.did, a.did)).head?.seq).toBe(0);      // первый срок прошёл, зеркало живо
      expect(await endedP).toBe('expired');
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(r2.until));
      await expect(fetchMirroredLog(c, reader, s.did, a.did)).rejects.toThrow(/not_found|нет/);
      expect(readdirSync(join(dir, 'st-mirror-until', 'mirrors'))).toEqual([]);
      await expect(askMirror(c, a, s.did, aUrl, new Date(Date.now() - 1000))).rejects.toThrow(/until/);
    } finally { sv.stop(true); asrv.stop(true); }
  });
});

describe('продление зеркала автором', () => {
  test('keepMirror продлевает до конца срока; остановили — зеркало кончается в свой срок', async () => {
    const a = generateKeyPair();
    const alog = await Log.open(a, new MemoryLogStorage());
    const asrv = serveParticipant({ keys: a, log: alog, handlers: { [MT_LOG_GET]: env => handleLogGet(a, alog, env) }, port: 0 });
    const aUrl = `http://127.0.0.1:${asrv.port}`;
    const s = Storage.init(dir + 'st-mirror-keep', { owners: 'any', term_ms: 1200 });   // предел хранилища — 1,2 с
    const sv = s.serve({ port: 0 }), url = `http://127.0.0.1:${sv.port}`, c = new HttpChannel(url);
    try {
      await alog.append({ type: 'demo.price', body: { item: 'соль', price: 20 } });
      const r = await askMirror(c, a, s.did, aUrl);
      const renewed: string[] = [];
      let third!: () => void; const thirdP = new Promise<void>(res => { third = res; });
      const keeper = keepMirror(c, a, s.did, aUrl, r, { onReceipt: x => { renewed.push(x.until); if (renewed.length === 3) third(); } });
      await thirdP;                                                            // три продления — зеркало пережило три своих срока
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

describe('закрытые записи у зеркала', () => {
  test('адресат читает закрытую запись из зеркала, пока автор не на связи; зеркало не знает ни содержимого, ни адресата', async () => {
    // автор снова на связи (предыдущий тест): копии уже сделанных закрытых записей — сразу, новых — в момент записи
    const sync = mirrorClosedRecords(log, author, () => [{ did: st.did, channel: ch }]);
    await sync.ready;
    // адресат подписан на зеркало: новая закрытая запись приходит ему открытой (заглушка, затем копия)
    const got: SignedRecord[] = [];
    let wake!: () => void; const arrived = new Promise<void>(res => { wake = res; });
    const sub = subscribeMirroredLog(stUrl, stranger, st.did, author.did, { onRecords: rs => { got.push(...rs); if (got.some(x => (x.body as { text?: string }).text === 'вторая')) wake(); } });
    await sub.ready;
    await log.append({ type: 'demo.note', body: { text: 'вторая' }, visibility: { to: [stranger.did] } });
    await arrived;
    sub.close();
    sync.stop();
    expect(got.filter(x => x.type === 'demo.note').map(x => (x.body as { text: string }).text)).toEqual(['секретная заметка', 'вторая']);
    // автор ушёл со связи: адресат — из зеркала, посторонний — только заглушки
    authorSrv.stop(true);
    const mine = await fetchLogAny(stranger, author.did, { author: new HttpChannel(authorUrl), mirrors: [{ did: st.did, channel: ch }] });
    expect(mine.from).toBe(st.did);
    expect(mine.records.filter(x => x.type === 'demo.note')).toHaveLength(2);
    const other = await fetchMirroredLog(ch, reader, st.did, author.did);
    expect(other.records.some(x => x.type === 'demo.note')).toBe(false);
    const files = readdirSync(join(dir, 'st', 'sealed')).map(f => readFileSync(join(dir, 'st', 'sealed', f), 'utf8')).join('');
    expect(files).not.toContain('секретная');
    expect(files).not.toContain(stranger.did);                                   // адресаты скрыты
  });

  test('подсунуть запись под чужое место нельзя: зеркало не примет, читатель не поверит', async () => {
    const pub = (await log.list()).find(x => x.visibility === 'public')!;
    const fake = { seq: pub.seq, id: 'x'.repeat(10), sealed: await seal({ any: 1 }, [stranger.did], { hideRecipients: true }) };
    await expect(request(ch, author, createEnvelope(author, { to: st.did, type: MT_STORAGE_SEALED, body: { copies: [fake] } as unknown as Json }), MT_STORAGE_SEALED_STORED)).rejects.toThrow(/другая запись/);
    await expect(request(ch, stranger, createEnvelope(stranger, { to: st.did, type: MT_STORAGE_SEALED, body: { copies: [] } }), MT_STORAGE_SEALED_STORED)).rejects.toThrow(/storage.mirror/);
  });
});

describe('файлы', () => {
  test('загрузка с квитанцией, раздача с вечным кэшем, подмена видна', async () => {
    const bytes = new TextEncoder().encode('фото товара: '.repeat(1000));
    const r = await putBlob(stUrl, author, st.did, bytes, new Date(Date.now() + 86_400_000));
    expect(r.blob).toBe(blobId(bytes));
    expect(await getBlob(stUrl, r.blob!)).toEqual(bytes);
    const res = await fetch(new URL('/blob/' + r.blob, stUrl));
    expect(res.headers.get('cache-control')).toContain('immutable');
    await expect(putBlob(stUrl, stranger, st.did, bytes, new Date())).rejects.toThrow(/договора/);
    writeFileSync(join(dir, 'st', 'blobs', r.blob!.slice(7)), new TextEncoder().encode('подмена'));
    await expect(getBlob(stUrl, r.blob!)).rejects.toThrow(/не совпадает/);
  });
});

describe('один файл — несколько владельцев (хранение по паре владелец, файл)', () => {
  const owners = () => { const a = generateKeyPair(), b = generateKeyPair(); return { a, b }; };
  const open = (name: string) => {
    const s = Storage.init(dir + name, { owners: 'any' });
    const sv = s.serve({ port: 0 });
    return { s, sv, url: `http://127.0.0.1:${sv.port}` };
  };
  const ended = (s: Storage, owner: Did) => new Promise<boolean>(res => { const off = s.onHoldingEnd(e => { if (e.owner === owner) { off(); res(e.file_removed); } }); });
  const usage = (name: string) => JSON.parse(readFileSync(join(dir, name, 'usage.json'), 'utf8')) as Record<string, number>;

  test('у одного кончился срок — у другого файл остаётся; квота у каждого своя', async () => {
    const { s, sv, url } = open('st-two-expire');
    const { a, b } = owners();
    try {
      const bytes = new TextEncoder().encode('общий файл: '.repeat(500));
      const longUntil = new Date(Date.now() + 86_400_000);
      const rb = await putBlob(url, b, s.did, bytes, longUntil);
      const gone = ended(s, a.did);
      const ra = await putBlob(url, a, s.did, bytes, new Date(Date.now() + 400));
      expect(ra.blob).toBe(rb.blob!);
      expect(Date.parse(ra.until)).toBeLessThan(Date.parse(rb.until));         // у каждого свой срок в квитанции
      expect(usage('st-two-expire')).toEqual({ [a.did]: bytes.length, [b.did]: bytes.length });
      expect(await gone).toBe(false);                                           // разовый триггер на конец срока a; файл не стёрт
      expect(s.holding(a.did, rb.blob!)).toBeNull();
      expect(s.holding(b.did, rb.blob!)?.until).toBe(rb.until);
      expect(await getBlob(url, rb.blob!)).toEqual(bytes);
      expect(usage('st-two-expire')).toEqual({ [b.did]: bytes.length });
      // кончилось последнее хранение — файл стёрт
      const last = ended(s, b.did);
      expect(s.release(b.did, rb.blob!)).toBe(true);
      expect(await last).toBe(true);
      expect((await fetch(`${url}/blob/${rb.blob}`)).status).toBe(404);
    } finally { sv.stop(true); }
  });

  test('один отказался от хранения — у другого остаётся; чужое хранение не продлить и не удалить', async () => {
    const { s, sv, url } = open('st-two-release');
    const { a, b } = owners();
    try {
      const bytes = new TextEncoder().encode('договор: '.repeat(300));
      const ra = await putBlob(url, a, s.did, bytes, new Date(Date.now() + 2 * 86_400_000));
      const rb = await putBlob(url, b, s.did, bytes, new Date(Date.now() + 86_400_000));
      // повторная загрузка a с дальним сроком продлевает только хранение a
      const ra2 = await putBlob(url, a, s.did, bytes, new Date(Date.now() + 3 * 86_400_000));
      expect(Date.parse(ra2.until)).toBeGreaterThan(Date.parse(ra.until));
      expect(s.holding(b.did, rb.blob!)?.until).toBe(rb.until);
      // отказ — подписанным сообщением storage.release; ответ — квитанция об окончании хранения a
      const rel = await releaseBlob(url, a, s.did, ra.blob!);
      expect(rel.released).toBe(true);
      expect(rel.until).toBe(rel.at);
      expect(storageReceiptErrors(rel, { storage: s.did, owner: a.did, blob: ra.blob! })).toEqual([]);
      expect(s.holding(a.did, ra.blob!)).toBeNull();
      expect(readFileSync(join(dir, 'st-two-release', 'releases.jsonl'), 'utf8')).toContain(a.did);   // запрос владельца — доказательство
      await expect(releaseBlob(url, a, s.did, ra.blob!)).rejects.toThrow(/not_found|нет хранения/);   // своего больше нет, чужое — не его
      expect(s.release(a.did, ra.blob!)).toBe(false);
      expect(s.holding(b.did, rb.blob!)?.until).toBe(rb.until);
      expect(await getBlob(url, rb.blob!)).toEqual(bytes);
      await expect(putBlob(url, b, s.did, bytes, new Date(Date.now() - 1000))).rejects.toThrow(/until/);
    } finally { sv.stop(true); }
  });

  test('доказательства хранения — у каждого владельца свои сроки; owner в доказательстве — чьё хранение', async () => {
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
      await putBlob(url, b, s.did, bytes, until, { checks: [cb] });        // сроки b не затирают сроки a
      await both;
      expect(got.map(p => [p.owner, p.check])).toEqual([[a.did, ca.toISOString()], [b.did, cb.toISOString()]]);
      expect(s.proofs(ra.blob!, a.did).map(p => p.check)).toEqual([ca.toISOString()]);
      expect(s.proofs(ra.blob!, b.did).map(p => p.check)).toEqual([cb.toISOString()]);
      // сроки доказательств позже конца хранения не принимаются
      await expect(putBlob(url, a, s.did, bytes, new Date(Date.now() + 60_000), { checks: [new Date(Date.now() + 120_000)] })).rejects.toThrow(/позже/);
    } finally { sv.stop(true); }
  });
});
