// Хаб наблюдателя: принимает копии из отвода (WebSocket /tap), хранит и пишет в файл, раздаёт экранам
// (WebSocket /live) — сразу, по постоянному соединению. Умеет проигрывать записанное.
// Это инструмент демонстрации, вне протокола: в нём оказываются все сообщения всех участников.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, openSync, readSync, closeSync, fstatSync, watch, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isSealed, unseal, keyPairFromSeed, fromB64u, type Did, type KeyPair, type TapEvent } from 'aox-core';
import type { ObservedEvent, Registry, SourceMessage, ViewerMessage, ViewerRequest } from './types.ts';

type Sock = { send(s: string): unknown; data: { kind: 'tap' | 'live'; source?: string } };

export interface HubOptions {
  port: number; hostname?: string;
  /** Писать поток в файл (JSONL) — потом можно проиграть. */
  record?: string;
  /**
   * Папка отвода отдельных процессов (AOX_TAP_DIR): у каждого процесса свой файл <pid>.jsonl,
   * плюс registry.json — кто есть кто. Новые строки хаб читает по уведомлению файловой системы.
   */
  watchDir?: string;
}

export function startHub(o: HubOptions) {
  const events: ObservedEvent[] = [];
  let registry: Registry = { participants: [] };
  const viewers = new Set<Sock>();
  let replaying = false;
  if (o.record) mkdirSync(dirname(o.record), { recursive: true });
  const rec = (line: unknown) => { if (o.record) appendFileSync(o.record, JSON.stringify(line) + '\n'); };
  const broadcast = (m: ViewerMessage) => { const s = JSON.stringify(m); for (const v of viewers) v.send(s); };
  const listeners = new Set<(e: ObservedEvent) => void>();

  const ingest = (ev: TapEvent, source: string, recordIt = true): ObservedEvent => {
    const e: ObservedEvent = { ...ev, seq: events.length + 1, source };
    events.push(e);
    if (recordIt) rec({ type: 'tap', source, event: ev });
    broadcast({ type: 'event', event: e });
    for (const fn of listeners) fn(e);
    return e;
  };
  const setRegistry = (r: Registry, recordIt = true) => {
    // ключи — только в памяти хаба, в запись не попадают
    registry = r;
    if (recordIt) rec({ type: 'registry', registry: { ...r, participants: r.participants.map(({ secret: _s, ...p }) => p) } });
    broadcast({ type: 'registry', registry: publicRegistry() });
  };
  const publicRegistry = (): Registry => ({ ...registry, participants: registry.participants.map(({ secret: _s, ...p }) => p) });
  const keys = (): KeyPair[] => registry.participants.filter(p => p.secret).map(p => keyPairFromSeed(fromB64u(p.secret!)));

  /** Режим «бога»: открыть всё запечатанное в конверте события ключами участников симуляции. */
  async function reveal(seq: number) {
    const e = events[seq - 1];
    const out: { path: string; recipients: Did[]; value: unknown; opened_by: Did | null }[] = [];
    const ks = keys();
    const walk = async (x: unknown, path: string): Promise<void> => {
      if (isSealed(x)) {
        const recipients = x.recipients.map(r => r.to);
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

  const server = Bun.serve<Sock['data'], never>({
    port: o.port, hostname: o.hostname ?? '127.0.0.1',
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === '/tap') return srv.upgrade(req, { data: { kind: 'tap' } }) ? undefined : new Response('upgrade failed', { status: 400 });
      if (u.pathname === '/live') return srv.upgrade(req, { data: { kind: 'live' } }) ? undefined : new Response('upgrade failed', { status: 400 });
      const cors = { 'access-control-allow-origin': '*' };
      if (u.pathname === '/registry') return Response.json(publicRegistry(), { headers: cors });
      if (u.pathname === '/events') return Response.json(events.slice(Number(u.searchParams.get('after') ?? 0)), { headers: cors });
      return new Response('AOX observer hub: WebSocket /tap (sources), /live (viewers); GET /registry, /events', { headers: cors });
    },
    websocket: {
      open(ws) {
        if (ws.data.kind === 'live') {
          viewers.add(ws);
          ws.send(JSON.stringify({ type: 'snapshot', registry: publicRegistry(), events, replay: replaying } satisfies ViewerMessage));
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

  // ---------- папка отвода отдельных процессов ----------
  const files = new Map<string, { offset: number; rest: string; source: string }>();
  function readNew(name: string) {
    const p = join(o.watchDir!, name);
    if (name === 'registry.json') { try { setRegistry(JSON.parse(readFileSync(p, 'utf8'))); } catch { /* файл пишется */ } return; }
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
   * Проиграть запись: события идут с исходными промежутками, ускоренными в speed раз.
   * Каждое следующее — разовым отложенным вызовом от предыдущего (это воспроизведение, не опрос).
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
    tapUrl: `ws://${server.hostname}:${server.port}/tap`, liveUrl: `ws://${server.hostname}:${server.port}/live`,
    events: () => events, registry: () => registry,
    onEvent: (fn: (e: ObservedEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    reveal, replay,
    stop: () => { dirWatcher?.close(); server.stop(true); },
  };
}
