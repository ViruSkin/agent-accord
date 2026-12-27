import { serveParticipant, type MessageHandler, type StreamHandler } from 'accord-core';
import { Node } from './node.ts';
import type { DealBehavior } from './deals.ts';

/**
 * behavior — поведение узла в сделках; extra — свои обработчики; streams — свои потоки. WebSocket — подписка на журнал узла.
 * Если узел подключён к сети Accord (node.connectChain), события его сделок приходят в behavior.escrow сразу.
 */
export function startServer(node: Node, port: number, hostname = '127.0.0.1', opts: { behavior?: DealBehavior; extra?: Record<string, MessageHandler>; streams?: Record<string, StreamHandler> } = {}) {
  const srv = serveParticipant({ keys: node.keys, handlers: { ...node.handlers(opts.behavior), ...(opts.extra ?? {}) }, streams: { ...node.streams(), ...(opts.streams ?? {}) }, info: { role: 'node', name: node.config().name ?? 'Узел Accord' }, log: node.log, logFile: Node.paths(node.dir).log, port, hostname });
  const off = opts.behavior?.escrow ? node.onEscrow(u => { Promise.resolve().then(() => opts.behavior!.escrow!(u)).catch(e => console.error(`сделка ${u.escrow}: ${(e as Error).message}`)); }, { replay: !!opts.behavior.replay }) : () => {};
  // после перезапуска узла — снова представиться индексаторам, они переподпишутся на журнал
  void node.reconnectIndexers();
  return { ...srv, stop(force?: boolean) { off(); node.stopWatching(); node.stopIndexers(); srv.stop(force); } };
}
