import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import {
  generateKeyPair, Log, MemoryLogStorage, createMessageServer, HttpChannel, request, createEnvelope, handleLogGet, issueCredential,
  selectDisclosures, verifyReceipt, schemaErrors, recordId, RT, MT_LOG_GET, MT_INDEXER_REGISTER, MT_INDEXER_RECEIPT,
  MT_INDEXER_SCHEMAS, MT_INDEXER_SCHEMA_LIST, type SchemaBody, type Receipt, type KeyPair, type SignedRecord,
  reportFork, isForkProof, MT_INDEXER_FORK, MT_INDEXER_FORK_ACCEPTED,
  signWarrant, removeByWarrant, fetchLog, RT_INDEXER_REMOVED,
} from 'accord-core';
import { serveParticipant, verifySearchResults, nextPageQuery, seamErrors, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS, type SearchQuery } from 'accord-core';
import { Indexer, startServer } from '../src/index.ts';

const dir = new URL('../.test-data/ix/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => { servers.forEach(s => s.stop(true)); rmSync(dir, { recursive: true, force: true }); });
const url = (s: { port: number | undefined }) => `http://127.0.0.1:${s.port}`;
const serveLog = (k: KeyPair, log: Log) => { const s = serveParticipant({ keys: k, handlers: { [MT_LOG_GET]: e => handleLogGet(k, log, e) }, log, port: 0 }); servers.push(s); return s; };

// Схема из выдуманной сферы: фреймворк не должен зависеть от торговли.
const schema: SchemaBody = { v: 0, name: 'workshop-demo', version: '1', record_types: {
  'demo.profile': { fields: { title: { type: 'string', required: true } } },
  'demo.item': { key: 'code', fields: { code: { type: 'string', required: true }, size: { type: 'integer', min: 1, filter: 'range' } } },
} };

// аккредитор и верификатор — на accord-core
const state = generateKeyPair(), verifier = generateKeyPair();
const stateLog = await Log.open(state, new MemoryLogStorage());
const verLog = await Log.open(verifier, new MemoryLogStorage());
const verSrv = serveLog(verifier, verLog);
await stateLog.append({ type: RT.accreditation, body: { verifier: verifier.did, kinds: ['organization'], url: url(verSrv),
  valid_from: new Date(Date.now() - 3600_000).toISOString(), valid_until: new Date(Date.now() + 365 * 86_400_000).toISOString(), deposit: null } });
const stateSrv = serveLog(state, stateLog);

const ix = await Indexer.init(dir, [schema], { accreditors: { [state.did]: url(stateSrv) }, required_claims: ['organization', 'legal_name'] });
const ixSrv = await startServer(ix, 0); servers.push(ixSrv);
const ixCh = new HttpChannel(url(ixSrv));
const schemaId = (await ix.schemas())[0]!.id;

async function makeNode() {
  const k = generateKeyPair();
  const log = await Log.open(k, new MemoryLogStorage());
  const srv = serveLog(k, log);
  const { credential, disclosures } = issueCredential(verifier, { subject: k.did, kind: 'organization', ttlMs: 30 * 86_400_000,
    claims: { organization: true, legal_name: 'Мастерская-пример', registration_number: '0000' } });
  return { k, log, srv, credential, disclosures };
}
const register = (n: Awaited<ReturnType<typeof makeNode>>, names = ['organization', 'legal_name']) =>
  request(ixCh, n.k, createEnvelope(n.k, { to: ix.did, type: MT_INDEXER_REGISTER,
    body: { url: url(n.srv), credential: n.credential, disclosures: selectDisclosures(n.disclosures, names) } as never }), MT_INDEXER_RECEIPT);

describe('индексатор', () => {
  test('пример схемы товаров корректен', () => {
    expect(schemaErrors(JSON.parse(readFileSync(new URL('../examples/goods-indexer/schema.json', import.meta.url), 'utf8')))).toEqual([]);
  });

  test('схемы отдаются по запросу', async () => {
    const k = generateKeyPair();
    const r = await request(ixCh, k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_SCHEMAS, body: null }), MT_INDEXER_SCHEMA_LIST);
    const list = (r.body as unknown as { schemas: SignedRecord[] }).schemas;
    expect(list.length).toBe(1);
    expect((await ix.schemas())[0]!.id).toBe(schemaId);
  });

  test('регистрация с паспортом: журнал забран, записи проверены по схеме, выдана квитанция', async () => {
    const n = await makeNode();
    await n.log.append({ type: 'demo.profile', schema: schemaId, body: { title: 'Мастерская' } });
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'A', size: 3 } });
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'B', size: 0 } });          // не по схеме
    await n.log.append({ type: 'demo.note', body: { text: 'без схемы — не для индексатора' } });
    await n.log.append({ type: 'demo.item', schema: schemaId, visibility: 'private', body: { code: 'C', size: 1 } });
    const res = await register(n);
    const rc = verifyReceipt(res.body);
    expect(rc.ok).toBe(true);
    const r = res.body as unknown as Receipt;
    expect(r.seq).toBe(4);
    expect(r.accepted.length).toBe(2);
    expect(r.rejected.length).toBe(1);
    expect(r.rejected[0]!.errors.join()).toMatch(/size/);
    expect(ix.participant(n.k.did)?.claims).toEqual({ organization: true, legal_name: 'Мастерская-пример' });
  });

  test('обновление по ключу: действует последняя запись', async () => {
    const n = await makeNode();
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'X', size: 1 } });
    await register(n);
    // индексатор подписан на журнал узла: новые записи приходят сами, квитанция — в момент приёма
    const got = new Promise<Receipt>(res => { const off = ix.onReceipt(r => { if (r.author === n.k.did && r.seq === 2) { off(); res(r); } }); });
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'X', size: 2 } });
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'Y', size: 5 } });
    const accepted = (await got).accepted.length;
    expect(accepted).toBeGreaterThanOrEqual(1);
    await new Promise<void>(res => { if (ix.copies(n.k.did).length === 3) res(); else { const off = ix.onReceipt(() => { if (ix.copies(n.k.did).length === 3) { off(); res(); } }); } });
    const cur = ix.current(n.k.did).map(c => c.record.body);
    expect(cur).toEqual([{ code: 'X', size: 2 }, { code: 'Y', size: 5 }]);
    expect(ix.copies(n.k.did).length).toBe(3);
  });

  test('без нужных утверждений или с отозванным паспортом — отказ', async () => {
    const n = await makeNode();
    await n.log.append({ type: 'demo.profile', schema: schemaId, body: { title: 'x' } });
    await expect(register(n, ['organization'])).rejects.toThrow(/legal_name/);
    await verLog.append({ type: RT.credentialRevoke, body: { credential: n.credential.id, reason: 'test' } });
    await expect(register(n)).rejects.toThrow(/отозван/);
  });

  test('паспорт от неаккредитованного верификатора — отказ', async () => {
    const n = await makeNode();
    const rogue = generateKeyPair();
    n.credential = issueCredential(rogue, { subject: n.k.did, kind: 'organization', ttlMs: 86_400_000, claims: { organization: true, legal_name: 'x' } }).credential;
    await expect(register(n)).rejects.toThrow(/аккредитован/);
  });

  test('подмена истории узлом обнаруживается', async () => {
    const n = await makeNode();
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'Z', size: 1 } });
    await register(n);
    // узел «переписал» журнал: новый журнал с тем же ключом
    const forged = await Log.open(n.k, new MemoryLogStorage());
    await forged.append({ type: 'demo.item', schema: schemaId, body: { code: 'Z', size: 9 } });
    await forged.append({ type: 'demo.item', schema: schemaId, body: { code: 'W', size: 9 } });
    n.srv.stop(true);
    const srv2 = Bun.serve({ port: n.srv.port!, fetch: createMessageServer(n.k, { [MT_LOG_GET]: e => handleLogGet(n.k, forged, e) }) });
    servers.push(srv2);
    await expect(register(n)).rejects.toThrow(/chain_mismatch/);
    expect((await ix.search({ v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 9, max: 9 }] })).response.items.length).toBe(0);
    // индексатор сам нашёл доказательство: его копия записи seq 0 и новая запись seq 0 — обе подписаны автором
    const f = ix.fork(n.k.did)!;
    expect(f.seq).toBe(0);
    expect(isForkProof(f)).toBe(true);
    // в поиске вместо записей автора — доказательство; повторная регистрация — отказ
    const r = await ix.search({ v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 1, max: 1 }] });
    expect(r.response.items.some(x => x.author === n.k.did)).toBe(false);
    expect(r.forks?.map(x => x.author)).toEqual([n.k.did]);
    await expect(register(n)).rejects.toThrow(/развилка/);
  });

  test('развилку присылает кто угодно: индексатор проверяет сам; подделку не принимает', async () => {
    const n = await makeNode();
    const a = await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'Q', size: 3 } });
    await register(n);
    // автор показал кому-то другую запись на том же месте; тот, кто её видел, шлёт пару индексатору
    const other = await (await Log.open(n.k, new MemoryLogStorage())).append({ type: 'demo.item', schema: schemaId, body: { code: 'Q', size: 4 } });
    const witness = generateKeyPair();
    const bad = { author: n.k.did, seq: 0, records: [a, { ...other, body: { code: 'Q', size: 5 } }] };
    await expect(request(ixCh, witness, createEnvelope(witness, { to: ix.did, type: MT_INDEXER_FORK, body: bad as never }), MT_INDEXER_FORK_ACCEPTED)).rejects.toThrow(/не доказательство/);
    expect(ix.fork(n.k.did)).toBeNull();
    await reportFork(ixCh, witness, ix.did, { author: n.k.did, seq: 0, records: [a, other] });
    expect(ix.fork(n.k.did)?.seq).toBe(0);
    const r = await ix.search({ v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 3, max: 3 }] });
    expect(r.response.items.some(x => x.author === n.k.did)).toBe(false);
    expect(r.forks?.map(x => x.author)).toContain(n.k.did);
  });
});

