import { serveParticipant } from 'aox-core';
import { Node } from '../../aox-node/src/index.ts';
import type { Insurer } from './insurer.ts';

/** Служба страховщика: котировки, согласие быть страховщиком, депозит покрытия при блокировке оплаты. */
export function startServer(ins: Insurer, port: number, hostname = '127.0.0.1') {
  const n = ins.node;
  const b = ins.behavior();
  const srv = serveParticipant({ keys: n.keys, handlers: n.handlers(b), info: { role: 'insurer', name: n.config().name ?? 'Страховщик AOX' }, log: n.log, logFile: Node.paths(n.dir).log, port, hostname });
  const off = n.onEscrow(u => { void b.escrow?.(u); });
  void n.watchLedgersOfDeals();
  return { ...srv, stop(force?: boolean) { off(); n.stopWatching(); srv.stop(force); } };
}
