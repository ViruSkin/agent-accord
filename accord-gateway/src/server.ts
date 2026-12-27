// Служба шлюза: MCP для ИИ-агентов, страница подтверждений для человека, карточка участника.
import { serveParticipant, MT_LOG_GET, handleLogGet, replyTo, isDid, type Did, type Json } from 'accord-core';
import { MT_SURFACE_WATCH, MT_SURFACE_REQUEST, MT_SURFACE_ANSWER, MT_SURFACE_ANSWERED } from './ap2/surface.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import type { Gateway } from './gateway.ts';
import { coreTools, HitBook, type Tool, type Sphere, type SphereControl } from './tools.ts';
import { mcpHandler } from './mcp.ts';
import { a2aHandler, AGENT_CARD_PATH, A2A_PATH } from './a2a.ts';
import { accordDoc } from './doc.ts';

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/**
 * Подписанные акты (выдачи, возврата): на встрече по ближнему каналу (ADR 0026) устройство человека подтверждает
 * только их. Кодов для показа нет: подтверждение встречи подписывается на вызов той стороны, что рядом.
 */
/** Открытые мандаты AP2: что человек разрешил ИИ без подтверждения; отозвать — сразу. */
function mandatesSection(gw: Gateway, token: string): string {
  const list = gw.ap2.active();
  if (!list.length) return '';
  return `<h2>Разрешено ИИ без подтверждения (AP2)</h2><ul>${list.map(m => `<li><b>${esc(m.title)}</b> · потрачено ${m.usage.total_amount / 100}, платежей ${m.usage.total_uses}<ul>${m.summary.map(s => `<li>${esc(s)}</li>`).join('')}</ul>
    <form method="post" action="/confirm?token=${encodeURIComponent(token)}"><input type="hidden" name="revoke" value="${esc(m.ref)}"><button>Отозвать</button></form></li>`).join('')}</ul>`;
}

function actsSection(gw: Gateway): string {
  const signed = gw.signedActs();
  return signed.length ? `<h2>Подписанные акты</h2><p>Встреча будет подтверждена только под эти акты.</p><ul>${signed.map(a => `<li>${esc(a.title)} · ${esc(a.at)}</li>`).join('')}</ul>` : '';
}

export interface GatewayServerOptions {
  port: number;
  hostname?: string;
  /** Инструменты, открытые всем и всегда (вдобавок к ядру). */
  extraTools?: (gw: Gateway, book: HitBook) => Tool[];
  /** Сферы: ИИ получает их инструменты, когда сфера нужна (поиск по её схеме или accord_open_sphere). */
  spheres?: Sphere[];
  /** Сеть Accord: подключиться сразу (события по сделкам и закрытый баланс). */
  chain?: { did: Did; url: string; chain: string };
  /** Разделы личной страницы человека от сфер. */
  ownerSections?: ((gw: Gateway) => string)[];
}

