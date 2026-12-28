import { serveParticipant, type MessageHandler } from 'accord-core';
import type { Ledger } from './ledger.ts';

// setTimeout does not accept a delay longer than ~24.8 days — a distant deadline is set in parts.
const MAX_DELAY = 2 ** 31 - 1;

/**
 * The ledger service. Escrow changes are sent to the parties of a deal over WebSocket at the moment
 * they happen (ledger.subscribe → ledger.update). Deadlines from agreements are handled by **a one-shot trigger exactly at
 * the deadline**: after every event the ledger finds the nearest deadline and sets one trigger for it.
 * No polling.
 */
export function startServer(l: Ledger, port: number, hostname = '127.0.0.1') {
  let trigger: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (trigger) clearTimeout(trigger);
    trigger = null;
    const at = l.nextDeadline();
    if (at === null) return;
    trigger = setTimeout(() => {
      trigger = null;
      try { l.fireDue(); } catch (e) { console.error('deadline:', (e as Error).message); }
      arm();
    }, Math.min(Math.max(0, at - Date.now()), MAX_DELAY));
  };
  // after every message (a lock, a fact) the nearest deadline may have changed
  const handlers: Record<string, MessageHandler> = {};
  for (const [type, h] of Object.entries(l.handlers())) handlers[type] = async env => { try { return await h(env); } finally { arm(); } };
  const srv = serveParticipant({ keys: l.keys, handlers, streams: l.streams(), info: { role: 'ledger', name: 'Accord ledger (simulator)' }, port, hostname });
  arm();
  return { ...srv, stop(force?: boolean) { if (trigger) clearTimeout(trigger); srv.stop(force); } };
}
