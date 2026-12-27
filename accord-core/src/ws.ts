// Канал WebSocket: подписка на журнал участника — новые записи приходят сразу, без опроса. spec: 10 §WebSocket
import { tap } from './tap.ts';
import { watch, type FSWatcher } from 'node:fs';
import { createEnvelope, verifyEnvelope, ReplayGuard, type Envelope } from './envelope.ts';
import { createMessageServer, errorReply, MESSAGES_PATH, type MessageHandler } from './http.ts';
import { verifyChain, redactFor, isRedacted, type Log, type LogHead } from './log.ts';
import type { SignedRecord } from './record.ts';
import type { Did, KeyPair } from './identity.ts';
import type { Json } from './canonical.ts';
import { signInfo, INFO_PATH } from './discovery.ts';

export const WS_PATH = '/accord/v0/ws';
export const MT_LOG_SUBSCRIBE = 'accord.log.subscribe';
export const MT_LOG_PUSH = 'accord.log.push';
/** Сколько байт записей класть в одну порцию accord.log.push: с запасом до предела конверта. */
const PUSH_BUDGET = 512 * 1024;

/** Адрес WebSocket по базовому HTTP-адресу участника. */
export const wsUrl = (httpBase: string): string => { const u = new URL(WS_PATH, httpBase); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'; return u.toString(); };

interface Sub { did: Did; sendFrom: number; /** id конверта подписки: события отвечают на него (reply_to). */ req: string }
type Ws = { send(s: string): unknown; close(): void; data: { sub?: Sub; offs?: (() => void)[] } };

/**
 * Служба участника: HTTP API (POST /accord/v0/messages) и WebSocket (/accord/v0/ws) с подпиской
 * на его публичный журнал. Новые записи рассылаются подписчикам сразу:
 * записи этого процесса — через Log.onAppend, записи другого процесса (командная строка
 * оператора) — по уведомлению файловой системы об изменении файла журнала.
 */
/**
 * Поток событий по WebSocket: подписчик прислал конверт типа потока, обработчик сразу
 * получает функцию send для отправки ему подписанных событий. Возвращает отписку (при закрытии соединения).
 */
export type StreamHandler = (env: Envelope, send: (type: string, body: Json) => void) => (() => void) | void;

export function serveParticipant(opts: { keys: KeyPair; handlers: Record<string, MessageHandler>; log?: Log; logFile?: string; port: number; hostname?: string; streams?: Record<string, StreamHandler>;
  /** Карточка участника для знакомства по ссылке (/.well-known/accord.json). */
  info?: { role: string; name: string; docs?: string | null };
  /** Дополнительные HTTP-маршруты (например, MCP шлюза). */
  routes?: Record<string, (req: Request) => Response | Promise<Response>> }) {
  const { keys, log } = opts;
  const guard = new ReplayGuard();
  const http = createMessageServer(keys, opts.handlers, guard);
  const info = opts.info ? JSON.stringify(signInfo(keys, opts.info)) : null;
  const subs = new Set<Ws>();
  /** Отправить конверт по WebSocket (с копией наблюдателю). */
  const out = (ws: { send(s: string): unknown }, env: Envelope) => { tap({ seen_by: keys.did, dir: 'out', channel: 'ws', envelope: env }); ws.send(JSON.stringify(env)); };
  let pushing = Promise.resolve();

  /** initial — первая порция после подписки: отправляется даже пустой, чтобы подписчик знал, что история получена. */
  const push = (ws: Ws, initial = false) => {
    const s = ws.data.sub!;
    pushing = pushing.then(async () => {
      if (!log) return;
      const recs = await log.list(s.sendFrom);
      if (!recs.length && !initial) return;
      if (!recs.length) { out(ws, createEnvelope(keys, { to: s.did, type: MT_LOG_PUSH, reply_to: s.req, body: { records: [], head: (await log.head()) as unknown as Json } })); return; }
      // порциями: конверт не больше предела (MAX_ENVELOPE_BYTES), длинная история — несколькими кадрами по порядку
      const head = (await log.head()) as unknown as Json;
      let batch: Json[] = [], size = 0;
      const flush = () => {
        if (!batch.length) return;
        out(ws, createEnvelope(keys, { to: s.did, type: MT_LOG_PUSH, reply_to: s.req, body: { records: batch, head } }));
        batch = []; size = 0;
      };
      for (const r of recs) {
        const x = redactFor(r, s.did) as unknown as Json, n = JSON.stringify(x).length;
        if (batch.length && size + n > PUSH_BUDGET) flush();
        batch.push(x); size += n;
      }
      flush();
      s.sendFrom = recs.at(-1)!.seq + 1;
    }).catch(() => {});
  };
  const pushAll = () => { for (const ws of subs) push(ws); };

  const unlisten = log?.onAppend(() => pushAll());
  let watcher: FSWatcher | null = null;
  if (log && opts.logFile) { try { watcher = watch(opts.logFile, () => pushAll()); } catch { /* файла ещё нет */ } }

  const server = Bun.serve<{ sub?: Sub; offs?: (() => void)[] }, never>({
    port: opts.port, hostname: opts.hostname ?? '127.0.0.1',
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === WS_PATH) return srv.upgrade(req, { data: {} }) ? undefined : new Response('upgrade failed', { status: 400 });
      if (url.pathname === INFO_PATH && info) return new Response(info, { headers: { 'content-type': 'application/json' } });
      // маршрут по точному пути; ключ «/путь/*» — по началу пути (например, /blob/<отпечаток>)
      const route = opts.routes?.[url.pathname] ?? Object.entries(opts.routes ?? {}).find(([k]) => k.endsWith('/*') && url.pathname.startsWith(k.slice(0, -1)))?.[1];
      if (route) return route(req);
      return http(req);
    },
    websocket: {
      message(ws, msg) {
        let raw: unknown;
        try { raw = JSON.parse(String(msg)); } catch { ws.close(); return; }
        const v = verifyEnvelope(raw, { self: keys.did });
        if (!v.ok || !guard.accept(v.envelope)) { ws.close(); return; }
        const env = v.envelope;
        tap({ seen_by: keys.did, dir: 'in', channel: 'ws', envelope: env });
        const stream = opts.streams?.[env.type];
        if (stream) {
          const send = (type: string, body: Json) => out(ws, createEnvelope(keys, { to: env.from, type, body, reply_to: env.id }));
          try {
            const off = stream(env, send);
            if (off) (ws.data.offs ??= []).push(off);
          } catch (e) { out(ws, errorReply(keys, env, 'bad_request', (e as Error).message)); }
          return;
        }
        if (env.type !== MT_LOG_SUBSCRIBE || !log) { out(ws, errorReply(keys, env, 'unknown_type', 'по WebSocket доступна подписка на журнал')); return; }
        const from = (env.body as { from_seq?: unknown } | null)?.from_seq;
        ws.data.sub = { did: env.from, req: env.id, sendFrom: Number.isSafeInteger(from) && (from as number) >= 0 ? from as number : 0 };
        subs.add(ws as unknown as Ws);
        push(ws as unknown as Ws, true);
      },
      close(ws) { subs.delete(ws as unknown as Ws); for (const off of ws.data.offs ?? []) off(); },
    },
  });
  return {
    server, port: server.port, hostname: server.hostname,
    subscribers: () => subs.size,
    stop(force?: boolean) { unlisten?.(); watcher?.close(); server.stop(force); },
  };
}

