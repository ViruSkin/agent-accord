import { createMessageServer } from 'aox-core';
import type { Verifier } from './verifier.ts';

export function startServer(v: Verifier, port: number, hostname = '127.0.0.1') {
  return Bun.serve({ port, hostname, fetch: createMessageServer(v.keys, v.handlers()) });
}
