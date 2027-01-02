// Gateway service: MCP for AI agents, the confirmations page for the person, the participant card.
import { serveParticipant, MT_LOG_GET, handleLogGet, replyTo, isDid, type Did, type Json } from 'accord-core';
import { MT_SURFACE_WATCH, MT_SURFACE_REQUEST, MT_SURFACE_ANSWER, MT_SURFACE_ANSWERED } from './ap2/surface.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import type { ChainAt, Gateway } from './gateway.ts';
import { watchPurses } from './purses.ts';
import { watchWill } from './will.ts';
import { purchasesSection, watchPurchases } from './on-behalf.ts';
import { claimsSection, watchClaims } from './claims.ts';
import { coreTools, HitBook, type Tool, type Sphere, type SphereControl } from './tools.ts';
import { mcpHandler } from './mcp.ts';
import { a2aHandler, AGENT_CARD_PATH, A2A_PATH } from './a2a.ts';
import { accordDoc } from './doc.ts';
import { esc, PAGE_HEADERS } from './html.ts';
import { OwnerAccess, ownerLink } from './owner.ts';

/**
 * Signed acts (of handover, of return): at a meeting over the near channel (ADR 0026) the person's device confirms
 * only these. There are no codes to show: a meeting confirmation is signed for the challenge of the party that is nearby.
 */
/** Open AP2 mandates: what the person has allowed the AI to do without confirmation; revoking is immediate. */
function mandatesSection(gw: Gateway): string {
  const list = gw.ap2.active();
  if (!list.length) return '';
  return `<h2>Allowed to the AI without confirmation (AP2)</h2><ul>${list.map(m => `<li><b>${esc(m.title)}</b> · spent ${m.usage.total_amount / 100}, payments ${m.usage.total_uses}<ul>${m.summary.map(s => `<li>${esc(s)}</li>`).join('')}</ul>
    <form method="post"><input type="hidden" name="revoke" value="${esc(m.ref)}"><button>Revoke</button></form></li>`).join('')}</ul>`;
}

function actsSection(gw: Gateway): string {
  const signed = gw.signedActs();
  return signed.length ? `<h2>Signed acts</h2><p>A meeting will be confirmed only for these acts.</p><ul>${signed.map(a => `<li>${esc(a.title)} · ${esc(a.at)}</li>`).join('')}</ul>` : '';
}

