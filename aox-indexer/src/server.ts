import { serveParticipant } from 'aox-core';
import { Indexer } from './indexer.ts';

/**
 * HTTP API и WebSocket индексатора. При запуске подключается к журналам доверия
 * (отзывы паспортов) и к журналам всех участников (обновления каталогов) — всё приходит сразу.
 */
export async function startServer(ix: Indexer, port: number, hostname = '127.0.0.1') {
  const srv = serveParticipant({ keys: ix.keys, handlers: ix.handlers(), streams: ix.streams(), log: ix.log, logFile: Indexer.paths(ix.dir).log, port, hostname });
  try { await ix.connectTrust(); } catch (e) { console.error('журналы доверия недоступны:', (e as Error).message); }
  await ix.followAll();
  return { ...srv, stop(force?: boolean) { ix.disconnectTrust(); ix.stopFollowing(); srv.stop(force); } };
}
