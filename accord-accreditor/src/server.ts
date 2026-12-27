import { watch } from 'node:fs';
import { serveParticipant } from 'accord-core';
import { Accreditor } from './accreditor.ts';

/**
 * HTTP API и WebSocket: записи журнала аккредитаций — подписчикам сразу; решение по заявке —
 * верификатору сразу (accreditor.watch). Решения оператора из командной строки служба узнаёт
 * по уведомлению файловой системы.
 */
export function startServer(acc: Accreditor, port: number, hostname = '127.0.0.1') {
  const srv = serveParticipant({ keys: acc.keys, handlers: acc.handlers(), streams: acc.streams(), info: { role: 'accreditor', name: acc.policy.name ?? 'Аккредитор Accord' }, log: acc.log, logFile: Accreditor.paths(acc.dir).log, port, hostname });
  const w = watch(Accreditor.paths(acc.dir).apps, (_e, name) => { if (name?.endsWith('.json')) acc.emitApplication(name.slice(0, -5)); });
  return { ...srv, stop(force?: boolean) { w.close(); srv.stop(force); } };
}