function devicesSection(gw: Gateway): string {
  const list = gw.devices.list().filter(d => !d.revoked_at);
  return list.length ? `<h2>Devices that order by themselves</h2><ul>${list.map(d => `<li><b>${esc(d.name)}</b><ul>${d.rules.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
    ${d.orders.length ? `<p>Latest: ${d.orders.map(n => esc(`${n.title ?? n.id} — ${n.state}${n.reason ? ` (${n.reason})` : ''}`)).join('; ')}</p>` : ''}
    <form method="post"><input type="hidden" name="revoke_device" value="${esc(d.did)}"><button>Take the permission back</button></form></li>`).join('')}</ul>` : '';
}

export interface GatewayServerOptions {
  port: number;
  hostname?: string;
  /** Tools open to everyone at all times (in addition to the core). */
  extraTools?: (gw: Gateway, book: HitBook) => Tool[];
  /** Spheres: the AI gets their tools when a sphere is needed (a search with its schema or accord_open_sphere). */
  spheres?: Sphere[];
  /** Accord network: connect immediately (deal events and the shielded balance). */
  chain?: ChainAt;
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
  const owner = new OwnerAccess(gw.ownerToken);
  const refuse = () => new Response('the owner\'s personal link is required: bun run cli link', { status: 403, headers: { 'cache-control': 'no-store' } });

  const confirmPage = async (req: Request): Promise<Response> => {
    const code = new URL(req.url).searchParams.get('link');
    if (code !== null) {
      if (req.method !== 'GET' || !owner.redeem(code)) return refuse();
      // not a redirect: a link opened from another site would arrive at the page without the SameSite=Strict cookie
      return new Response('<!doctype html><meta http-equiv="refresh" content="0;url=/confirm"><a href="/confirm">Confirmations</a>',
        { headers: { ...PAGE_HEADERS, 'referrer-policy': 'no-referrer', 'set-cookie': owner.cookie(req) } });
    }
    if (!owner.session(req)) return refuse();
    if (req.method === 'POST') {
      if (!OwnerAccess.ownPage(req)) return refuse();
      const f = await req.formData();
      if (f.get('revoke_device')) await gw.devices.revoke(String(f.get('revoke_device')) as Did).catch(() => { /* already gone */ });
      else if (f.get('revoke')) { try { gw.ap2.revoke(String(f.get('revoke'))); } catch { /* already gone */ } }
      else await gw.decide(String(f.get('id')), f.get('decision') === 'yes').catch(() => {});
      return new Response(null, { status: 303, headers: { location: '/confirm', 'cache-control': 'no-store' } });
    }
    const rows = gw.confirmations().reverse().map(p => `<li><b>${esc(p.title)}</b> — ${esc(p.status)}${p.payment ? `<p>Paid to: ${esc(gw.who(p.payment.payee.id as Did))}</p>` : ''}<pre style="white-space:pre-wrap">${esc(JSON.stringify(p.details, null, 2))}</pre>${p.status === 'pending' && p.device ? '<p>Confirm on your device.</p>' : ''}${p.status === 'pending' && !p.device ? `
      <form method="post"><input type="hidden" name="id" value="${esc(p.id)}"><button name="decision" value="yes">Confirm</button> <button name="decision" value="no">Decline</button></form>` : ''}</li>`).join('');
    return new Response(`<!doctype html><meta charset="utf-8"><title>Accord — confirmations</title><body style="font-family:sans-serif;max-width:720px;margin:2em auto">
      <h1>Confirmations</h1><p>Actions an AI agent has prepared in your name.</p><ul>${rows || '<li>none</li>'}</ul>${claimsSection(gw)}${purchasesSection(gw)}${devicesSection(gw)}${mandatesSection(gw)}${actsSection(gw)}${(o.ownerSections ?? []).map(f => f(gw)).join('')}</body>`, { headers: PAGE_HEADERS });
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
   * Connect the person's device (ADR 0069) — only with the person's one-time code (Authorization: Bearer) or session:
   * POST { device: did } → a user credential for the device's key from the verifier that issued the passport.
   */
  const enroll = async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return new Response('POST { device }', { status: 405 });
    const code = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
    if (code ? !owner.redeem(code) : !(owner.session(req) && OwnerAccess.ownPage(req))) return refuse();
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
    keys: gw.agent.keys, handlers: { ...gw.devices.handlers(), ...gw.agent.purses.handlers(), ...gw.agent.will.handlers(), ...gw.agent.paid.handlers(), ...gw.agent.onBehalf.handlers(), ...gw.agent.claims.handlers(), [MT_LOG_GET]: env => handleLogGet(gw.agent.keys, gw.agent.log, env), ...Object.assign({}, ...spheres.map(s => s.handlers?.(gw) ?? {})),
      // the person's device answers a delegation request: signed mandates or a refusal
      [MT_SURFACE_ANSWER]: async env => {
        const b = (env.body ?? {}) as { id?: unknown; vp_token?: unknown; decline?: unknown };
        await gw.ap2.answerDelegation(env.from, String(b.id ?? ''), b.decline === true ? null : String(b.vp_token ?? ''));
        return replyTo(gw.agent.keys, env, { type: MT_SURFACE_ANSWERED, body: { id: String(b.id ?? ''), ok: true } });
      } },
    // the person's device subscribes to requests: first the pending ones, then new ones the moment they appear
    streams: { [MT_SURFACE_WATCH]: (env, send) => {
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
  base = `http://${srv.hostname}:${srv.port}`;
  gw.url = base;
  gw.agent.onBehalf.online(base);
  void gw.agent.whereabouts.at(base);
  void gw.agent.introduce(base);
  const purses = o.chain ? watchPurses(gw) : null, will = o.chain ? watchWill(gw) : null, claims = o.chain ? watchClaims(gw) : null, forUs = watchPurchases(gw);
  if (o.chain) { gw.agent.purses.online(base); await gw.devices.start(); }
  return {
    ...srv,
    url: base,
    mcpUrl: `${base}/mcp`,
    agentCardUrl: `${base}${AGENT_CARD_PATH}`,
    docUrl: `${base}/accord.md`,
    /** For the person only. Every reading gives a new link: it works once. */
    get confirmUrl() { return ownerLink(base, gw.ownerToken); },
    stop(force?: boolean) { purses?.(); will?.(); claims?.(); forUs(); gw.agent.whereabouts.stop(); gw.agent.stopIntroducing(); void mcp.close(); gw.stop(); srv.stop(force); },
  };
}
