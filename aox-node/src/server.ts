import { serveParticipant, type MessageHandler } from 'aox-core';
import { Node } from './node.ts';
import type { DealBehavior } from './deals.ts';

/**
 * behavior — поведение узла в сделках; extra — свои обработчики. WebSocket — подписка на журнал узла.
 * Узел подписан на леджеры своих сделок: изменения оплаты приходят в behavior.escrow сразу.
 */
export function startServer(node: Node, port: number, hostname = '127.0.0.1', opts: { behavior?: DealBehavior; extra?: Record<string, MessageHandler> } = {}) {
  const srv = serveParticipant({ keys: node.keys, handlers: { ...node.handlers(opts.behavior), ...(opts.extra ?? {}) }, info: { role: 'node', name: node.config().name ?? 'Узел AOX' }, log: node.log, logFile: Node.paths(node.dir).log, port, hostname });
  const off = opts.behavior?.escrow ? node.onEscrow(u => { void opts.behavior!.escrow!(u); }) : () => {};
  void node.watchLedgersOfDeals();
  // после перезапуска узла — снова представиться индексаторам, они переподпишутся на журнал
  void node.reconnectIndexers();
  return { ...srv, stop(force?: boolean) { off(); node.stopWatching(); node.stopIndexers(); srv.stop(force); } };
}
