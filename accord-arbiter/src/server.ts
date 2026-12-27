import { watch } from 'node:fs';
import { serveParticipant } from 'accord-core';
import { Node } from '../../accord-node/src/index.ts';
import type { Arbiter } from './arbiter.ts';

/**
 * Служба арбитра: сделки (согласие быть арбитром), приём заявлений и доказательств, поток дела.
 * Решения из командной строки (другой процесс) служба узнаёт по уведомлению файловой системы.
 */
export function startServer(a: Arbiter, port: number, hostname = '127.0.0.1') {
  const n = a.node;
  const srv = serveParticipant({ keys: n.keys, handlers: { ...n.handlers(a.behavior()), ...a.handlers() }, streams: a.streams(),
    info: { role: 'arbiter', name: n.config().name ?? 'Арбитр Accord' }, log: n.log, logFile: Node.paths(n.dir).log, port, hostname });
  const w = watch(a.casesDir, (_e, name) => { if (name?.endsWith('.json')) a.emit(name.slice(0, -5).replace('-', ':')); });
  const b = a.behavior();
  const off = n.onEscrow(e => { void b.escrow?.(e); });
  return { ...srv, stop(force?: boolean) { w.close(); off(); n.stopWatching(); srv.stop(force); } };
}
