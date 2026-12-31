// WebSocket channel: subscription to a participant's journal — new records arrive at once, without polling. spec: 10
// §WebSocket
import { tap } from './tap.ts';
import { atTime } from './time.ts';
import { watch, type FSWatcher } from 'node:fs';
import { ALL_SUBSCRIBERS, createEnvelope, createEnvelopeApart, verifyEnvelope, ReplayGuard, type Envelope } from './envelope.ts';
import { createMessageServer, errorReply, publicError, MAX_ENVELOPE_BYTES, MESSAGES_PATH, type MessageHandler } from './http.ts';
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
/** Connections one server holds: beyond them a new one is refused. */
const MAX_CONNECTIONS = 10_000;

/** For the observer: a portion for all subscribers as it was received by one of them. */
const copyFor = (e: Envelope, to: Did): Envelope => e.to === ALL_SUBSCRIBERS ? { ...e, to, id: e.id.slice(0, 8) + to.slice(-14) } : e;

/** WebSocket address from a participant's base HTTP address. */
export const wsUrl = (httpBase: string): string => { const u = new URL(WS_PATH, httpBase); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'; return u.toString(); };

/** The server pings an idle connection; one that does not answer for this long is closed. */
export const WS_IDLE_S = 30;
/** Neither events nor pings for this long: the other side is gone without saying so (a cable pulled out, a device switched off). */
const SILENCE_MS = 75_000;
/**
 * Notice a connection that died silently: every message and ping moves a one-shot deadline; when it passes, the connection is
 * closed and onclose fires as usual. It is armed by the first ping, so a server that does not ping is not affected.
 */
export function closeOnSilence(ws: WebSocket, ms = SILENCE_MS): void {
  let t: ReturnType<typeof setTimeout> | null = null;
  const alive = () => { if (t) clearTimeout(t); t = setTimeout(() => (ws as unknown as { terminate(): void }).terminate(), ms); };
  ws.addEventListener('ping' as 'message', alive);
  ws.addEventListener('message', () => { if (t) alive(); });
  ws.addEventListener('close', () => { if (t) clearTimeout(t); });
}

/**
 * keep — hold the subscription: if the connection breaks against our will, connect again at once and then with a growing
 * pause (this restores the connection, it does not check the state: on subscribing the other side itself sends what was
 * missed). true — from the first success on; 'always' — even if the other side is offline from the start. An explicit
 * refusal or a failed verification ends the subscription.
 */
export interface KeepOptions { keep?: boolean | 'always'; onDown?: () => void; onUp?: () => void;
  /** The other side may have moved: asked for its present address when it cannot be reached — after the 1st, 2nd, 4th, 8th… failure in a row. */ at?: () => Promise<string> }
/** The longest pause; for one who may be offline for days ("always") it is longer: on coming back they usually say so themselves. */
const MAX_PAUSE_MS = 5000, MAX_PAUSE_OFFLINE_MS = 60_000;
/** The pause before the next attempt: at once, then growing. */
export const reconnectPause = (attempt: number, max = MAX_PAUSE_MS): number => attempt ? Math.min(max, 100 * 2 ** Math.min(attempt, 20)) : 0;
/** The longest pause of keepTrying. */
const MAX_TRY_PAUSE_MS = 3_600_000;
/**
 * Say something to one who may be out of reach: at once, then again after a growing pause until it gets through. hopeless — errors after which
 * trying again is useless. first — when the first attempt is over, whatever its outcome.
 */
export function keepTrying(attempt: () => Promise<unknown>, o: { hopeless?: (e: unknown) => boolean; onError?: (e: Error) => void; pause?: (n: number) => number } = {}): { first: Promise<void>; stop(): void } {
  let stopped = false, off = () => {};
  const go = async (n: number): Promise<void> => {
    try { await attempt(); }
    catch (e) {
      if (stopped) return;
      o.onError?.(e as Error);
      if (!o.hopeless?.(e)) off = atTime(Date.now() + (o.pause ?? (i => reconnectPause(i + 5, MAX_TRY_PAUSE_MS)))(n), () => void go(n + 1), { unref: true });
    }
  };
  return { first: go(0), stop() { stopped = true; off(); } };
}
function hold(url: string, o: KeepOptions, h: { open(ws: WebSocket): void; message(data: string): void; broken(e: Error): void; closed(): void }) {
  let ws: WebSocket, done = false, up = false, ever = false, looked = false, attempt = 0, timer: ReturnType<typeof setTimeout> | null = null;
  let ok!: () => void, bad!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => { ok = res; bad = rej; });
  ready.catch(() => {});
  const again = () => {
    if (!o.at || (attempt & (attempt - 1))) return connect();
    // timer stays set while we look: close() must work meanwhile
    void o.at().catch(() => url).then(u => { if (!done) { url = u; connect(); } });
  };
  const connect = () => {
    timer = null;
    const mine = ws = new WebSocket(wsUrl(url));
    closeOnSilence(mine);
    mine.onopen = () => { if (done) mine.close(); else h.open(mine); };
    // whatever the other side sends, an error in handling it ends this subscription and not the process
    mine.onmessage = ev => { if (!done) try { h.message(String(ev.data)); } catch (e) { h.broken(e as Error); } };
    mine.onclose = () => {
      const was = up; up = false;
      if (!done && !ever && o.at && !looked) { looked = true; timer = setTimeout(again, 0); return; }
      bad(new Error('connection closed'));
      if (done || !(o.keep === 'always' || (o.keep && ever))) { done = true; h.closed(); return; }
      if (was) { attempt = 0; o.onDown?.(); }
      timer = setTimeout(again, reconnectPause(attempt++, o.keep === 'always' ? MAX_PAUSE_OFFLINE_MS : MAX_PAUSE_MS));
    };
  };
  connect();
  return {
    ready,
    /** The other side has confirmed the subscription. */
    up() { if (up) return; up = true; attempt = 0; ever = true; o.onUp?.(); ok(); },
    fail(e: Error) { done = true; bad(e); ws.close(); },
    close() { if (timer) { clearTimeout(timer); timer = null; done = true; h.closed(); return; } done = true; ws.close(); },
  };
}

