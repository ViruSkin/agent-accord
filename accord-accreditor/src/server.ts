import { watch } from 'node:fs';
import { serveParticipant } from 'accord-core';
import { Accreditor } from './accreditor.ts';

/**
 * HTTP API and WebSocket: records of the accreditation journal go to subscribers at once; the decision on an application goes
 * to the verifier at once (accreditor.watch). The service learns of operator decisions made on the command line
 * by a file system notification.
 */
export function startServer(acc: Accreditor, port: number, hostname = '127.0.0.1') {
  const srv = serveParticipant({ keys: acc.keys, handlers: acc.handlers(), streams: acc.streams(), info: { role: 'accreditor', name: acc.policy.name ?? 'Accord accreditor' }, log: acc.log, logFile: Accreditor.paths(acc.dir).log, port, hostname });
  const w = watch(Accreditor.paths(acc.dir).apps, (_e, name) => { if (name?.endsWith('.json')) acc.emitApplication(name.slice(0, -5)); });
  // a stake taken by its judges or asked back ends the accreditation at once
  let off = () => {}, stopped = false;
  if (acc.config().chain) acc.watchStakes().then(f => { if (stopped) f(); else off = f; }, e => console.error(`stakes: ${(e as Error).message}`));
  return { ...srv, stop(force?: boolean) { stopped = true; off(); w.close(); srv.stop(force); } };
}