describe('поиск', () => {
  const search = async (q: SearchQuery) => {
    const k = generateKeyPair();
    const res = await request(ixCh, k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_SEARCH, body: q as never }), MT_INDEXER_RESULTS);
    const v = verifySearchResults(res.body, { indexer: ix.did, query: q, schema });
    if (!v.ok) throw new Error(v.errors.join('; '));
    return v;
  };

  test('полная выдача по фильтру, текущие версии объектов, постранично', async () => {
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 2 }], limit: 2 };
    const all = await search({ ...q, limit: 200 });
    // X обновлён до size 2 — в выдаче только текущая версия; старая size 1 не попадает
    const bodies = all.hits.map(h => h.record.body as { code: string; size: number });
    expect(bodies.every(b => b.size >= 2)).toBe(true);
    expect(bodies.filter(b => b.code === 'X').length).toBe(1);
    const p1 = await search(q);
    expect(p1.response.total).toBe(all.response.total);
    expect(p1.hits.length).toBe(Math.min(2, all.response.total));
    expect(p1.response.authors[p1.hits[0]!.author]?.claims.legal_name).toBe('Мастерская-пример');
  });

  test('порядок по полю: страницы подряд, ключ каждой строки сходится с записью', async () => {
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 1 }], sort: [{ path: 'size', dir: 'desc' }], limit: 1 };
    const all = await search({ ...q, limit: 200 });
    const sizes = all.hits.map(h => (h.record.body as { size: number }).size);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    const p1 = await search(q), q2 = nextPageQuery(q, p1.response)!, p2 = await search(q2);
    expect(seamErrors(q, p1.response, q2, p2.response)).toEqual([]);
    expect(p1.hits[0]!.id).toBe(all.hits[0]!.id);
  });

  test('неверный запрос — ошибка', async () => {
    const k = generateKeyPair();
    await expect(request(ixCh, k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_SEARCH, body: { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'code', op: 'eq', value: 'X' }] } as never }))).rejects.toThrow(/bad_request/);
  });
});

