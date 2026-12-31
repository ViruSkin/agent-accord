// Observer hub: accepts copies from the tap (WebSocket /tap), stores them and writes them to a file, serves the screens
// (WebSocket /live) — immediately, over a persistent connection. It can replay what was recorded.
// This is a demonstration tool, outside the protocol: all messages of all participants end up in it, and it opens sealed ones. Therefore
// it listens on this machine only, and reading it takes a token: any page open in the browser of the same machine can reach the port.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, openSync, readSync, closeSync, fstatSync, watch, existsSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { publicView, withoutProofs } from './public.ts';
import { isSealed, unseal, keyPairFromSeed, fromB64u, type Did, type HashId, type KeyPair, type TapEvent } from 'accord-core';
import type { ObservedEvent, Registry, SourceMessage, ViewerMessage, ViewerRequest } from './types.ts';

type Sock = { send(s: string): unknown; data: { kind: 'tap' | 'live'; source?: string } };

export interface HubOptions {
  port: number;
  /** Only an address of this machine (127.0.0.1 by default). */
  hostname?: string;
  /** The token for reading (screens, GET /events and /registry). Default: a new random one, it is in liveUrl. */
  token?: string;
  /** Write the stream to a file (JSONL) so it can be replayed later. */
  record?: string;
  /**
   * Tap directory of separate processes (ACCORD_TAP_DIR): each process has its own file <pid>.jsonl,
   * plus registry.json — who is who. The hub reads new lines when the file system notifies it.
   */
  watchDir?: string;
  /** How many of the latest events to keep in memory (the file gets everything). Default: 200,000. */
  maxEvents?: number;
  /** How many of the latest events to give a screen on connection. Default: 30,000. */
  snapshotEvents?: number;
  /** Also show everything to anybody, reading only: a second port of this machine for a tunnel to the internet (public.ts). Only for an invented world. */
  public?: { port: number; /** Where it listens: this machine by default, or an address of a private network the proxy comes from. */ hostname?: string; /** The built screen (web/dist/client). */ web?: string; maxViewers?: number; snapshotEvents?: number; /** The service that gives visitors an agent of their own, on this machine: requests to /visit go there. */ visit?: string };
}

const isLoopback = (host: string) => host === 'localhost' || host === '::1' || host === '[::1]' || /^127(\.\d+){3}$/.test(host);
const digest = (s: string) => createHash('sha256').update(s).digest();

