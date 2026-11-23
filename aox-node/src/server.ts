import { createMessageServer, type MessageHandler } from 'aox-core';
import type { Node } from './node.ts';

/** extra — дополнительные обработчики конкретного узла (магазина, службы доставки…). */
export function startServer(node: Node, port: number, hostname = '127.0.0.1', extra: Record<string, MessageHandler> = {}) {
  return Bun.serve({ port, hostname, fetch: createMessageServer(node.keys, { ...node.handlers(), ...extra }) });
}
