import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import {
  generateKeyPair, Log, MemoryLogStorage, HttpChannel, request, createEnvelope, handleLogGet, issueCredential, selectDisclosures,
  serveParticipant, RT, MT_LOG_GET, MT_INDEXER_REGISTER, MT_INDEXER_RECEIPT, type SchemaBody, type Receipt, type KeyPair,
} from 'accord-core';
import { Indexer, startServer, useAdmission, MT_INDEXER_ADMISSION, MT_INDEXER_ADMISSION_RULES, RT_ADMISSION, type AdmissionRules } from '../src/index.ts';

const dir = new URL('../.test-data/admission/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => { servers.forEach(s => s.stop(true)); rmSync(dir, { recursive: true, force: true }); });
const url = (s: { port: number | undefined }) => `http://127.0.0.1:${s.port}`;
const serveLog = (k: KeyPair, log: Log) => { const s = serveParticipant({ keys: k, handlers: { [MT_LOG_GET]: e => handleLogGet(k, log, e) }, log, port: 0 }); servers.push(s); return s; };

// выдуманная сфера: мастерская выставляет работы и заметки
const schema: SchemaBody = { v: 0, name: 'workshop-admission', version: '1', record_types: {
  'demo.work': { key: 'code', fields: { code: { type: 'string', required: true }, thing: { type: 'string' } } },
  'demo.note': { key: 'code', fields: { code: { type: 'string', required: true } } },
} };
const rules: AdmissionRules[] = [
  { type: 'demo.work', who: ['organization'], anchor: 'demo', key: 'code', active: 2, unique: 'thing' },
  { type: 'demo.note', anchor: 'demo', key: 'code', per_hour: 2 },
];

const state = generateKeyPair(), verifier = generateKeyPair();
const stateLog = await Log.open(state, new MemoryLogStorage());
const verLog = await Log.open(verifier, new MemoryLogStorage());
const verSrv = serveLog(verifier, verLog);
await stateLog.append({ type: RT.accreditation, body: { verifier: verifier.did, kinds: ['organization'], url: url(verSrv),
  valid_from: new Date(Date.now() - 3600_000).toISOString(), valid_until: new Date(Date.now() + 365 * 86_400_000).toISOString(), deposit: null } });
const stateSrv = serveLog(state, stateLog);
const ix = await Indexer.init(dir, [schema], { accreditors: { [state.did]: url(stateSrv) }, required_claims: ['organization', 'registration_number'] });
await useAdmission(ix, rules);
await useAdmission(ix, rules);                                          // те же правила — второй раз не публикуются
const ixSrv = await startServer(ix, 0); servers.push(ixSrv);
const ixCh = new HttpChannel(url(ixSrv));
const schemaId = (await ix.schemas())[0]!.id;

/** Аккаунт организации; одинаковый регистрационный номер — та же организация. */
async function account(reg: string) {
  const k = generateKeyPair();
  const log = await Log.open(k, new MemoryLogStorage());
  const srv = serveLog(k, log);
  const { credential, disclosures } = issueCredential(verifier, { subject: k.did, kind: 'organization', ttlMs: 86_400_000,
    claims: { organization: true, registration_number: reg } });
  const register = async () => (await request(ixCh, k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_REGISTER,
    body: { url: url(srv), credential, disclosures: selectDisclosures(disclosures, ['organization', 'registration_number']) } as never }), MT_INDEXER_RECEIPT)).body as unknown as Receipt;
  return { k, log, register, put: (type: string, body: Record<string, string>) => log.append({ type, schema: schemaId, body }) };
}
const errs = (r: Receipt) => r.rejected.flatMap(x => x.errors).join(' ');

describe('правила приёма (spec 03 §Правила приёма)', () => {
  test('правила опубликованы в журнале индексатора и отдаются по запросу', async () => {
    expect((await ix.log.list()).filter(r => r.type === RT_ADMISSION).length).toBe(1);
    const k = generateKeyPair();
    const r = await request(ixCh, k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_ADMISSION, body: null }), MT_INDEXER_ADMISSION_RULES);
    expect((r.body as unknown as { rules: AdmissionRules[] }).rules).toEqual(rules);
  });

  test('лимит на организацию, а не на аккаунт: второй аккаунт той же организации упирается в тот же лимит; обновление — не новая запись', async () => {
    const a = await account('R-1');
    await a.put('demo.work', { code: 'w1', thing: 'table' });
    await a.put('demo.work', { code: 'w2', thing: 'chair' });
    await a.put('demo.work', { code: 'w1', thing: 'desk' });            // обновление w1
    const ra = await a.register();
    expect(ra.accepted.length).toBe(3);
    const b = await account('R-1');
    await b.put('demo.work', { code: 'w3', thing: 'shelf' });
    const rb = await b.register();
    expect(rb.accepted.length).toBe(0);
    expect(errs(rb)).toMatch(/не больше 2 действующих/);
  });

  test('одна действующая запись с тем же значением поля на организацию', async () => {
    const c = await account('R-2');
    await c.put('demo.work', { code: 'w1', thing: 'lamp' });
    await c.put('demo.work', { code: 'w2', thing: 'lamp' });
    const r = await c.register();
    expect(r.accepted.length).toBe(1);
    expect(errs(r)).toMatch(/тем же thing/);
  });

  test('новых записей в час на организацию — по всем её аккаунтам', async () => {
    const d1 = await account('R-3'), d2 = await account('R-3');
    await d1.put('demo.note', { code: 'n1' });
    await d1.put('demo.note', { code: 'n2' });
    expect((await d1.register()).accepted.length).toBe(2);
    await d2.put('demo.note', { code: 'n3' });
    const r = await d2.register();
    expect(r.accepted.length).toBe(0);
    expect(errs(r)).toMatch(/не больше 2 новых записей demo.note в час/);
  });
});
