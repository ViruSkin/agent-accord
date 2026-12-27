// Канал связи HTTP. spec: 10 §Каналы связи
import { tap } from './tap.ts';
import { replyTo, verifyEnvelope, ReplayGuard, type Channel, type Envelope } from './envelope.ts';
import type { KeyPair } from './identity.ts';

export const MESSAGES_PATH = '/accord/v0/messages';
export const CONTENT_TYPE = 'application/accord+json';
export const MAX_ENVELOPE_BYTES = 1 << 20;
export const MT_ERROR = 'accord.error';

/** Отправка по HTTP: POST конверта, ответ — конверт (200) или ничего (202). */
export class HttpChannel implements Channel {
  constructor(readonly baseUrl: string) {}
  async send(envelope: Envelope): Promise<Envelope | null> {
    // без повторного использования соединения: сервер закрывает простаивающее соединение (idleTimeout), и запрос,
    // ушедший в него в ту же минуту, обрывается — а повторить конверт нельзя, сервер отвергнет его как повтор
    const res = await fetch(new URL(MESSAGES_PATH, this.baseUrl), {
      method: 'POST', headers: { 'content-type': CONTENT_TYPE }, body: JSON.stringify(envelope), keepalive: false,
    });
    if (res.status === 202) return null;
    const text = await res.text();
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text}`);
    return JSON.parse(text) as Envelope;
  }
}

export type Requester = Channel;

export class AccordError extends Error {
  constructor(readonly code: string, readonly detail: string) { super(`${code}: ${detail}`); }
}

/** Запрос с ожиданием ответа: ответ проверяется (подпись, адресат, reply_to, отправитель). */
export async function request(channel: Channel, keys: KeyPair, env: Envelope, expectType?: string): Promise<Envelope> {
  tap({ seen_by: keys.did, dir: 'out', channel: 'http', envelope: env });
  const raw = await channel.send(env);
  if (!raw) throw new Error('ответ не пришёл сразу (202)');
  const v = verifyEnvelope(raw, { self: keys.did });
  if (!v.ok) throw new Error(`ответ не прошёл проверку: ${v.errors.join('; ')}`);
  const res = v.envelope;
  tap({ seen_by: keys.did, dir: 'in', channel: 'http', envelope: res });
  if (res.from !== env.to) throw new Error('ответ не от того, кому писали');
  if (res.reply_to !== env.id) throw new Error('ответ не на это сообщение');
  if (res.type === MT_ERROR) {
    const b = res.body as { code?: string; message?: string };
    throw new AccordError(b.code ?? 'error', b.message ?? '');
  }
  if (expectType && res.type !== expectType) throw new Error(`ожидался ответ ${expectType}, пришёл ${res.type}`);
  return res;
}

export const errorReply = (keys: KeyPair, req: Envelope, code: string, message: string): Envelope =>
  replyTo(keys, req, { type: MT_ERROR, body: { code, message } });

export type MessageHandler = (env: Envelope) => Promise<Envelope | null>;

/** Обработчик HTTP для Bun.serve: проверяет конверт, защищает от повтора, раздаёт по типам. */
export function createMessageServer(keys: KeyPair, handlers: Record<string, MessageHandler>, guard = new ReplayGuard()) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname !== MESSAGES_PATH) return new Response('not found', { status: 404 });
    if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
    const text = await req.text();
    if (text.length > MAX_ENVELOPE_BYTES) return Response.json({ errors: ['слишком большой конверт'] }, { status: 413 });
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return Response.json({ errors: ['не JSON'] }, { status: 400 }); }
    const v = verifyEnvelope(raw, { self: keys.did });
    if (!v.ok) return Response.json({ errors: v.errors }, { status: 400 });
    const env = v.envelope;
    if (!guard.accept(env)) return Response.json({ errors: ['повтор сообщения'] }, { status: 409 });
    tap({ seen_by: keys.did, dir: 'in', channel: 'http', envelope: env });
    const h = handlers[env.type];
    let out: Envelope | null;
    try {
      out = h ? await h(env) : errorReply(keys, env, 'unknown_type', `неизвестный тип ${env.type}`);
    } catch (err) {
      out = err instanceof AccordError ? errorReply(keys, env, err.code, err.detail) : errorReply(keys, env, 'internal', (err as Error).message);
    }
    if (!out) return new Response(null, { status: 202 });
    tap({ seen_by: keys.did, dir: 'out', channel: 'http', envelope: out });
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': CONTENT_TYPE } });
  };
}
