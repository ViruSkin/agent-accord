// Служба шлюза: MCP для ИИ-агентов, страница подтверждений для человека, карточка участника.
import { serveParticipant, type Did } from 'aox-core';
import type { Gateway } from './gateway.ts';
import { coreTools, HitBook, type Tool } from './tools.ts';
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
  const acts = signed.length ? `<h2>Подписанные акты</h2><p>Покажите код арендодателю — он подтверждает именно этот акт.</p><ul>${signed.map(c => `<li>${esc(c.title)} · ${esc(c.at)}<pre style="white-space:pre-wrap;word-break:break-all">${esc(c.code)}</pre></li>`).join('')}</ul>` : '';
  const p = gw.agent.party;
  if (!p) return acts;
  // сделки, где встреча подтверждает акт (аренда), — код только через подпись акта
  const open = gw.agent.deals.agreements().filter(d => { const s = p.deal(d.id); return s && !s.closed && !skip.includes(d.agreement.offer.profile); });
  if (!open.length) return acts;
  return `<h2>Коды встречи</h2><p>Покажите код при встрече: курьеру — когда забираете заказ, водителю — при посадке. Никому больше не передавайте.</p><ul>${
    open.map(d => `<li>${esc(d.agreement.offer.profile)} · ${d.id.slice(0, 18)}…<pre style="white-space:pre-wrap;word-break:break-all">${gw.agent.meetingCode(d.id)}</pre></li>`).join('')}</ul>` + acts;
}

export interface GatewayServerOptions {
  port: number;
  hostname?: string;
  /** Инструменты сфер (например, покупка с доставкой). */
  extraTools?: (gw: Gateway, book: HitBook) => Tool[];
  /** Сеть AOX: подключиться сразу (события по сделкам и закрытый баланс). */
  chain?: { did: Did; url: string; chain: string };
  /** Разделы личной страницы человека от сфер (например, код встречи для посадки в такси). */
  ownerSections?: ((gw: Gateway) => string)[];
  /** Профили, где код встречи выдаётся только подписью акта (например, аренда): общий код по ним не показывать. */
  actProfiles?: string[];
}

export async function startGateway(gw: Gateway, o: GatewayServerOptions) {
  const book = new HitBook();
  const tools = () => [...coreTools(gw, book), ...(o.extraTools?.(gw, book) ?? [])];
  const mcp = mcpHandler(gw, tools);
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
  const needKey = (h: (req: Request) => Promise<Response> | Response) => async (req: Request): Promise<Response> => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
    if (!m || !gw.authenticate(m[1]!)) return Response.json({ error: 'нужен ключ подключения: заголовок Authorization: Bearer <ключ>. Ключ выдаёт человек в своём шлюзе (cli client add <имя>).' },
      { status: 401, headers: { 'www-authenticate': 'Bearer realm="aox-gateway"' } });
    return h(req);
  };

  let base = '';
  const a2a = a2aHandler(gw, tools, () => base);
  const doc = async () => new Response(aoxDoc(base, tools()), { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  const srv = serveParticipant({
    keys: gw.agent.keys, handlers: {}, port: o.port, hostname: o.hostname ?? '127.0.0.1',
    info: { role: 'gateway', name: 'Шлюз AOX для ИИ-агентов', docs: '/aox.md' },
    routes: { '/mcp': needKey(mcp.fetch), '/confirm': confirmPage, [AGENT_CARD_PATH]: a2a.card, [A2A_PATH]: needKey(a2a.rpc), '/aox.md': doc, '/': doc },
  });
  if (o.chain) await gw.connectChain(o.chain);
  base = `http://${srv.hostname}:${srv.port}`;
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