interface Sub { did: Did; sendFrom: number; /** portions go to one subscriber in order */ pushing: Promise<void>; /** id of the subscription envelope: events reply to it (reply_to). */ req: string }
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
  // the card is signed anew after a key rotation
  let card = { gen: -1, text: '' };
  const info = opts.info ? () => { if (card.gen !== keys.gen) card = { gen: keys.gen, text: JSON.stringify(signInfo(keys, opts.info!)) }; return card.text; } : null;
  const subs = new Set<Ws>();
  let connections = 0;
  /** Send an envelope over WebSocket (with a copy to the observer). */
  const out = (ws: { send(s: string): unknown }, env: Envelope, to?: Did) => { tap({ seen_by: keys.did, dir: 'out', channel: 'ws', envelope: to ? copyFor(env, to) : env }); ws.send(JSON.stringify(env)); };
  /** Portions signed for all subscribers, by content: a root signature takes a good part of a second, and a revocation must reach the last subscriber as soon as the first. */
  const signed = new Map<string, { at: number; e: Promise<Envelope> }>();
  const shared = (body: Json): Promise<Envelope> => {
    const k = JSON.stringify(body);
    const known = signed.get(k);
    if (known && Date.now() - known.at < 60_000) return known.e;
    const e = createEnvelopeApart(keys, { to: ALL_SUBSCRIBERS, type: MT_LOG_PUSH, body }, true);
    signed.delete(k); signed.set(k, { at: Date.now(), e });
    if (signed.size > 8) signed.delete(signed.keys().next().value!);
    return e;
  };
  // whatever has come to the participant meanwhile goes in between
  const breathe = () => new Promise<void>(r => setImmediate(r));

  /** initial — the first portion after a subscription: sent even if empty so that the subscriber knows the history has been received. */
  const push = (ws: Ws, initial = false) => {
    const s = ws.data.sub!;
    s.pushing = s.pushing.then(async () => {
      if (!log) return;
      const recs = await log.list(s.sendFrom);
      if (!recs.length && !initial) return;
      if (!recs.length) { out(ws, await createEnvelopeApart(keys, { to: s.did, type: MT_LOG_PUSH, reply_to: s.req, body: { records: [], head: (await log.head()) as unknown as Json } })); return; }
      // in portions: an envelope is within the limit (MAX_ENVELOPE_BYTES), a long history goes in several frames in order
      const head = (await log.head()) as unknown as Json;
      let batch: Json[] = [], size = 0, first = initial;
      const flush = async () => {
        if (!batch.length) return;
        await breathe();
        if (!subs.has(ws)) return;
        // the first portion answers the subscriber; after it the records are the same for all and are signed once
        const own = first; first = false;
        const e = own ? await createEnvelopeApart(keys, { to: s.did, type: MT_LOG_PUSH, reply_to: s.req, body: { records: batch, head } }) : await shared({ records: batch, head });
        if (!subs.has(ws)) return;
        out(ws, e, own ? undefined : s.did);
        batch = []; size = 0;
      };
      for (const r of recs) {
        const x = redactFor(r, s.did) as unknown as Json, n = JSON.stringify(x).length;
        if (batch.length && size + n > PUSH_BUDGET) await flush();
        batch.push(x); size += n;
      }
      await flush();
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
      if (url.pathname === WS_PATH && connections >= MAX_CONNECTIONS) return new Response('too many connections', { status: 503 });
      if (url.pathname === WS_PATH) return srv.upgrade(req, { data: {} }) ? undefined : new Response('upgrade failed', { status: 400 });
      if (url.pathname === INFO_PATH && info) return new Response(info(), { headers: { 'content-type': 'application/json' } });
      // route by exact path; a key "/path/*" — by the start of the path (for example, /blob/<digest>)
      const route = opts.routes?.[url.pathname] ?? Object.entries(opts.routes ?? {}).find(([k]) => k.endsWith('/*') && url.pathname.startsWith(k.slice(0, -1)))?.[1];
      if (route) return route(req);
      return http(req);
    },
    websocket: {
      idleTimeout: WS_IDLE_S, maxPayloadLength: MAX_ENVELOPE_BYTES,
      open() { connections++; },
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
          } catch (e) { out(ws, errorReply(keys, env, 'bad_request', publicError(e))); }
          return;
        }
        if (env.type !== MT_LOG_SUBSCRIBE || !log) { out(ws, errorReply(keys, env, 'unknown_type', 'only a journal subscription is available over WebSocket')); return; }
        const from = (env.body as { from_seq?: unknown } | null)?.from_seq;
        ws.data.sub = { pushing: Promise.resolve(), did: env.from, req: env.id, sendFrom: Number.isSafeInteger(from) && (from as number) >= 0 ? from as number : 0 };
        subs.add(ws as unknown as Ws);
        push(ws as unknown as Ws, true);
      },
      close(ws) { connections--; subs.delete(ws as unknown as Ws); for (const off of ws.data.offs ?? []) off(); },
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
 * ready — the whole history from anchor has been received, up to the head the author names.
 */
