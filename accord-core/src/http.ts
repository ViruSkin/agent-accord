// HTTP channel. spec: 10 §Channels
import { tap } from './tap.ts';
import { replyTo, verifyEnvelope, ReplayGuard, type Channel, type Envelope } from './envelope.ts';
import type { KeyPair } from './identity.ts';
import { concat } from './bytes.ts';

export const MESSAGES_PATH = '/accord/v0/messages';
export const CONTENT_TYPE = 'application/accord+json';
export const MAX_ENVELOPE_BYTES = 1 << 20;
export const MT_ERROR = 'accord.error';

/** Sending over HTTP: POST of an envelope, the response is an envelope (200) or nothing (202). */
export class HttpChannel implements Channel {
  constructor(readonly baseUrl: string) {}
  async send(envelope: Envelope): Promise<Envelope | null> {
    // no connection reuse: the server closes an idle connection (idleTimeout), and a request
    // sent into it at that minute breaks off — and the envelope cannot be repeated, the server would reject it as a replay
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

/** A request that waits for a reply: the reply is verified (signature, addressee, reply_to, sender). */
export async function request(channel: Channel, keys: KeyPair, env: Envelope, expectType?: string): Promise<Envelope> {
  tap({ seen_by: keys.did, dir: 'out', channel: 'http', envelope: env });
  const raw = await channel.send(env);
  if (!raw) throw new Error('the reply did not come at once (202)');
  const v = verifyEnvelope(raw, { self: keys.did });
  if (!v.ok) throw new Error(`the reply failed verification: ${v.errors.join('; ')}`);
  const res = v.envelope;
  tap({ seen_by: keys.did, dir: 'in', channel: 'http', envelope: res });
  if (res.from !== env.to) throw new Error('the reply is not from the one we wrote to');
  if (res.reply_to !== env.id) throw new Error('the reply is not to this message');
  if (res.type === MT_ERROR) {
    const b = res.body as { code?: string; message?: string };
    throw new AccordError(b.code ?? 'error', b.message ?? '');
  }
  if (expectType && res.type !== expectType) throw new Error(`expected reply ${expectType}, got ${res.type}`);
  return res;
}

export const errorReply = (keys: KeyPair, req: Envelope, code: string, message: string): Envelope =>
  replyTo(keys, req, { type: MT_ERROR, body: { code, message } });

/** Request body as text, at most max bytes: a larger one is not read to the end. null — too large. */
export async function readCapped(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  if (!req.body) return '';
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const p of req.body as unknown as AsyncIterable<Uint8Array>) { n += p.length; if (n > max) return null; parts.push(p); }
  return new TextDecoder().decode(concat(...parts));
}
/** Text of an unexpected error for the other side: our own messages as they are; system errors (with file paths and the like) — only in our output. */
export function publicError(err: unknown): string {
  const e = err as Error & { code?: unknown };
  if (e?.constructor === Error && e.code === undefined) return e.message;
  console.error(e);
  return 'internal error';
}

export type MessageHandler = (env: Envelope) => Promise<Envelope | null>;

/** HTTP handler for Bun.serve: verifies the envelope, protects against replay, dispatches by type. */
export function createMessageServer(keys: KeyPair, handlers: Record<string, MessageHandler>, guard = new ReplayGuard()) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname !== MESSAGES_PATH) return new Response('not found', { status: 404 });
    if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
    // early data can be replayed by anyone who has seen it (spec 10 §Channels): the client repeats after the handshake
    if (req.headers.get('early-data') === '1') return new Response('too early', { status: 425 });
    const text = await readCapped(req, MAX_ENVELOPE_BYTES);
    if (text === null) return Response.json({ errors: ['the envelope is too large'] }, { status: 413 });
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return Response.json({ errors: ['not JSON'] }, { status: 400 }); }
    const v = verifyEnvelope(raw, { self: keys.did });
    if (!v.ok) return Response.json({ errors: v.errors }, { status: 400 });
    const env = v.envelope;
    if (!guard.accept(env)) return Response.json({ errors: ['the message is a repeat or was created before we started: send a new one'] }, { status: 409 });
    tap({ seen_by: keys.did, dir: 'in', channel: 'http', envelope: env });
    const h = handlers[env.type];
    let out: Envelope | null;
    try {
      out = h ? await h(env) : errorReply(keys, env, 'unknown_type', `unknown type ${env.type}`);
    } catch (err) {
      out = err instanceof AccordError ? errorReply(keys, env, err.code, err.detail) : errorReply(keys, env, 'internal', publicError(err));
    }
    if (!out) return new Response(null, { status: 202 });
    tap({ seen_by: keys.did, dir: 'out', channel: 'http', envelope: out });
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': CONTENT_TYPE } });
  };
}
