// Gateway service: MCP for AI agents, the confirmations page for the person, the participant card.
import { serveParticipant, MT_LOG_GET, handleLogGet, replyTo, isDid, type Did, type Json } from 'accord-core';
import { MT_SURFACE_WATCH, MT_SURFACE_REQUEST, MT_SURFACE_ANSWER, MT_SURFACE_ANSWERED } from './ap2/surface.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import type { DelegateService } from './delegates.ts';
import type { Gateway } from './gateway.ts';
import { coreTools, HitBook, type Tool, type Sphere, type SphereControl } from './tools.ts';
import { mcpHandler } from './mcp.ts';
import { a2aHandler, AGENT_CARD_PATH, A2A_PATH } from './a2a.ts';
import { accordDoc } from './doc.ts';

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/**
 * Signed acts (of handover, of return): at a meeting over the near channel (ADR 0026) the person's device confirms
 * only these. There are no codes to show: a meeting confirmation is signed for the challenge of the party that is nearby.
 */
/** Open AP2 mandates: what the person has allowed the AI to do without confirmation; revoking is immediate. */
function mandatesSection(gw: Gateway, token: string): string {
  const list = gw.ap2.active();
  if (!list.length) return '';
  return `<h2>Allowed to the AI without confirmation (AP2)</h2><ul>${list.map(m => `<li><b>${esc(m.title)}</b> · spent ${m.usage.total_amount / 100}, payments ${m.usage.total_uses}<ul>${m.summary.map(s => `<li>${esc(s)}</li>`).join('')}</ul>
    <form method="post" action="/confirm?token=${encodeURIComponent(token)}"><input type="hidden" name="revoke" value="${esc(m.ref)}"><button>Revoke</button></form></li>`).join('')}</ul>`;
}

function actsSection(gw: Gateway): string {
  const signed = gw.signedActs();
  return signed.length ? `<h2>Signed acts</h2><p>A meeting will be confirmed only for these acts.</p><ul>${signed.map(a => `<li>${esc(a.title)} · ${esc(a.at)}</li>`).join('')}</ul>` : '';
}

