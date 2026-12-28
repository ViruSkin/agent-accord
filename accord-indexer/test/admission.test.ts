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

// an invented sphere: a workshop posts works and notes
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
await useAdmission(ix, rules);                                          // the same rules are not published a second time
const ixSrv = await startServer(ix, 0); servers.push(ixSrv);
const ixCh = new HttpChannel(url(ixSrv));
const schemaId = (await ix.schemas())[0]!.id;

/** An organization's account; the same registration number means the same organization. */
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

describe('admission rules (spec 03 §Admission rules)', () => {
  test('the rules are published in the indexer\'s journal and served on request', async () => {
    expect((await ix.log.list()).filter(r => r.type === RT_ADMISSION).length).toBe(1);
    const k = generateKeyPair();
    const r = await request(ixCh, k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_ADMISSION, body: null }), MT_INDEXER_ADMISSION_RULES);
    expect((r.body as unknown as { rules: AdmissionRules[] }).rules).toEqual(rules);
  });

  test('the limit is per organization, not per account: a second account of the same organization hits the same limit; an update is not a new record', async () => {
    const a = await account('R-1');
    await a.put('demo.work', { code: 'w1', thing: 'table' });
    await a.put('demo.work', { code: 'w2', thing: 'chair' });
    await a.put('demo.work', { code: 'w1', thing: 'desk' });            // update of w1
    const ra = await a.register();
    expect(ra.accepted.length).toBe(3);
    const b = await account('R-1');
    await b.put('demo.work', { code: 'w3', thing: 'shelf' });
    const rb = await b.register();
    expect(rb.accepted.length).toBe(0);
    expect(errs(rb)).toMatch(/at most 2 active/);
  });

  test('one active record with the same field value per organization', async () => {
    const c = await account('R-2');
    await c.put('demo.work', { code: 'w1', thing: 'lamp' });
    await c.put('demo.work', { code: 'w2', thing: 'lamp' });
    const r = await c.register();
    expect(r.accepted.length).toBe(1);
    expect(errs(r)).toMatch(/the same thing/);
  });

  test('new records per hour per organization — across all its accounts', async () => {
    const d1 = await account('R-3'), d2 = await account('R-3');
    await d1.put('demo.note', { code: 'n1' });
    await d1.put('demo.note', { code: 'n2' });
    expect((await d1.register()).accepted.length).toBe(2);
    await d2.put('demo.note', { code: 'n3' });
    const r = await d2.register();
    expect(r.accepted.length).toBe(0);
    expect(errs(r)).toMatch(/at most 2 new demo\.note records per hour/);
  });
});