export interface LogSubscription { close(): void; head(): LogHead | null; ready: Promise<void> }

/**
 * Подписаться на журнал участника author. Записи приходят сразу после появления.
 * Каждая порция проверяется как продолжение известной головы; при нарушении — onError и закрытие.
 * ready — первая порция (история от anchor) получена.
 */
export function subscribeLog(httpBase: string, keys: KeyPair, author: Did, opts: {
  anchor?: LogHead; onRecords: (records: SignedRecord[]) => void; onError?: (e: Error) => void; onClose?: () => void;
  /** Вся проверенная порция как пришла, с заглушками закрытых записей (зеркалу журнала нужна цепочка целиком). */
  onRaw?: (entries: unknown[], head: LogHead | null) => void;
}): LogSubscription {
  let head: LogHead | null = opts.anchor ?? null;
  let subId = '';
  const ws = new WebSocket(wsUrl(httpBase));
  let resolveReady!: () => void, rejectReady!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
  const fail = (e: Error) => { opts.onError?.(e); rejectReady(e); ws.close(); };
  ws.onopen = () => { const e = createEnvelope(keys, { to: author, type: MT_LOG_SUBSCRIBE, body: { from_seq: head ? head.seq + 1 : 0 } }); subId = e.id; tap({ seen_by: keys.did, dir: 'out', channel: 'ws', envelope: e }); ws.send(JSON.stringify(e)); };
  ws.onmessage = ev => {
    let env: Envelope;
    try {
      const v = verifyEnvelope(JSON.parse(String(ev.data)), { self: keys.did });
      if (!v.ok) throw new Error(v.errors.join('; '));
      env = v.envelope;
    } catch (e) { fail(new Error(`сообщение подписки не прошло проверку: ${(e as Error).message}`)); return; }
    tap({ seen_by: keys.did, dir: 'in', channel: 'ws', envelope: env });
    if (env.from !== author) { fail(new Error('сообщение не от того, на кого подписались')); return; }
    if (env.type !== MT_LOG_PUSH) { fail(new Error(`подписка отклонена: ${JSON.stringify(env.body)}`)); return; }
    if (env.reply_to !== subId) { fail(new Error('порция журнала — не на нашу подписку')); return; }
    const all = (env.body as { records?: unknown[] }).records ?? [];
    const chk = verifyChain(all, head ?? undefined);
    const recs = all.filter(r => !isRedacted(r)) as SignedRecord[];
    if (!chk.ok) { fail(new Error(`журнал ${author} не продолжает известную историю: ${chk.errors.map(x => x.error).join('; ')}`)); return; }
    head = chk.head;
    if (recs.some(r => r.author !== author)) { fail(new Error('чужие записи в журнале')); return; }
    opts.onRaw?.(all, chk.head);
    opts.onRecords(recs);
    resolveReady();
  };
  ws.onclose = () => { opts.onClose?.(); rejectReady(new Error('соединение закрыто')); };
  return { close: () => ws.close(), head: () => head, ready };
}

