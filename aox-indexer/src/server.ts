import { serveParticipant } from 'aox-core';
import { Indexer } from './indexer.ts';

/**
 * HTTP API и WebSocket индексатора. Сразу подключается к журналам доверия (аккредиторы,
 * верификаторы): отзывы паспортов приходят без опроса.
 */
export async function startServer(ix: Indexer, port: number, hostname = '127.0.0.1') {
  const srv = serveParticipant({ keys: ix.keys, handlers: ix.handlers(), log: ix.log, logFile: Indexer.paths(ix.dir).log, port, hostname });
  try { await ix.connectTrust(); } catch (e) { console.error('журналы доверия недоступны:', (e as Error).message); }
  return { ...srv, stop(force?: boolean) { ix.disconnectTrust(); srv.stop(force); } };
}