export function startHub(o: HubOptions) {
  const hostname = o.hostname ?? '127.0.0.1';
  if (!isLoopback(hostname)) throw new Error('the hub shows everything of everybody: it listens only on an address of this machine (127.0.0.1)');
  const token = o.token ?? randomBytes(24).toString('base64url'), secret = digest(token);
  const may = (req: Request, u: URL) => timingSafeEqual(digest(u.searchParams.get('token') ?? req.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''), secret);
  /** A page of another site may open a WebSocket here: its Origin gives it away. Programs do not send Origin. */
  const foreign = (req: Request) => { const h = req.headers.get('origin'); if (h === null) return false; try { return !isLoopback(new URL(h).hostname); } catch { return true; } };
  // memory holds the latest events (a ring); event numbering is continuous: events[i] has seq = base + i + 1
  let events: ObservedEvent[] = [];
  let base = 0;
  const maxEvents = o.maxEvents ?? 200_000, snapshotEvents = o.snapshotEvents ?? 30_000;
  // the same envelope is seen by both sender and recipient: the second time, only a reference to it
  const envSeq = new Map<string, number>();
  const bySeq = (seq: number) => events[seq - base - 1];
  let registry: Registry = { participants: [] };
  const viewers = new Set<Sock>();
  let replaying = false;
  if (o.record) mkdirSync(dirname(o.record), { recursive: true });
  const rec = (line: unknown) => { if (o.record) appendFileSync(o.record, JSON.stringify(line) + '\n'); };
  const broadcast = (m: ViewerMessage) => { const s = JSON.stringify(m); for (const v of viewers) v.send(s); };
  const listeners = new Set<(e: ObservedEvent) => void>();

  const ingest = (raw: TapEvent & { ref?: string }, source: string, recordIt = true): ObservedEvent => {
    // a long-running public world: signatures and proofs are nine tenths of the bytes and nobody looks at them
    const ev = pub ? withoutProofs(raw) as typeof raw : raw;
    const seq = base + events.length + 1;
    let e: ObservedEvent = { ...ev, seq, source };
    if (ev.envelope) {
      if (envSeq.has(ev.envelope.id)) { const { envelope, ...rest } = e; e = { ...rest, ref: envelope!.id }; }
      else envSeq.set(ev.envelope.id, seq);
    }
    events.push(e);
    if (events.length > maxEvents * 1.25) {
      const drop = events.length - maxEvents;
      for (const x of events.slice(0, drop)) if (x.envelope && envSeq.get(x.envelope.id) === x.seq) envSeq.delete(x.envelope.id);
      events = events.slice(drop); base += drop;
    }
    if (recordIt) { const { seq: _q, source: _s, ...line } = e; rec({ type: 'tap', source, event: line }); }
    broadcast({ type: 'event', event: e });
    pub?.event(e);
    for (const fn of listeners) fn(e);
    return e;
  };
  const setRegistry = (r: Registry, recordIt = true) => {
    // keys stay only in the hub's memory and never reach the recording
    registry = r; opened.clear();
    ks = r.participants.filter(p => p.secret).map(p => keyPairFromSeed(fromB64u(p.secret!), p.next ? { next: p.next as HashId } : {}));
    if (recordIt) rec({ type: 'registry', registry: { ...r, participants: r.participants.map(({ secret: _s, ...p }) => p) } });
    broadcast({ type: 'registry', registry: publicRegistry() });
    pub?.registry();
  };
  const publicRegistry = (): Registry => ({ ...registry, participants: registry.participants.map(({ secret: _s, ...p }) => p) });
  let ks: KeyPair[] = [];

  /** "God mode": open everything sealed in an event's envelope with the keys of the simulation's participants. */
  type Opened = { path: string; recipients: Did[]; value: unknown; opened_by: Did | null }[];
  const opened = new Map<number, Promise<Opened>>();
  /** Every screen asks for the same: an event is opened once. */
  function reveal(seq: number): Promise<Opened> {
    const hit = opened.get(seq);
    if (hit) return hit;
    if (!bySeq(seq)) return Promise.resolve([]);
    const p = openSealed(seq);
    opened.set(seq, p);
    if (opened.size > 5000) opened.delete(opened.keys().next().value!);
    return p;
  }
  async function openSealed(seq: number): Promise<Opened> {
    const ev = bySeq(seq);
    const e = ev && !ev.envelope && ev.ref ? bySeq(envSeq.get(ev.ref) ?? -1) : ev;
    const out: Opened = [];
    const walk = async (x: unknown, path: string): Promise<void> => {
      if (isSealed(x)) {
        const recipients = x.recipients.map(r => r.to).filter((d): d is Did => !!d);
        let value: unknown = null, opened_by: Did | null = null;
        for (const k of ks) if (recipients.includes(k.did)) { try { value = await unseal(x, k); opened_by = k.did; break; } catch { /* */ } }
        out.push({ path, recipients, value, opened_by });
        return;
      }
      if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) await walk(x[i], `${path}[${i}]`); return; }
      if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) await walk(v, path ? `${path}.${k}` : k);
    };
    if (e) await walk(e.envelope?.body ?? e.record?.body, '');
    return out;
  }

  /** Recent history; the first mention of a referenced envelope is given whole so that the screen can read it. */
  const recent = (n: number): ObservedEvent[] => {
    const last = events.slice(-n), from = last[0]?.seq ?? 0;
    return last.map(e => (e.ref && (envSeq.get(e.ref) ?? 0) < from ? { ...e, envelope: bySeq(envSeq.get(e.ref) ?? -1)?.envelope, ref: undefined } : e));
  };
  const pub: ReturnType<typeof publicView> | null = o.public ? publicView({ hostname, ...o.public, recent, registry: publicRegistry, reveal }) : null;

  const server = Bun.serve<Sock['data'], never>({
    port: o.port, hostname,
    fetch(req, srv) {
      const u = new URL(req.url);
      // sources are programs of this machine: pages have nothing to send here
      if (u.pathname === '/tap' && req.headers.has('origin')) return new Response('forbidden', { status: 403 });
      if (u.pathname === '/tap') return srv.upgrade(req, { data: { kind: 'tap' } }) ? undefined : new Response('upgrade failed', { status: 400 });
      if (u.pathname !== '/' && (foreign(req) || !may(req, u))) return new Response('a token is required: the hub prints the link', { status: 403 });
      if (u.pathname === '/live') return srv.upgrade(req, { data: { kind: 'live' } }) ? undefined : new Response('upgrade failed', { status: 400 });
      if (u.pathname === '/registry') return Response.json(publicRegistry());
      if (u.pathname === '/events') return Response.json(events.slice(Math.max(0, Number(u.searchParams.get('after') ?? 0) - base)));
      return new Response('Accord observer hub: WebSocket /tap (sources), /live (viewers); GET /registry, /events (with a token)');
    },
    websocket: {
      open(ws) {
        if (ws.data.kind === 'live') {
          viewers.add(ws);
          ws.send(JSON.stringify({ type: 'snapshot', registry: publicRegistry(), events: recent(snapshotEvents), replay: replaying } satisfies ViewerMessage));
        }
      },
      async message(ws, raw) {
        let m: SourceMessage | ViewerRequest;
        try { m = JSON.parse(String(raw)); } catch { return; }
        if (ws.data.kind === 'tap') {
          if (m.type === 'hello') ws.data.source = m.source;
          else if (m.type === 'tap') ingest(m.event, ws.data.source ?? '?');
          else if (m.type === 'registry') setRegistry(m.registry);
        } else if (m.type === 'reveal') {
          ws.send(JSON.stringify({ type: 'revealed', seq: m.seq, values: await reveal(m.seq) } satisfies ViewerMessage));
        }
      },
      close(ws) { viewers.delete(ws); },
    },
  });

  // ---------- tap directory of separate processes ----------
  const files = new Map<string, { offset: number; rest: string; source: string }>();
  function readNew(name: string) {
    const p = join(o.watchDir!, name);
    if (name === 'registry.json') { try { setRegistry(JSON.parse(readFileSync(p, 'utf8'))); } catch { /* the file is being written */ } return; }
    if (!name.endsWith('.jsonl') || !existsSync(p)) return;
    const st = files.get(name) ?? { offset: 0, rest: '', source: name };
    const fd = openSync(p, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size <= st.offset) return;
      const buf = Buffer.alloc(size - st.offset);
      readSync(fd, buf, 0, buf.length, st.offset);
      st.offset = size;
      const text = st.rest + buf.toString('utf8');
      const lines = text.split('\n');
      st.rest = lines.pop() ?? '';
      for (const l of lines) {
        if (!l) continue;
        const m = JSON.parse(l) as SourceMessage;
        if (m.type === 'hello') st.source = m.source;
        else if (m.type === 'tap') ingest(m.event, st.source);
      }
    } finally { closeSync(fd); files.set(name, st); }
  }
  let dirWatcher: ReturnType<typeof watch> | null = null;
  if (o.watchDir) {
    mkdirSync(o.watchDir, { recursive: true });
    for (const n of readdirSync(o.watchDir).sort()) readNew(n);
    dirWatcher = watch(o.watchDir, (_e, name) => { if (name) readNew(String(name)); });
  }

  /**
   * Replay a recording: events come with the original intervals, sped up speed times.
   * Each next one is a single delayed call from the previous one (this is playback, not polling).
   */
  function replay(file: string, speed = 1): Promise<void> {
    replaying = true;
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SourceMessage & { source?: string });
    return new Promise(done => {
      let i = 0, prev: number | null = null;
      const step = () => {
        if (i >= lines.length) { replaying = false; done(); return; }
        const m = lines[i++]!;
        if (m.type === 'registry') setRegistry(m.registry, false);
        else if (m.type === 'tap') {
          const t = Date.parse(m.event.at);
          const wait = prev === null ? 0 : Math.max(0, (t - prev) / speed);
          prev = t;
          setTimeout(() => { ingest(m.event, m.source ?? 'replay', false); step(); }, wait);
          return;
        }
        step();
      };
      step();
    });
  }

  return {
    port: server.port, url: `http://${server.hostname}:${server.port}`,
    tapUrl: `ws://${server.hostname}:${server.port}/tap`, liveUrl: `ws://${server.hostname}:${server.port}/live?token=${token}`, token,
    events: () => events, registry: () => registry,
    onEvent: (fn: (e: ObservedEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    reveal, replay, publicUrl: pub?.url ?? null,
    stop: () => { dirWatcher?.close(); pub?.stop(); server.stop(true); },
  };
}