describe('отзыв паспорта приходит по WebSocket', () => {
  test('верификатор отозвал паспорт — участник сразу пропадает из поиска', async () => {
    const n = await makeNode();
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'R', size: 7 } });
    await register(n);
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 7, max: 7 }] };
    const found = async () => (await ix.search(q)).response.items.filter(i => i.author === n.k.did).length;
    expect(await found()).toBe(1);
    const revoked = new Promise<string>(res => { const off = ix.onRevoked((d, why) => { if (d === n.k.did) { off(); res(why); } }); });
    await verLog.append({ type: RT.credentialRevoke, body: { credential: n.credential.id, reason: 'test' } });
    expect(await revoked).toBe('паспорт отозван');
    expect(await found()).toBe(0);
    await expect(register(n)).rejects.toThrow(/отозван/);
  });
});

describe('удаление по решению суда (spec 03, ADR 0062)', () => {
  test('ордер доверенного суда: запись пропадает из поиска и больше не принимается; исполнение видно в журнале индексатора', async () => {
    const court = generateKeyPair(), fake = generateKeyPair(), victim = generateKeyPair();
    const cdir = dir + 'court/';
    const cix = await Indexer.init(cdir, [schema], { accreditors: { [state.did]: url(stateSrv) }, required_claims: ['organization', 'legal_name'], courts: [court.did] });
    const csrv = await startServer(cix, 0); servers.push(csrv);
    const cu = url(csrv), cch = new HttpChannel(cu);
    const n = await makeNode();
    const bad = await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'Q', size: 9 } });
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'K', size: 9 } });
    await request(cch, n.k, createEnvelope(n.k, { to: cix.did, type: MT_INDEXER_REGISTER,
      body: { url: url(n.srv), credential: n.credential, disclosures: selectDisclosures(n.disclosures, ['organization', 'legal_name']) } as never }), MT_INDEXER_RECEIPT);
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 9, max: 9 }] };
    const codes = async () => (await cix.search(q)).records.filter(r => r.author === n.k.did).map(r => (r.body as { code: string }).code).sort();
    expect(await codes()).toEqual(['K', 'Q']);
    const id = recordId(bad);
    const scope = { remove: { records: [id], author: n.k.did } };
    // не суд индексатора, не этому индексатору, без записей — не исполняется
    await expect(removeByWarrant(cu, victim, cix.did, signWarrant(fake, { to: cix.did, scope, reason: 'просьба', ttlMs: 60_000 }), 'indexer')).rejects.toThrow(/суд/);
    await expect(removeByWarrant(cu, victim, cix.did, signWarrant(court, { to: ix.did, scope, reason: 'решение', ttlMs: 60_000 }), 'indexer')).rejects.toThrow(/не на удаление/);
    // ордер доставляет пострадавший: решает подпись суда
    const warrant = signWarrant(court, { to: cix.did, scope, reason: 'решение суда: клевета в карточке', ttlMs: 60_000 });
    const rec = await removeByWarrant(cu, victim, cix.did, warrant, 'indexer');
    expect(rec.type).toBe(RT_INDEXER_REMOVED);
    expect(await codes()).toEqual(['K']);
    expect(cix.copies(n.k.did).some(c => c.id === id)).toBe(false);
    // заново та же запись не принимается (повторная регистрация с начала журнала)
    const p = cix.participant(n.k.did)!;
    writeFileSync(cdir + 'participants/' + n.k.did.slice(n.k.did.lastIndexOf(':') + 1) + '.json', JSON.stringify({ ...p, head: null }));
    const again = await request(cch, n.k, createEnvelope(n.k, { to: cix.did, type: MT_INDEXER_REGISTER,
      body: { url: url(n.srv), credential: n.credential, disclosures: selectDisclosures(n.disclosures, ['organization', 'legal_name']) } as never }), MT_INDEXER_RECEIPT);
    expect((again.body as unknown as Receipt).rejected.find(x => x.id === id)?.errors.join()).toMatch(/суд/);
    expect(cix.copies(n.k.did).filter(c => c.id === id).length).toBe(0);
    // журнал индексатора: кто угодно видит, по какому ордеру и что удалено
    const { records } = await fetchLog(cch, victim, cix.did);
    expect(records.filter(x => x.type === RT_INDEXER_REMOVED).map(x => (x.body as { warrant: { sig: string } }).warrant.sig)).toEqual([warrant.sig]);
  });
});
