// WebSocket channel: subscription to a participant's journal — new records arrive at once, without polling. spec: 10
// §WebSocket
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
/** How many bytes of records to put into one accord.log.push portion: with a margin below the envelope limit. */
const PUSH_BUDGET = 512 * 1024;

/** WebSocket address from a participant's base HTTP address. */
export const wsUrl = (httpBase: string): string => { const u = new URL(WS_PATH, httpBase); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'; return u.toString(); };

interface Sub { did: Did; sendFrom: number; /** id of the subscription envelope: events reply to it (reply_to). */ req: string }
type Ws = { send(s: string): unknown; close(): void; data: { sub?: Sub; offs?: (() => void)[] } };

/**
 * Participant's service: HTTP API (POST /accord/v0/messages) and WebSocket (/accord/v0/ws) with a subscription
 * to its public journal. New records are sent to subscribers at once:
 * records of this process — through Log.onAppend, records of another process (the operator's command
 * line) — by a file system notification that the journal file has changed.
 */
/**
 * Event stream over WebSocket: a subscriber sent an envelope of the stream type, the handler at once
 * gets a send function for sending it signed events. Returns an unsubscribe function (called when the connection closes).
 */
export type StreamHandler = (env: Envelope, send: (type: string, body: Json) => void) => (() => void) | void;

export function serveParticipant(opts: { keys: KeyPair; handlers: Record<string, MessageHandler>; log?: Log; logFile?: string; port: number; hostname?: string; streams?: Record<string, StreamHandler>;
  /** Participant card for introduction by link (/.well-known/accord.json). */
  info?: { role: string; name: string; docs?: string | null };
  /** Additional HTTP routes (for example, the gateway's MCP). */
  routes?: Record<string, (req: Request) => Response | Promise<Response>> }) {
  const { keys, log } = opts;
  const guard = new ReplayGuard();
  const http = createMessageServer(keys, opts.handlers, guard);
  const info = opts.info ? JSON.stringify(signInfo(keys, opts.info)) : null;
  const subs = new Set<Ws>();
  /** Send an envelope over WebSocket (with a copy to the observer). */
  const out = (ws: { send(s: string): unknown }, env: Envelope) => { tap({ seen_by: keys.did, dir: 'out', channel: 'ws', envelope: env }); ws.send(JSON.stringify(env)); };
  let pushing = Promise.resolve();

  /** initial — the first portion after a subscription: sent even if empty so that the subscriber knows the history has been received. */
  const push = (ws: Ws, initial = false) => {
    const s = ws.data.sub!;
    pushing = pushing.then(async () => {
      if (!log) return;
      const recs = await log.list(s.sendFrom);
      if (!recs.length && !initial) return;
      if (!recs.length) { out(ws, createEnvelope(keys, { to: s.did, type: MT_LOG_PUSH, reply_to: s.req, body: { records: [], head: (await log.head()) as unknown as Json } })); return; }
      // in portions: an envelope is within the limit (MAX_ENVELOPE_BYTES), a long history goes in several frames in order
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
  if (log && opts.logFile) { try { watcher = watch(opts.logFile, () => pushAll()); } catch { /* no file yet */ } }

  const server = Bun.serve<{ sub?: Sub; offs?: (() => void)[] }, never>({
    port: opts.port, hostname: opts.hostname ?? '127.0.0.1',
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === WS_PATH) return srv.upgrade(req, { data: {} }) ? undefined : new Response('upgrade failed', { status: 400 });
      if (url.pathname === INFO_PATH && info) return new Response(info, { headers: { 'content-type': 'application/json' } });
      // route by exact path; a key "/path/*" — by the start of the path (for example, /blob/<digest>)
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
        if (env.type !== MT_LOG_SUBSCRIBE || !log) { out(ws, errorReply(keys, env, 'unknown_type', 'only a journal subscription is available over WebSocket')); return; }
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
 * Subscribe to the journal of participant author. Records arrive as soon as they appear.
 * Each portion is verified as a continuation of a known head; on a violation — onError and closing.
 * ready — the first portion (the history from anchor) has been received.
 */
export function subscribeLog(httpBase: string, keys: KeyPair, author: Did, opts: {
  anchor?: LogHead; onRecords: (records: SignedRecord[]) => void; onError?: (e: Error) => void; onClose?: () => void;
  /** The whole verified portion as it came, with placeholders of private records (a journal mirror needs the whole chain). */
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
    } catch (e) { fail(new Error(`the subscription message failed verification: ${(e as Error).message}`)); return; }
    tap({ seen_by: keys.did, dir: 'in', channel: 'ws', envelope: env });
    if (env.from !== author) { fail(new Error('the message is not from the one we subscribed to')); return; }
    if (env.type !== MT_LOG_PUSH) { fail(new Error(`subscription rejected: ${JSON.stringify(env.body)}`)); return; }
    if (env.reply_to !== subId) { fail(new Error('the journal portion is not for our subscription')); return; }
    const all = (env.body as { records?: unknown[] }).records ?? [];
    const chk = verifyChain(all, head ?? undefined);
    const recs = all.filter(r => !isRedacted(r)) as SignedRecord[];
    if (!chk.ok) { fail(new Error(`journal ${author} does not continue the known history: ${chk.errors.map(x => x.error).join('; ')}`)); return; }
    head = chk.head;
    if (recs.some(r => r.author !== author)) { fail(new Error('foreign records in the journal')); return; }
    opts.onRaw?.(all, chk.head);
    opts.onRecords(recs);
    resolveReady();
  };
  ws.onclose = () => { opts.onClose?.(); rejectReady(new Error('connection closed')); };
  return { close: () => ws.close(), head: () => head, ready };
}

export { MESSAGES_PATH };

export interface StreamSubscription { close(): void; ready: Promise<void> }

/**
 * Subscribe to an event stream of participant peer: send an envelope of type with body and
 * receive signed events. Each event is verified: signature, addressee — us, sender — peer.
 * ready — the first event has arrived (the participant confirmed the subscription).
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
    } catch (e) { fail(new Error(`the event failed verification: ${(e as Error).message}`)); return; }
    tap({ seen_by: keys.did, dir: 'in', channel: 'ws', envelope: env });
    if (env.from !== peer) { fail(new Error('the event is not from the one we subscribed to')); return; }
    // a subscription event replies to its envelope: we will not take someone else's event of the same participant
    // (another subscription) for ours
    if (env.reply_to !== subId) { fail(new Error('the event is not for our subscription')); return; }
    if (env.type === 'accord.error') { fail(new Error(`subscription rejected: ${JSON.stringify(env.body)}`)); return; }
    opts.onEvent(env);
    ok();
  };
  ws.onclose = () => { opts.onClose?.(); bad(new Error('connection closed')); };
  return { close: () => ws.close(), ready };
}
