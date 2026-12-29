import { watch } from 'node:fs';
import { serveParticipant } from 'accord-core';
import { Node } from '../../accord-node/src/index.ts';
import type { Arbiter } from './arbiter.ts';

/**
 * Arbiter service: quotes (promises to judge), receiving statements and evidence, the case stream.
 * The service learns of rulings made on the command line (another process) by a file system notification.
 */
export function startServer(a: Arbiter, port: number, hostname = '127.0.0.1') {
  const n = a.node;
  const srv = serveParticipant({ keys: n.keys, handlers: { ...n.handlers(a.behavior()), ...a.handlers() }, streams: a.streams(),
    info: { role: 'arbiter', name: n.config().name ?? 'Accord arbiter' }, log: n.log, logFile: Node.paths(n.dir).log, port, hostname });
  const w = watch(a.casesDir, (_e, name) => { if (name?.endsWith('.json')) a.emit(name.slice(0, -5).replace('-', ':')); });
  const b = a.behavior();
  const off = n.onEscrow(e => { void b.escrow?.(e); }, { replay: true });   // what happened while the service was off comes at startup
  a.resume();
  const told = a.introduce();
  return { ...srv, stop(force?: boolean) { w.close(); off(); told(); n.stopWatching(); srv.stop(force); } };
}
