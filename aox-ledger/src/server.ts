import { createMessageServer } from 'aox-core';
import type { Ledger } from './ledger.ts';

/** tickMs — как часто проверять сроки (выплаты по таймауту, возвраты). */
export function startServer(l: Ledger, port: number, hostname = '127.0.0.1', tickMs = 1000) {
  const server = Bun.serve({ port, hostname, fetch: createMessageServer(l.keys, l.handlers()) });
  const timer = setInterval(() => { try { l.tick(); } catch (e) { console.error('tick:', (e as Error).message); } }, tickMs);
  return { server, port: server.port, hostname: server.hostname, stop(force?: boolean) { clearInterval(timer); server.stop(force); } };
}
