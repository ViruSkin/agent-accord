// Служба шлюза: MCP для ИИ-агентов, страница подтверждений для человека, карточка участника.
import { serveParticipant, MT_LOG_GET, handleLogGet, type Did } from 'aox-core';
import { Agent } from '../../aox-agent/src/index.ts';
import type { Gateway } from './gateway.ts';
import { coreTools, HitBook, type Tool, type Sphere, type SphereControl } from './tools.ts';
import { mcpHandler } from './mcp.ts';
import { a2aHandler, AGENT_CARD_PATH, A2A_PATH } from './a2a.ts';
import { aoxDoc } from './doc.ts';

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/**
 * Коды встречи по текущим сделкам человека (ADR 0012): показать курьеру при получении, водителю при посадке.
 * Только на личной странице — ИИ их не видит, иначе код можно переслать, не встретившись.
 */
function meetingSection(gw: Gateway, skip: string[] = []): string {
  const signed = gw.privateCodes();
  const acts = signed.length ? `<h2>Подписанные акты</h2><p>Покажите код другой стороне — он подтверждает именно этот акт.</p><ul>${signed.map(c => `<li>${esc(c.title)} · ${esc(c.at)}<pre style="white-space:pre-wrap;word-break:break-all">${esc(c.code)}</pre></li>`).join('')}</ul>` : '';
  const p = gw.agent.party;
  if (!p) return acts;
  // сделки, где встреча подтверждает акт (аренда), — код только через подпись акта
  const open = gw.agent.deals.agreements().filter(d => { const s = p.deal(d.id); return s && !s.closed && !skip.includes(d.agreement.offer.profile); });
  if (!open.length) return acts;
  return `<h2>Коды встречи</h2><p>Покажите код тому, с кем встречаетесь по сделке, — в момент встречи. Никому больше не передавайте.</p><ul>${
    open.map(d => `<li>${esc(d.agreement.offer.profile)} · ${d.id.slice(0, 18)}…<pre style="white-space:pre-wrap;word-break:break-all">${gw.agent.meetingCode(d.id)}</pre></li>`).join('')}</ul>` + acts;
}

export interface GatewayServerOptions {
  port: number;
  hostname?: string;
  /** Инструменты, открытые всем и всегда (вдобавок к ядру). */
  extraTools?: (gw: Gateway, book: HitBook) => Tool[];
  /** Сферы: ИИ получает их инструменты, когда сфера нужна (поиск по её схеме или aox_open_sphere). */
  spheres?: Sphere[];
  /** Сеть AOX: подключиться сразу (события по сделкам и закрытый баланс). */
  chain?: { did: Did; url: string; chain: string };
  /** Разделы личной страницы человека от сфер. */
  ownerSections?: ((gw: Gateway) => string)[];
  /** Профили, где код встречи выдаётся только подписью акта: общий код по ним не показывать. */
  actProfiles?: string[];
}

export async function startGateway(gw: Gateway, o: GatewayServerOptions) {
  const book = new HitBook();
  const spheres = o.spheres ?? [];
  for (const s of spheres) s.start?.(gw);
  let changed = () => {};
  // client — подключение ИИ (MCP); null — все сферы открыты (A2A-карточка, /aox.md: там список читают один раз)
  const control = (client: string | null): SphereControl => {
    const isOpen = (s: Sphere) => !client || !!s.always || gw.openSpheres(client).includes(s.name);
    const open = (s: Sphere) => { if (client && gw.openSphere(client, s.name)) changed(); };
    return {
      list: () => spheres.map(s => ({ name: s.name, title: s.title, about: s.about, open: isOpen(s), schemas: s.schemas ?? [] })),
      open(name) {
        const s = spheres.find(x => x.name === name);
        if (!s) throw new Error(`нет сферы ${name}; есть: ${spheres.map(x => x.name).join(', ')}`);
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
    if (!tokenOk(req)) return new Response('нужна личная ссылка владельца', { status: 403 });
    const url = new URL(req.url);
    if (req.method === 'POST') {
      const f = await req.formData();
      await gw.decide(String(f.get('id')), f.get('decision') === 'yes').catch(() => {});
      return Response.redirect(`${url.origin}/confirm?token=${encodeURIComponent(gw.ownerToken)}`, 303);
    }
    const rows = gw.confirmations().reverse().map(p => `<li><b>${esc(p.title)}</b> — ${p.status}<pre>${esc(JSON.stringify(p.details, null, 2))}</pre>${p.status === 'pending' ? `
      <form method="post"><input type="hidden" name="id" value="${p.id}"><button name="decision" value="yes">Подтвердить</button> <button name="decision" value="no">Отклонить</button></form>` : ''}</li>`).join('');
    return new Response(`<!doctype html><meta charset="utf-8"><title>AOX — подтверждения</title><body style="font-family:sans-serif;max-width:720px;margin:2em auto">
      <h1>Подтверждения</h1><p>Действия, которые ИИ-агент подготовил от вашего имени.</p><ul>${rows || '<li>нет</li>'}</ul>${meetingSection(gw, o.actProfiles)}${(o.ownerSections ?? []).map(f => f(gw)).join('')}</body>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };

  /** Вход ИИ — только с ключом подключения (Authorization: Bearer <ключ>). */
  const needKey = (h: (req: Request, client: string) => Promise<Response> | Response) => async (req: Request): Promise<Response> => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
    const c = m ? gw.authenticate(m[1]!) : null;
    if (!c) return Response.json({ error: 'нужен ключ подключения: заголовок Authorization: Bearer <ключ>. Ключ выдаёт человек в своём шлюзе (cli client add <имя>).' },
      { status: 401, headers: { 'www-authenticate': 'Bearer realm="aox-gateway"' } });
    return h(req, c.id);
  };

  let base = '';
  const a2a = a2aHandler(gw, () => tools(), () => base);
  const core = () => [...coreTools(gw, book, spheres.length ? control(null) : undefined), ...(o.extraTools?.(gw, book) ?? [])];
  const doc = async () => new Response(aoxDoc(base, core(), spheres.map(s => ({ name: s.name, title: s.title, about: s.about, tools: s.tools(gw, book) }))), { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  const srv = serveParticipant({
    // свой журнал человека (его объявления и отзывы забирают индексаторы) и сообщения сфер (человек — исполнитель)
    keys: gw.agent.keys, handlers: { [MT_LOG_GET]: env => handleLogGet(gw.agent.keys, gw.agent.log, env), ...Object.assign({}, ...spheres.map(s => s.handlers?.(gw) ?? {})) },
    log: gw.agent.log, logFile: Agent.paths(gw.dir).log, port: o.port, hostname: o.hostname ?? '127.0.0.1',
    info: { role: 'gateway', name: 'Шлюз AOX для ИИ-агентов', docs: '/aox.md' },
    routes: { '/mcp': needKey(mcp.fetch), '/confirm': confirmPage, [AGENT_CARD_PATH]: a2a.card, [A2A_PATH]: needKey(a2a.rpc), '/aox.md': doc, '/': doc },
  });
  if (o.chain) await gw.connectChain(o.chain);
  base = `http://${srv.hostname}:${srv.port}`;
  gw.url = base;
  return {
    ...srv,
    url: base,
    mcpUrl: `${base}/mcp`,
    agentCardUrl: `${base}${AGENT_CARD_PATH}`,
    docUrl: `${base}/aox.md`,
    /** Только для человека. */
    confirmUrl: `${base}/confirm?token=${encodeURIComponent(gw.ownerToken)}`,
    stop(force?: boolean) { void mcp.close(); gw.stop(); srv.stop(force); },
  };
}