export { MESSAGES_PATH };

export interface StreamSubscription { close(): void; ready: Promise<void> }

/**
 * Подписаться на поток событий участника peer: отправить конверт type с телом body и
 * получать подписанные события. Каждое событие проверяется: подпись, адресат — мы, отправитель — peer.
 * ready — пришло первое событие (участник подтвердил подписку).
 */
export function subscribeStream(httpBase: string, keys: KeyPair, peer: Did, type: string, body: Json, opts: {
  onEvent: (env: Envelope) => void; onError?: (e: Error) => void; onClose?: () => void;
}): StreamSubscription {
  const ws = new WebSocket(wsUrl(httpBase));
  let ok!: () => void, bad!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => { ok = res; bad = rej; });
  ready.catch(() => {});
  const fail = (e: Error) => { opts.onError?.(e); bad(e); ws.close(); };
  let subId = '';
  ws.onopen = () => { const e = createEnvelope(keys, { to: peer, type, body }); subId = e.id; tap({ seen_by: keys.did, dir: 'out', channel: 'ws', envelope: e }); ws.send(JSON.stringify(e)); };
  ws.onmessage = ev => {
    let env: Envelope;
    try {
      const v = verifyEnvelope(JSON.parse(String(ev.data)), { self: keys.did });
      if (!v.ok) throw new Error(v.errors.join('; '));
      env = v.envelope;
    } catch (e) { fail(new Error(`событие не прошло проверку: ${(e as Error).message}`)); return; }
    tap({ seen_by: keys.did, dir: 'in', channel: 'ws', envelope: env });
    if (env.from !== peer) { fail(new Error('событие не от того, на кого подписались')); return; }
    // событие подписки отвечает на её конверт: чужое событие того же участника (другой подписки) не примем за своё
    if (env.reply_to !== subId) { fail(new Error('событие — не на нашу подписку')); return; }
    if (env.type === 'accord.error') { fail(new Error(`подписка отклонена: ${JSON.stringify(env.body)}`)); return; }
    opts.onEvent(env);
    ok();
  };
  ws.onclose = () => { opts.onClose?.(); bad(new Error('соединение закрыто')); };
  return { close: () => ws.close(), ready };
}
