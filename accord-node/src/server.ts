import { serveParticipant, type MessageHandler, type StreamHandler } from 'accord-core';
import { Node } from './node.ts';
import type { DealBehavior } from './deals.ts';

/**
 * behavior — the node's behavior in deals; extra — own handlers; streams — own streams. WebSocket — a subscription to the node's journal.
 * If the node is connected to the Accord network (node.connectChain), events of its deals come to behavior.escrow at once.
 */
export function startServer(node: Node, port: number, hostname = '127.0.0.1', opts: { behavior?: DealBehavior; extra?: Record<string, MessageHandler>; streams?: Record<string, StreamHandler> } = {}) {
  const srv = serveParticipant({ keys: node.keys, handlers: { ...node.handlers(opts.behavior), ...(opts.extra ?? {}) }, streams: { ...node.streams(), ...(opts.streams ?? {}) }, info: { role: 'node', name: node.config().name ?? 'Accord node' }, log: node.log, logFile: Node.paths(node.dir).log, port, hostname });
  const off = opts.behavior?.escrow ? node.onEscrow(u => { if (node.claims.get(u.escrow)) return; Promise.resolve().then(() => opts.behavior!.escrow!(u)).catch(e => console.error(`deal ${u.escrow}: ${(e as Error).message}`)); }, { replay: !!opts.behavior.replay }) : () => {};
  // a claim must be noticed whatever service this is: silence loses it (ADR 0138, 0140)
  const claims = node.claims.on((c, news) => console.warn(`${news === 'reminder' ? 'THE TIME TO ANSWER A CLAIM IS RUNNING OUT' : 'CLAIM AGAINST US'} ${c.id}: ${c.ask.amount} ${c.ask.currency}, answer before ${c.answer_until} (claims, claim-answer)`));
  // after a node restart — introduce ourselves to the indexers again, they resubscribe to the journal
  void node.reconnectIndexers();
  // the arbiters of our deals must be able to find us, should a claim come (ADR 0142)
  const at = node.config().public_url;
  if (at) void node.whereabouts.at(at);
  return { ...srv, stop(force?: boolean) { off(); claims(); node.whereabouts.stop(); node.stopWatching(); node.stopIndexers(); srv.stop(force); } };
}
