import { serveParticipant, type MessageHandler } from 'accord-core';
import { admissionHandlers } from './admission.ts';
import { Indexer } from './indexer.ts';

/**
 * extra — свои обработчики примера (например, сделки площадки объявлений: залог за объявление).
 * HTTP API и WebSocket индексатора. При запуске подключается к журналам доверия
 * (отзывы паспортов) и к журналам всех участников (обновления каталогов) — всё приходит сразу.
 */
export async function startServer(ix: Indexer, port: number, hostname = '127.0.0.1', opts: { extra?: Record<string, MessageHandler> } = {}) {
  const srv = serveParticipant({ keys: ix.keys, handlers: { ...ix.handlers(), ...admissionHandlers(ix), ...(opts.extra ?? {}) }, streams: ix.streams(), info: { role: 'indexer', name: (await ix.schemas()).map(s => s.body.name).join(', ') || 'Индексатор Accord' }, log: ix.log, logFile: Indexer.paths(ix.dir).log, port, hostname });
  try { await ix.connectTrust(); } catch (e) { console.error('журналы доверия недоступны:', (e as Error).message); }
  await ix.followAll();
  return { ...srv, stop(force?: boolean) { ix.disconnectTrust(); ix.stopFollowing(); srv.stop(force); } };
}