export function subscribeLog(httpBase: string, keys: KeyPair, author: Did, opts: {
  anchor?: LogHead; onRecords: (records: SignedRecord[]) => void; onError?: (e: Error) => void; onClose?: () => void;
  /** The whole verified portion as it came, with placeholders of private records (a journal mirror needs the whole chain). */
  onRaw?: (entries: unknown[], head: LogHead | null) => void;
} & KeepOptions): LogSubscription {
  let head: LogHead | null = opts.anchor ?? null;
  let subId = '', answered = false;
  const fail = (e: Error) => { opts.onError?.(e); c.fail(e); };
  // after a break the journal continues from the known head
  const c = hold(httpBase, opts, { closed: () => opts.onClose?.(), broken: e => fail(e), open: ws => { const e = createEnvelope(keys, { to: author, type: MT_LOG_SUBSCRIBE, body: { from_seq: head ? head.seq + 1 : 0 } }); subId = e.id; answered = false; tap({ seen_by: keys.did, dir: 'out', channel: 'ws', envelope: e }); ws.send(JSON.stringify(e)); }, message: data => {
    let env: Envelope;
    try {
      const v = verifyEnvelope(JSON.parse(data), { self: keys.did, subscribed: answered });
      if (!v.ok) throw new Error(v.errors.join('; '));
      env = v.envelope;
    } catch (e) { fail(new Error(`the subscription message failed verification: ${(e as Error).message}`)); return; }
    tap({ seen_by: keys.did, dir: 'in', channel: 'ws', envelope: copyFor(env, keys.did) });
    if (env.from !== author) { fail(new Error('the message is not from the one we subscribed to')); return; }
    if (env.type !== MT_LOG_PUSH) { fail(new Error(`subscription rejected: ${JSON.stringify(env.body)}`)); return; }
    if (env.to !== ALL_SUBSCRIBERS && env.reply_to !== subId) { fail(new Error('the journal portion is not for our subscription')); return; }
    const all = (env.body as { records?: unknown[] } | null)?.records ?? [];
    const chk = verifyChain(all, head ?? undefined);
    const recs = all.filter(r => !isRedacted(r)) as SignedRecord[];
    if (!chk.ok) { fail(new Error(`journal ${author} does not continue the known history: ${chk.errors.map(x => x.error).join('; ')}`)); return; }
    head = chk.head; answered = true;
    if (recs.some(r => r.author !== author)) { fail(new Error('foreign records in the journal')); return; }
    opts.onRaw?.(all, chk.head);
    opts.onRecords(recs);
    // a long history comes in several portions: until its end is here, the latest records (a revocation among them) are not known yet
    const last = (env.body as { head?: { seq?: unknown } | null }).head?.seq;
    if (!all.length || !Number.isSafeInteger(last) || (chk.head?.seq ?? -1) >= (last as number)) c.up();
  } });
  return { close: () => c.close(), head: () => head, ready: c.ready };
}

