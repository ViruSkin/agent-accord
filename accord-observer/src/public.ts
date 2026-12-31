// The public view of an invented world: anybody may look, nobody may change anything (only /visit, if it is given, leads further: to a separate service for visitors). It is a separate port, so the hub's own one,
// where the sources write, never leaves this machine; a tunnel or a proxy leads from the internet to this port.
// Viewers get a light stream: without signatures, proofs and ciphertext. What is sealed is opened by the hub on request, as on the local screen.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Backstage } from './backstage.ts';
import type { ObservedEvent, Registry, ViewerMessage } from './types.ts';

const LONG = 300;
const PROOFS = new Set(['sig', 'proof', 'deal_key_proof']);
/** A copy with long strings shortened: all of them, or only those under the keys given. */
function shorten(x: unknown, only: Set<string> | null, key = ''): unknown {
  if (typeof x === 'string') return x.length > LONG && (!only || only.has(key)) ? `${x.slice(0, 24)}…` : x;
  if (Array.isArray(x)) return x.map(y => shorten(y, only, key));
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, shorten(v, only, k)]));
  return x;
}
/** Without signatures and proofs; ciphertext stays, so that the hub can still open it. */
export const withoutProofs = (e: unknown) => shorten(e, PROOFS);

export function publicView(o: {
  port: number; hostname: string; web?: string; maxViewers?: number; snapshotEvents?: number; visit?: string;
  recent(n: number): ObservedEvent[]; registry(): Registry; reveal(seq: number): Promise<unknown>;
}) {
  const maxViewers = o.maxViewers ?? 200, snapshotEvents = o.snapshotEvents ?? 5000;
  // the files of the screen are listed once: a request can only name one of them
  const files = new Map<string, string>();
  if (o.web) {
    if (!existsSync(join(o.web, '_shell.html'))) throw new Error(`no built screen in ${o.web}: run "bun run build" in accord-observer/web`);
    for (const e of readdirSync(o.web, { recursive: true, withFileTypes: true })) if (e.isFile()) { const p = join(e.parentPath, e.name); files.set(p.slice(o.web.length).replace(/^\/?/, '/'), p); }
  }
  // what a screen needs however long ago it was: the catalogs and the last balances
  const kept = new Map<string, ObservedEvent>();
  const keep = (e: ObservedEvent) => {
    const r = e.record, env = e.envelope;
    if (r && (r.type.startsWith('news.') || r.type === 'response.check')) { news.push(e); if (news.length > 60) news.shift(); }
    if (r?.type === 'commerce.listing') kept.set(`${r.author} ${(r.body as { product_code?: string }).product_code}`, e);
    else if (env?.type === 'chain.balance' || env?.type === 'chain.bank') { const k = `${env.type} ${env.to}`; kept.delete(k); kept.set(k, e); }
  };
  /** The news page is made of the journals of newsrooms: their latest records. */
  const news: ObservedEvent[] = [];
  const backstage = new Backstage();
  let viewers = 0;
  let snapshot: string | null = null;   // the same for everybody until the next event
  const makeSnapshot = () => {
    const recent = o.recent(snapshotEvents).map(e => shorten(e, null) as ObservedEvent), from = recent[0]?.seq ?? Infinity, registry = o.registry();
    const old = [...new Map([...kept.values(), ...news, ...backstage.recent(registry)].filter(e => e.seq < from).map(e => [e.seq, e])).values()].sort((a, b) => a.seq - b.seq);
    return JSON.stringify({ type: 'snapshot', registry, events: [...old, ...recent], replay: false, tally: backstage.tally(registry) } satisfies ViewerMessage);
  };
  const server = Bun.serve<{ asked: number }, never>({
    port: o.port, hostname: o.hostname,
    fetch(req, srv) {
      const { pathname } = new URL(req.url);
      if (pathname === '/live') {
        if (viewers >= maxViewers) return new Response('too many viewers, try again later', { status: 503 });
        return srv.upgrade(req, { data: { asked: 0 } }) ? undefined : new Response('a WebSocket is expected', { status: 400 });
      }
      if (o.visit && (pathname === '/visit' || pathname.startsWith('/visit/'))) {
        srv.timeout(req, 0);
        if (Number(req.headers.get('content-length') ?? 0) > 256 * 1024) return new Response('too large', { status: 413 });
        // the last proxy on the way writes who has come to it at the end of the list
        const from = req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() ?? srv.requestIP(req)?.address ?? '';
        const headers = new Headers({ 'x-visitor': from });
        for (const h of ['content-type', 'accept', 'authorization', 'x-visit', 'mcp-session-id', 'mcp-protocol-version', 'mcp-method', 'mcp-name', 'last-event-id']) { const v = req.headers.get(h); if (v) headers.set(h, v); }
        return fetch(o.visit + pathname + new URL(req.url).search, { method: req.method, headers, signal: req.signal, ...(req.method === 'POST' ? { body: req.body } : {}) } as RequestInit)
          .then(r => new Response(r.body, { status: r.status, headers: r.headers })).catch(() => Response.json({ error: 'The world is waking up. Try again in a minute.' }, { status: 503 }));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('reading only', { status: 405 });
      const file = files.get(pathname) ?? (/\.\w+$/.test(pathname) ? undefined : files.get('/_shell.html'));   // the screen has its own addresses inside
      if (!file) return new Response('not found', { status: 404 });
      return new Response(Bun.file(file), { headers: { 'cache-control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } });
    },
    websocket: {
      perMessageDeflate: true, maxPayloadLength: 256, idleTimeout: 60, backpressureLimit: 64 * 1024 * 1024, closeOnBackpressureLimit: true,
      open(ws) { viewers++; ws.send(snapshot ??= makeSnapshot(), true); ws.subscribe('live'); },
      async message(ws, raw) {
        let m: { type?: unknown; seq?: unknown };
        try { m = JSON.parse(String(raw)); } catch { return; }
        if (m?.type !== 'reveal' || !Number.isSafeInteger(m.seq)) return;
        if (++ws.data.asked > 5000) return ws.close();
        ws.send(JSON.stringify({ type: 'revealed', seq: m.seq, values: await o.reveal(m.seq as number) }), true);
      },
      close() { viewers--; },
    },
  });
  const send = (m: ViewerMessage) => { snapshot = null; if (viewers) server.publish('live', JSON.stringify(m), true); };
  return {
    url: `http://${server.hostname}:${server.port}`,
    event(e: ObservedEvent) { const light = shorten(e, null) as ObservedEvent; keep(light); backstage.see(light); send({ type: 'event', event: light }); },
    registry() { send({ type: 'registry', registry: o.registry() }); },
    stop() { server.stop(true); },
  };
}