export async function startGateway(gw: Gateway, o: GatewayServerOptions) {
  const book = new HitBook();
  const spheres = o.spheres ?? [];
  for (const s of spheres) s.start?.(gw);
  let changed = () => {};
  // client — подключение ИИ (MCP); null — все сферы открыты (A2A-карточка, /accord.md: там список читают один раз)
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
      if (f.get('revoke')) { try { gw.ap2.revoke(String(f.get('revoke'))); } catch { /* уже нет */ } }
      else await gw.decide(String(f.get('id')), f.get('decision') === 'yes').catch(() => {});
      return Response.redirect(`${url.origin}/confirm?token=${encodeURIComponent(gw.ownerToken)}`, 303);
    }
    const rows = gw.confirmations().reverse().map(p => `<li><b>${esc(p.title)}</b> — ${p.status}<pre>${esc(JSON.stringify(p.details, null, 2))}</pre>${p.status === 'pending' && p.device ? '<p>Подтвердите на своём устройстве.</p>' : ''}${p.status === 'pending' && !p.device ? `
      <form method="post"><input type="hidden" name="id" value="${p.id}"><button name="decision" value="yes">Подтвердить</button> <button name="decision" value="no">Отклонить</button></form>` : ''}</li>`).join('');
    return new Response(`<!doctype html><meta charset="utf-8"><title>Accord — подтверждения</title><body style="font-family:sans-serif;max-width:720px;margin:2em auto">
      <h1>Подтверждения</h1><p>Действия, которые ИИ-агент подготовил от вашего имени.</p><ul>${rows || '<li>нет</li>'}</ul>${mandatesSection(gw, gw.ownerToken)}${actsSection(gw)}${(o.ownerSections ?? []).map(f => f(gw)).join('')}</body>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };

  /** Вход ИИ — только с ключом подключения (Authorization: Bearer <ключ>). */
  const needKey = (h: (req: Request, client: string) => Promise<Response> | Response) => async (req: Request): Promise<Response> => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
    const c = m ? gw.authenticate(m[1]!) : null;
    if (!c) return Response.json({ error: 'нужен ключ подключения: заголовок Authorization: Bearer <ключ>. Ключ выдаёт человек в своём шлюзе (cli client add <имя>).' },
      { status: 401, headers: { 'www-authenticate': 'Bearer realm="accord-gateway"' } });
    return h(req, c.id);
  };

  /**
   * Подключить устройство человека (ADR 0069) — только по личной ссылке: POST { device: did } → удостоверение человека
   * на ключ устройства от верификатора, выдавшего паспорт.
   */
  const enroll = async (req: Request): Promise<Response> => {
    if (!tokenOk(req)) return new Response('нужна личная ссылка владельца', { status: 403 });
    if (req.method !== 'POST') return new Response('POST { device }', { status: 405 });
    const b = await req.json().catch(() => null) as { device?: unknown } | null;
    if (!isDid(b?.device)) return Response.json({ error: 'device: did ключа устройства' }, { status: 400 });
    try { return Response.json({ user_credential: await gw.ap2.enrollDevice(b.device), gateway: gw.did }); }
    catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }); }
  };

  let base = '';
  const a2a = a2aHandler(gw, () => tools(), () => base);
  const core = () => [...coreTools(gw, book, spheres.length ? control(null) : undefined), ...(o.extraTools?.(gw, book) ?? [])];
  const doc = async () => new Response(accordDoc(base, core(), spheres.map(s => ({ name: s.name, title: s.title, about: s.about, tools: s.tools(gw, book) }))), { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  const srv = serveParticipant({
    // свой журнал человека (его объявления и отзывы забирают индексаторы) и сообщения сфер (человек — исполнитель)
    keys: gw.agent.keys, handlers: { [MT_LOG_GET]: env => handleLogGet(gw.agent.keys, gw.agent.log, env), ...Object.assign({}, ...spheres.map(s => s.handlers?.(gw) ?? {})),
      // ответ устройства человека на запрос делегирования: подписанные мандаты или отказ
      [MT_SURFACE_ANSWER]: async env => {
        const b = (env.body ?? {}) as { id?: unknown; vp_token?: unknown; decline?: unknown };
        await gw.ap2.answerDelegation(env.from, String(b.id ?? ''), b.decline === true ? null : String(b.vp_token ?? ''));
        return replyTo(gw.agent.keys, env, { type: MT_SURFACE_ANSWERED, body: { id: String(b.id ?? ''), ok: true } });
      } },
    // устройство человека подписывается на запросы: сначала ждущие, затем новые — в момент появления
    streams: { [MT_SURFACE_WATCH]: (env, send) => {
      if (gw.ap2.device()?.did !== env.from) throw new Error('это не подключённое устройство человека');
      const pending = gw.ap2.pendingDelegations();
      send('ap2.surface.hello', { pending: pending.length });
      for (const r of pending) send(MT_SURFACE_REQUEST, r as unknown as Json);
      return gw.ap2.onDelegation(r => send(MT_SURFACE_REQUEST, r as unknown as Json));
    } },
    log: gw.agent.log, logFile: Agent.paths(gw.dir).log, port: o.port, hostname: o.hostname ?? '127.0.0.1',
    info: { role: 'gateway', name: 'Шлюз Accord для ИИ-агентов', docs: '/accord.md' },
    routes: { '/mcp': needKey(mcp.fetch), '/confirm': confirmPage, '/surface/enroll': enroll, [AGENT_CARD_PATH]: a2a.card, [A2A_PATH]: needKey(a2a.rpc), '/accord.md': doc, '/': doc },
  });
  if (o.chain) await gw.connectChain(o.chain);
  base = `http://${srv.hostname}:${srv.port}`;
  gw.url = base;
  return {
    ...srv,
    url: base,
    mcpUrl: `${base}/mcp`,
    agentCardUrl: `${base}${AGENT_CARD_PATH}`,
    docUrl: `${base}/accord.md`,
    /** Только для человека. */
    confirmUrl: `${base}/confirm?token=${encodeURIComponent(gw.ownerToken)}`,
    stop(force?: boolean) { void mcp.close(); gw.stop(); srv.stop(force); },
  };
}
