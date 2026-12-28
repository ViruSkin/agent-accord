// Common harness for the review tests: accreditor, verifier, participant nodes (the invented sphere 'workshop').
import { rmSync } from 'node:fs';
import {
  generateKeyPair, Log, MemoryLogStorage, handleLogGet, issueCredential, selectDisclosures, serveParticipant, RT, MT_LOG_GET,
  type SchemaBody, type KeyPair,
} from 'accord-core';
import { Indexer, type IndexerConfig } from '../src/index.ts';

export const url = (s: { port: number | undefined }) => `http://127.0.0.1:${s.port}`;

export const schema: SchemaBody = { v: 0, name: 'workshop-revision', version: '1', record_types: {
  'demo.item': { key: 'code', fields: { code: { type: 'string', required: true }, size: { type: 'integer', min: 1, filter: 'range' }, deal: { type: 'string' } } },
} };

export async function world(name: string) {
  const dir = new URL(`../.test-data/${name}/`, import.meta.url).pathname;
  rmSync(dir, { recursive: true, force: true });
  const servers: { stop(force?: boolean): void }[] = [];
  const serveLog = (k: KeyPair, log: Log, port = 0) => { const s = serveParticipant({ keys: k, handlers: { [MT_LOG_GET]: e => handleLogGet(k, log, e) }, log, port }); servers.push(s); return s; };
  const state = generateKeyPair(), verifier = generateKeyPair();
  const stateLog = await Log.open(state, new MemoryLogStorage());
  const verLog = await Log.open(verifier, new MemoryLogStorage());
  const verSrv = serveLog(verifier, verLog);
  await stateLog.append({ type: RT.accreditation, body: { verifier: verifier.did, kinds: ['organization'], url: url(verSrv),
    valid_from: new Date(Date.now() - 3600_000).toISOString(), valid_until: new Date(Date.now() + 365 * 86_400_000).toISOString(), deposit: null } });
  const stateSrv = serveLog(state, stateLog);
  const indexer = async (sub: string, config: Partial<IndexerConfig> = {}) =>
    Indexer.init(dir + sub + '/', [schema], { accreditors: { [state.did]: url(stateSrv) }, required_claims: ['organization', 'registration_number'], ...config });
  async function node(reg = '0000') {
    const k = generateKeyPair();
    const log = await Log.open(k, new MemoryLogStorage());
    const srv = serveLog(k, log);
    const { credential, disclosures } = issueCredential(verifier, { subject: k.did, kind: 'organization', ttlMs: 30 * 86_400_000,
      claims: { organization: true, registration_number: reg } });
    const body = { url: url(srv), credential, disclosures: selectDisclosures(disclosures, ['organization', 'registration_number']) };
    return { k, log, srv, credential, body };
  }
  return { dir, servers, serveLog, state, stateLog, stateSrv, verifier, verLog, indexer, node,
    done: () => { servers.forEach(s => s.stop(true)); rmSync(dir, { recursive: true, force: true }); } };
}
