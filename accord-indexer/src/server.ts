import { serveParticipant, type MessageHandler, type StreamHandler } from 'accord-core';
import { admissionHandlers } from './admission.ts';
import { Indexer } from './indexer.ts';

/**
 * extra, streams — an example's own handlers (for instance, a classifieds board's deals: the listing deposit).
 * HTTP API and WebSocket of the indexer. On start it connects to the trust journals
 * (passport revocations) and to the journals of all participants (catalog updates) — everything arrives at once.
 */
export async function startServer(ix: Indexer, port: number, hostname = '127.0.0.1', opts: { extra?: Record<string, MessageHandler>; streams?: Record<string, StreamHandler> } = {}) {
  ix.listensOn(hostname);
  const srv = serveParticipant({ keys: ix.keys, handlers: { ...ix.handlers(), ...admissionHandlers(ix), ...(opts.extra ?? {}) }, streams: { ...ix.streams(), ...(opts.streams ?? {}) }, info: { role: 'indexer', name: (await ix.schemas()).map(s => s.body.name).join(', ') || 'Accord indexer' }, log: ix.log, logFile: Indexer.paths(ix.dir).log, port, hostname });
  try { await ix.connectTrust(); } catch (e) { console.error('trust journals unavailable, no search until they answer:', (e as Error).message); }
  await ix.followAll();
  return { ...srv, stop(force?: boolean) { ix.disconnectTrust(); ix.stopFollowing(); srv.stop(force); } };
}
