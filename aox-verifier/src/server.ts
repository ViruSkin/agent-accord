import { serveParticipant } from 'aox-core';
import { Verifier } from './verifier.ts';

/** HTTP API и WebSocket: подписчики (индексаторы, магазины, агенты) получают отзывы паспортов сразу. */
export function startServer(v: Verifier, port: number, hostname = '127.0.0.1') {
  return serveParticipant({ keys: v.keys, handlers: v.handlers(), log: v.log, logFile: Verifier.paths(v.dir).log, port, hostname });
}
