import { createMessageServer } from 'aox-core';
import type { Accreditor } from './accreditor.ts';

export function startServer(acc: Accreditor, port: number, hostname = '127.0.0.1') {
  return Bun.serve({ port, hostname, fetch: createMessageServer(acc.keys, acc.handlers()) });
}
