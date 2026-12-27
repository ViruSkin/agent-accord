import { watch } from 'node:fs';
import { serveParticipant } from 'accord-core';
import { Verifier } from './verifier.ts';

/**
 * HTTP API и WebSocket: отзывы паспортов — подписчикам журнала сразу; решение по заявке и сам
 * паспорт — заявителю сразу (verifier.watch). Решения оператора из командной строки (другой
 * процесс) служба узнаёт по уведомлению файловой системы, без опроса.
 */
export function startServer(v: Verifier, port: number, hostname = '127.0.0.1') {
  const srv = serveParticipant({ keys: v.keys, handlers: v.handlers(), streams: v.streams(), info: { role: 'verifier', name: v.policy.name ?? 'Верификатор Accord' }, log: v.log, logFile: Verifier.paths(v.dir).log, port, hostname });
  const w = watch(Verifier.paths(v.dir).apps, (_e, name) => { if (name?.endsWith('.json')) v.emitApplication(name.slice(0, -5)); });
  return { ...srv, stop(force?: boolean) { w.close(); srv.stop(force); } };
}
