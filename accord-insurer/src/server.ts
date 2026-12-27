import { serveParticipant } from 'accord-core';
import { Node } from '../../accord-node/src/index.ts';
import type { Insurer, InsurerOptions } from './insurer.ts';

/** Служба страховщика: котировки, согласие быть страховщиком, депозит покрытия при блокировке оплаты. */
export function startServer(ins: Insurer, port: number, hostname = '127.0.0.1', opts: InsurerOptions = {}) {
  const n = ins.node;
  const b = ins.behavior({}, opts);
  const srv = serveParticipant({ keys: n.keys, handlers: n.handlers(b), info: { role: 'insurer', name: n.config().name ?? 'Страховщик Accord' }, log: n.log, logFile: Node.paths(n.dir).log, port, hostname });
  const off = n.onEscrow(e => { void b.escrow?.(e); });
  return { ...srv, stop(force?: boolean) { off(); n.stopWatching(); srv.stop(force); } };
}
