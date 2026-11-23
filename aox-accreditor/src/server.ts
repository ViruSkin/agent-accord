import { serveParticipant } from 'aox-core';
import { Accreditor } from './accreditor.ts';

/** HTTP API и WebSocket: подписчики получают новые записи журнала аккредитации сразу. */
export function startServer(acc: Accreditor, port: number, hostname = '127.0.0.1') {
  return serveParticipant({ keys: acc.keys, handlers: acc.handlers(), log: acc.log, logFile: Accreditor.paths(acc.dir).log, port, hostname });
}
