import { serveParticipant, type MessageHandler } from 'aox-core';
import { Node } from './node.ts';
import type { DealBehavior } from './deals.ts';

/** behavior — поведение узла в сделках; extra — свои обработчики. WebSocket — подписка на журнал узла. */
export function startServer(node: Node, port: number, hostname = '127.0.0.1', opts: { behavior?: DealBehavior; extra?: Record<string, MessageHandler> } = {}) {
  return serveParticipant({ keys: node.keys, handlers: { ...node.handlers(opts.behavior), ...(opts.extra ?? {}) }, log: node.log, logFile: Node.paths(node.dir).log, port, hostname });
}