export { MESSAGES_PATH };

export interface StreamSubscription { close(): void; ready: Promise<void> }

/**
 * Subscribe to an event stream of participant peer: send an envelope of type with body and
 * receive signed events. Each event is verified: signature, addressee — us, sender — peer.
 * ready — the first event has arrived (the participant confirmed the subscription). body as a function — computed anew for
 * every connection (for example, from which number to continue).
 */
export function subscribeStream(httpBase: string, keys: KeyPair, peer: Did, type: string, body: Json | (() => Json), opts: {
  onEvent: (env: Envelope) => void; onError?: (e: Error) => void; onClose?: () => void;
} & KeepOptions): StreamSubscription {
  let subId = '';
  const fail = (e: Error) => { opts.onError?.(e); c.fail(e); };
  const c = hold(httpBase, opts, { closed: () => opts.onClose?.(), broken: e => fail(e), open: ws => {
    const e = createEnvelope(keys, { to: peer, type, body: typeof body === 'function' ? body() : body }); subId = e.id;
    tap({ seen_by: keys.did, dir: 'out', channel: 'ws', envelope: e }); ws.send(JSON.stringify(e));
  }, message: data => {
    let env: Envelope;
    try {
      const v = verifyEnvelope(JSON.parse(data), { self: keys.did });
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
    c.up();
  } });
  return { close: () => c.close(), ready: c.ready };
}
