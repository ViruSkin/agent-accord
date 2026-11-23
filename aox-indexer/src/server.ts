import { createMessageServer } from 'aox-core';
import type { Indexer } from './indexer.ts';

export function startServer(ix: Indexer, port: number, hostname = '127.0.0.1') {
  return Bun.serve({ port, hostname, fetch: createMessageServer(ix.keys, ix.handlers()) });
}
