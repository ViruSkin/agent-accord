import { serveParticipant, type MessageHandler } from 'accord-core';
import type { Ledger } from './ledger.ts';

// setTimeout не принимает задержку больше ~24,8 суток — дальний срок ставится частями.
const MAX_DELAY = 2 ** 31 - 1;

/**
 * Служба леджера. Изменения эскроу рассылаются сторонам сделки по WebSocket в момент,
 * когда они произошли (ledger.subscribe → ledger.update). Сроки из соглашений обрабатываются **разовым триггером ровно в момент
 * срока**: после каждого события леджер находит ближайший срок и ставит на него один триггер.
 * Никакого опроса.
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
      try { l.fireDue(); } catch (e) { console.error('срок:', (e as Error).message); }
      arm();
    }, Math.min(Math.max(0, at - Date.now()), MAX_DELAY));
  };
  // после каждого сообщения (блокировка, факт) ближайший срок мог измениться
  const handlers: Record<string, MessageHandler> = {};
  for (const [type, h] of Object.entries(l.handlers())) handlers[type] = async env => { try { return await h(env); } finally { arm(); } };
  const srv = serveParticipant({ keys: l.keys, handlers, streams: l.streams(), info: { role: 'ledger', name: 'Леджер Accord (симулятор)' }, port, hostname });
  arm();
  return { ...srv, stop(force?: boolean) { if (trigger) clearTimeout(trigger); srv.stop(force); } };
}
