// Хранилище (spec 13): зеркало журнала, закрытые записи, автор не на связи, подмена; файлы по отпечатку.
import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair, Log, MemoryLogStorage, serveParticipant, handleLogGet, MT_LOG_GET, HttpChannel, askMirror, fetchMirroredLog, fetchLogAny, subscribeMirroredLog,
  putBlob, getBlob, blobId, checkStorage, RT_STORAGE, mirrorsOf, mirrorClosedRecords, request, createEnvelope, seal, MT_STORAGE_SEALED, MT_STORAGE_SEALED_STORED, type SignedRecord, type Json } from 'aox-core';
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
