import { watch } from 'node:fs';
import { serveParticipant } from 'accord-core';
import { Verifier } from './verifier.ts';

/**
 * HTTP API and WebSocket: passport revocations go to the journal's subscribers at once; the decision on an application and the passport
 * itself go to the applicant at once (verifier.watch). The service learns of operator decisions made on the command line (another
 * process) by a file system notification, without polling.
 */
export function startServer(v: Verifier, port: number, hostname = '127.0.0.1') {
  const srv = serveParticipant({ keys: v.keys, handlers: v.handlers(), streams: v.streams(), info: { role: 'verifier', name: v.policy.name ?? 'Accord verifier' }, log: v.log, logFile: Verifier.paths(v.dir).log, port, hostname });
  const w = watch(Verifier.paths(v.dir).apps, (_e, name) => { if (name?.endsWith('.json')) v.emitApplication(name.slice(0, -5)); });
  return { ...srv, stop(force?: boolean) { w.close(); srv.stop(force); } };
}
