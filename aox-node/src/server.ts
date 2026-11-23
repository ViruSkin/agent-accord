import { createMessageServer, type MessageHandler } from 'aox-core';
import type { Node } from './node.ts';
import type { DealBehavior } from './deals.ts';

/** behavior — поведение конкретного узла в сделках; extra — свои обработчики сообщений. */
export function startServer(node: Node, port: number, hostname = '127.0.0.1', opts: { behavior?: DealBehavior; extra?: Record<string, MessageHandler> } = {}) {
  return Bun.serve({ port, hostname, fetch: createMessageServer(node.keys, { ...node.handlers(opts.behavior), ...(opts.extra ?? {}) }) });
}
