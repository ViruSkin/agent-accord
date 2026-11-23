import { createMessageServer } from 'aox-core';
import type { Indexer } from './indexer.ts';

/** recheckMs — как часто перепроверять паспорта участников (0 — не перепроверять). */
export function startServer(ix: Indexer, port: number, hostname = '127.0.0.1', recheckMs = 60_000) {
  const server = Bun.serve({ port, hostname, fetch: createMessageServer(ix.keys, ix.handlers()) });
  const timer = recheckMs > 0 ? setInterval(() => { ix.recheckCredentials().catch(e => console.error('recheck:', (e as Error).message)); }, recheckMs) : null;
  return { server, port: server.port, hostname: server.hostname, stop(force?: boolean) { if (timer) clearInterval(timer); server.stop(force); } };
}