function delegatesSection(gw: Gateway): string {
  const list = gw.delegates.list().filter(d => !d.revoked_at);
  return list.length ? `<h2>Devices and bots that may order</h2><ul>${list.map(d => `<li><b>${esc(d.name)}</b><ul>${d.rules.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
    ${d.needs.length ? `<p>Latest: ${d.needs.map(n => esc(`${n.id} — ${n.state}${n.reason ? ` (${n.reason})` : ''}`)).join('; ')}</p>` : ''}
    <form method="post"><input type="hidden" name="revoke_delegate" value="${esc(d.did)}"><button>Take the permission back</button></form></li>`).join('')}</ul>` : '';
}

export interface GatewayServerOptions {
  port: number;
  hostname?: string;
  /** Tools open to everyone at all times (in addition to the core). */
  extraTools?: (gw: Gateway, book: HitBook) => Tool[];
  /** Spheres: the AI gets their tools when a sphere is needed (a search with its schema or accord_open_sphere). */
  spheres?: Sphere[];
  /** What the person's devices and bots can order (rules — accord_delegate_grant, ADR 0110). */
  delegateServices?: DelegateService[];
  /** Accord network: connect immediately (deal events and the shielded balance). */
  chain?: { did: Did; url: string; chain: string };
  /** Sections added by spheres to the person's personal page. */
  ownerSections?: ((gw: Gateway) => string)[];
}

export async function startGateway(gw: Gateway, o: GatewayServerOptions) {
  const book = new HitBook();
  const spheres = o.spheres ?? [];
  for (const s of spheres) s.start?.(gw);
  let changed = () => {};
  // client — an AI connection (MCP); null — all spheres are open (the A2A card, /accord.md: there the list is read once)
  const control = (client: string | null): SphereControl => {
    const isOpen = (s: Sphere) => !client || !!s.always || gw.openSpheres(client).includes(s.name);
    const open = (s: Sphere) => { if (client && gw.openSphere(client, s.name)) changed(); };
    return {
      list: () => spheres.map(s => ({ name: s.name, title: s.title, about: s.about, open: isOpen(s), schemas: s.schemas ?? [] })),
      open(name) {
        const s = spheres.find(x => x.name === name);
        if (!s) throw new Error(`no sphere ${name}; available: ${spheres.map(x => x.name).join(', ')}`);
        open(s);
        return s.tools(gw, book);
      },
      openForSchema(schema) { const now = spheres.filter(s => !isOpen(s) && s.schemas?.includes(schema)); now.forEach(open); return now.map(s => s.name); },
      tools: () => spheres.filter(isOpen).flatMap(s => s.tools(gw, book)),
    };
  };
  const tools = (client: string | null = null) => { const sp = control(client); return [...coreTools(gw, book, spheres.length ? sp : undefined), ...(o.extraTools?.(gw, book) ?? []), ...sp.tools()]; };
  const mcp = mcpHandler(gw, tools);
  changed = () => mcp.toolsChanged();
  const tokenOk = (req: Request) => new URL(req.url).searchParams.get('token') === gw.ownerToken;

  const confirmPage = async (req: Request): Promise<Response> => {
    if (!tokenOk(req)) return new Response('the owner\'s personal link is required', { status: 403 });
    const url = new URL(req.url);
    if (req.method === 'POST') {
      const f = await req.formData();
      if (f.get('revoke_delegate')) { try { gw.delegates.revoke(String(f.get('revoke_delegate')) as Did); } catch { /* already gone */ } }
      else if (f.get('revoke')) { try { gw.ap2.revoke(String(f.get('revoke'))); } catch { /* already gone */ } }
      else await gw.decide(String(f.get('id')), f.get('decision') === 'yes').catch(() => {});
      return Response.redirect(`${url.origin}/confirm?token=${encodeURIComponent(gw.ownerToken)}`, 303);
    }
    const rows = gw.confirmations().reverse().map(p => `<li><b>${esc(p.title)}</b> — ${p.status}<pre>${esc(JSON.stringify(p.details, null, 2))}</pre>${p.status === 'pending' && p.device ? '<p>Confirm on your device.</p>' : ''}${p.status === 'pending' && !p.device ? `
      <form method="post"><input type="hidden" name="id" value="${p.id}"><button name="decision" value="yes">Confirm</button> <button name="decision" value="no">Decline</button></form>` : ''}</li>`).join('');
    return new Response(`<!doctype html><meta charset="utf-8"><title>Accord — confirmations</title><body style="font-family:sans-serif;max-width:720px;margin:2em auto">
      <h1>Confirmations</h1><p>Actions an AI agent has prepared in your name.</p><ul>${rows || '<li>none</li>'}</ul>${delegatesSection(gw)}${mandatesSection(gw, gw.ownerToken)}${actsSection(gw)}${(o.ownerSections ?? []).map(f => f(gw)).join('')}</body>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };

  /** AI endpoint: only with a connection key (Authorization: Bearer <key>). */
  const needKey = (h: (req: Request, client: string) => Promise<Response> | Response) => async (req: Request): Promise<Response> => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
    const c = m ? gw.authenticate(m[1]!) : null;
    if (!c) return Response.json({ error: 'a connection key is required: header Authorization: Bearer <key>. The person issues the key in their gateway (cli client add <name>).' },
      { status: 401, headers: { 'www-authenticate': 'Bearer realm="accord-gateway"' } });
    return h(req, c.id);
  };

  /**
   * Connect the person's device (ADR 0069) — only through the personal link: POST { device: did } → a user credential
   * for the device's key from the verifier that issued the passport.
   */
  const enroll = async (req: Request): Promise<Response> => {
    if (!tokenOk(req)) return new Response('the owner\'s personal link is required', { status: 403 });
    if (req.method !== 'POST') return new Response('POST { device }', { status: 405 });
    const b = await req.json().catch(() => null) as { device?: unknown } | null;
    if (!isDid(b?.device)) return Response.json({ error: 'device: the did of the device key' }, { status: 400 });
    try { return Response.json({ user_credential: await gw.ap2.enrollDevice(b.device), gateway: gw.did }); }
    catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }); }
  };

  let base = '';
  const a2a = a2aHandler(gw, () => tools(), () => base);
  const core = () => [...coreTools(gw, book, spheres.length ? control(null) : undefined), ...(o.extraTools?.(gw, book) ?? [])];
  const doc = async () => new Response(accordDoc(base, core(), spheres.map(s => ({ name: s.name, title: s.title, about: s.about, tools: s.tools(gw, book) }))), { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  const srv = serveParticipant({
    // the person's own journal (indexers fetch their listings and reviews) and sphere messages (the person as a contractor)
    keys: gw.agent.keys, handlers: { ...gw.delegates.handlers(), [MT_LOG_GET]: env => handleLogGet(gw.agent.keys, gw.agent.log, env), ...Object.assign({}, ...spheres.map(s => s.handlers?.(gw) ?? {})),
      // the person's device answers a delegation request: signed mandates or a refusal
      [MT_SURFACE_ANSWER]: async env => {
        const b = (env.body ?? {}) as { id?: unknown; vp_token?: unknown; decline?: unknown };
        await gw.ap2.answerDelegation(env.from, String(b.id ?? ''), b.decline === true ? null : String(b.vp_token ?? ''));
        return replyTo(gw.agent.keys, env, { type: MT_SURFACE_ANSWERED, body: { id: String(b.id ?? ''), ok: true } });
      } },
    // the person's device subscribes to requests: first the pending ones, then new ones the moment they appear
    streams: { ...gw.delegates.streams(), [MT_SURFACE_WATCH]: (env, send) => {
      if (gw.ap2.device()?.did !== env.from) throw new Error('this is not the person\'s connected device');
      const pending = gw.ap2.pendingDelegations();
      send('ap2.surface.hello', { pending: pending.length });
      for (const r of pending) send(MT_SURFACE_REQUEST, r as unknown as Json);
      return gw.ap2.onDelegation(r => send(MT_SURFACE_REQUEST, r as unknown as Json));
    } },
    log: gw.agent.log, logFile: Agent.paths(gw.dir).log, port: o.port, hostname: o.hostname ?? '127.0.0.1',
    info: { role: 'gateway', name: 'Accord gateway for AI agents', docs: '/accord.md' },
    routes: { '/mcp': needKey(mcp.fetch), '/confirm': confirmPage, '/surface/enroll': enroll, [AGENT_CARD_PATH]: a2a.card, [A2A_PATH]: needKey(a2a.rpc), '/accord.md': doc, '/': doc },
  });
  if (o.chain) await gw.connectChain(o.chain);
  gw.delegates.register(o.delegateServices ?? []);
  base = `http://${srv.hostname}:${srv.port}`;
  gw.url = base;
  return {
    ...srv,
    url: base,
    mcpUrl: `${base}/mcp`,
    agentCardUrl: `${base}${AGENT_CARD_PATH}`,
    docUrl: `${base}/accord.md`,
    /** For the person only. */
    confirmUrl: `${base}/confirm?token=${encodeURIComponent(gw.ownerToken)}`,
    stop(force?: boolean) { void mcp.close(); gw.stop(); srv.stop(force); },
  };
}
