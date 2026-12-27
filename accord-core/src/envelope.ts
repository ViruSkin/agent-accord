// Конверт сообщения. spec: 10
import { canonicalBytes, assertAccordJson, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const ENVELOPE_VERSION = 0;
export const ENVELOPE_SIG_DOMAIN = 'accord/envelope/v0\n';
export const DEFAULT_TTL_MS = 5 * 60_000;
export const MAX_TTL_MS = 24 * 3600_000;
export const DEFAULT_SKEW_MS = 2 * 60_000;

export interface UnsignedEnvelope {
  v: 0;
  id: string;            // случайные 16 байт, base64url
  from: Did;
  to: Did;
  type: string;
  reply_to: string | null;
  created_at: string;
  expires_at: string;
  body: Json;
}
export interface Envelope extends UnsignedEnvelope { sig: string }

const FIELDS = ['v', 'id', 'from', 'to', 'type', 'reply_to', 'created_at', 'expires_at', 'body'] as const;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const TYPE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function envelopeSigningBytes(e: UnsignedEnvelope): Uint8Array {
  const u: Record<string, unknown> = {};
  for (const k of FIELDS) u[k] = e[k];
  return concat(utf8(ENVELOPE_SIG_DOMAIN), canonicalBytes(u));
}

export const newMessageId = (): string => toB64u(crypto.getRandomValues(new Uint8Array(16)));

export interface NewEnvelope {
  to: Did;
  type: string;
  body: Json;
  reply_to?: string | null;
  ttlMs?: number;
  now?: Date;
  id?: string;
}

export function createEnvelope(keys: KeyPair, input: NewEnvelope): Envelope {
  const now = input.now ?? new Date();
  const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
  const u: UnsignedEnvelope = {
    v: ENVELOPE_VERSION,
    id: input.id ?? newMessageId(),
    from: keys.did,
    to: input.to,
    type: input.type,
    reply_to: input.reply_to ?? null,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttl).toISOString(),
    body: input.body,
  };
  const errors = structuralErrors(u, false);
  if (errors.length) throw new TypeError(`некорректный конверт: ${errors.join('; ')}`);
  return { ...u, sig: toB64u(signBytes(keys, envelopeSigningBytes(u))) };
}

/** Ответ на сообщение: адресован отправителю, ссылается на его id. */
export const replyTo = (keys: KeyPair, request: Envelope, input: Omit<NewEnvelope, 'to' | 'reply_to'>): Envelope =>
  createEnvelope(keys, { ...input, to: request.from, reply_to: request.id });

export interface VerifyEnvelopeOptions {
  /** Идентичность получателя. Если задана, `to` обязан совпадать. */
  self?: Did;
  now?: Date;
  maxSkewMs?: number;
  maxTtlMs?: number;
}

export type EnvelopeResult = { ok: true; envelope: Envelope } | { ok: false; errors: string[] };

export function verifyEnvelope(raw: unknown, opts: VerifyEnvelopeOptions = {}): EnvelopeResult {
  const errors = structuralErrors(raw, true);
  if (errors.length) return { ok: false, errors };
  const e = raw as Envelope;

  let sig: Uint8Array;
  try { sig = fromB64u(e.sig); } catch { return { ok: false, errors: ['sig: не base64url'] }; }
  // конверт — живое сообщение: подпись прежним набором после известной смены ключей не принимается (spec 01 §Смена ключей)
  if (!verifyBytes(e.from, sig, envelopeSigningBytes(e), { live: true })) return { ok: false, errors: ['sig: подпись не сходится или ключи отправителя сменены'] };

  const now = (opts.now ?? new Date()).getTime();
  const created = Date.parse(e.created_at), expires = Date.parse(e.expires_at);
  const skew = opts.maxSkewMs ?? DEFAULT_SKEW_MS;
  if (opts.self && e.to !== opts.self) errors.push('to: сообщение адресовано не нам');
  if (expires <= created) errors.push('expires_at: должно быть позже created_at');
  if (expires - created > (opts.maxTtlMs ?? MAX_TTL_MS)) errors.push('expires_at: слишком долгий срок жизни');
  if (created > now + skew) errors.push('created_at: из будущего');
  if (expires < now - skew) errors.push('expires_at: сообщение просрочено');
  return errors.length ? { ok: false, errors } : { ok: true, envelope: e };
}

/** Разбор сообщения из канала (тело HTTP-запроса, кадр WebSocket). */
export function parseEnvelope(text: string, opts?: VerifyEnvelopeOptions): EnvelopeResult {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, errors: ['не JSON'] }; }
  return verifyEnvelope(raw, opts);
}

/** Защита от повтора: помнит (from, id) до истечения сообщения. В памяти; участник МОЖЕТ сделать свою. */
export class ReplayGuard {
  private seen = new Map<string, number>();
  constructor(private readonly skewMs = DEFAULT_SKEW_MS) {}

  /** true — сообщение новое (и теперь запомнено), false — уже было. */
  accept(e: Envelope, now: Date = new Date()): boolean {
    this.prune(now);
    const key = `${e.from} ${e.id}`;
    if (this.seen.has(key)) return false;
    this.seen.set(key, Date.parse(e.expires_at) + this.skewMs);
    return true;
  }

  prune(now: Date = new Date()): void {
    const t = now.getTime();
    for (const [k, until] of this.seen) if (until < t) this.seen.delete(k);
  }

  get size(): number { return this.seen.size; }
}

/** Канал связи (ADR 0003). Реализуют участники: HTTP API, WebSocket. */
export interface Channel {
  /** Отправить сообщение. Возвращает ответ, если канал синхронный и ответ пришёл сразу. */
  send(envelope: Envelope): Promise<Envelope | null>;
}

function structuralErrors(r: unknown, signed: boolean): string[] {
  const e: string[] = [];
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return ['конверт должен быть объектом'];
  const o = r as Record<string, unknown>;
  const allowed = new Set<string>([...FIELDS, ...(signed ? ['sig'] : [])]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) e.push(`${k}: лишнее поле`);
  for (const k of allowed) if (!(k in o)) e.push(`${k}: отсутствует`);
  if (e.length) return e;
  if (o.v !== ENVELOPE_VERSION) e.push(`v: ожидается ${ENVELOPE_VERSION}`);
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) e.push('id: 16 байт в base64url');
  if (!isDid(o.from)) e.push('from: не did:accord');
  if (!isDid(o.to)) e.push('to: не did:accord');
  if (typeof o.type !== 'string' || !TYPE_RE.test(o.type)) e.push('type: строка [a-z0-9._-]');
  if (o.reply_to !== null && (typeof o.reply_to !== 'string' || !ID_RE.test(o.reply_to))) e.push('reply_to: id сообщения или null');
  for (const k of ['created_at', 'expires_at'] as const)
    if (typeof o[k] !== 'string' || !TIME_RE.test(o[k] as string) || Number.isNaN(Date.parse(o[k] as string))) e.push(`${k}: RFC 3339 в UTC`);
  try { assertAccordJson(o.body, 'body'); } catch (err) { e.push((err as Error).message); }
  if (signed && typeof o.sig !== 'string') e.push('sig: строка');
  return e;
}
