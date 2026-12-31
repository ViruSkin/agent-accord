// Message envelope. spec: 10
import { canonicalBytes, assertAccordJson, type Json } from './canonical.ts';
import { isDid, signBytes, signBytesApart, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';

export const ENVELOPE_VERSION = 0;
export const ENVELOPE_SIG_DOMAIN = 'accord/envelope/v0\n';
export const DEFAULT_TTL_MS = 5 * 60_000;
export const MAX_TTL_MS = 3600_000;
export const DEFAULT_SKEW_MS = 2 * 60_000;

export interface UnsignedEnvelope {
  v: 0;
  id: string;            // random 16 bytes, base64url
  from: Did;
  to: Did;
  type: string;
  reply_to: string | null;
  created_at: string;
  expires_at: string;
  body: Json;
}
export interface Envelope extends UnsignedEnvelope { sig: string }
/** `to` of a portion of a public journal that is the same for all of its subscribers and is signed once (spec 10 §WebSocket). Accepted only inside a subscription. */
export const ALL_SUBSCRIBERS = null as unknown as Did;
const SHARED_TYPE = 'accord.log.push';

const FIELDS = ['v', 'id', 'from', 'to', 'type', 'reply_to', 'created_at', 'expires_at', 'body'] as const;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const TYPE_RE = /^[a-z0-9][a-z0-9._-]*$/;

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

function unsigned(keys: KeyPair, input: NewEnvelope): UnsignedEnvelope {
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
  if (errors.length) throw new TypeError(`invalid envelope: ${errors.join('; ')}`);
  return u;
}
export function createEnvelope(keys: KeyPair, input: NewEnvelope): Envelope {
  const u = unsigned(keys, input);
  return { ...u, sig: toB64u(signBytes(keys, envelopeSigningBytes(u))) };
}
/** For events to many subscribers: does not hold up the participant while a root key set signs. */
export async function createEnvelopeApart(keys: KeyPair, input: NewEnvelope, urgent = false): Promise<Envelope> {
  const u = unsigned(keys, input);
  return { ...u, sig: toB64u(await signBytesApart(keys, envelopeSigningBytes(u), urgent)) };
}

/** Reply to a message: addressed to the sender, refers to its id. */
export const replyTo = (keys: KeyPair, request: Envelope, input: Omit<NewEnvelope, 'to' | 'reply_to'>): Envelope =>
  createEnvelope(keys, { ...input, to: request.from, reply_to: request.id });

/** The same for a participant with a root key set: it goes on answering others while it signs. */
export const replyToApart = (keys: KeyPair, request: Envelope, input: Omit<NewEnvelope, 'to' | 'reply_to'>): Promise<Envelope> =>
  createEnvelopeApart(keys, { ...input, to: request.from, reply_to: request.id });

export interface VerifyEnvelopeOptions {
  /** Recipient's identity. If set, `to` must match it. */
  self?: Did;
  /** We are inside a subscription to the sender's journal: a portion for all subscribers is for us too. */
  subscribed?: boolean;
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
  try { sig = fromB64u(e.sig); } catch { return { ok: false, errors: ['sig: not base64url'] }; }
  // an envelope is a live message: a signature by the previous set after a known key rotation is not accepted (spec 01
  // §Key rotation)
  if (!verifyBytes(e.from, sig, envelopeSigningBytes(e), { live: true })) return { ok: false, errors: ['sig: the signature does not match or the sender keys have been rotated'] };

  const now = (opts.now ?? new Date()).getTime();
  const created = Date.parse(e.created_at), expires = Date.parse(e.expires_at);
  const skew = opts.maxSkewMs ?? DEFAULT_SKEW_MS;
  if (opts.self && e.to !== opts.self && !(e.to === ALL_SUBSCRIBERS && opts.subscribed)) errors.push('to: the message is not addressed to us');
  if (expires <= created) errors.push('expires_at: must be later than created_at');
  if (expires - created > (opts.maxTtlMs ?? MAX_TTL_MS)) errors.push('expires_at: the lifetime is too long');
  if (created > now + skew) errors.push('created_at: from the future');
  if (expires < now - skew) errors.push('expires_at: the message has expired');
  return errors.length ? { ok: false, errors } : { ok: true, envelope: e };
}

/** Parsing a message from a channel (HTTP request body, WebSocket frame). */
export function parseEnvelope(text: string, opts?: VerifyEnvelopeOptions): EnvelopeResult {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, errors: ['not JSON'] }; }
  return verifyEnvelope(raw, opts);
}

/**
 * Replay protection: remembers (from, id) until the message expires. The memory does not survive a restart, so a message created
 * before the guard is not accepted: it may already have been handled by the previous process (spec 10 §Replay).
 */
export class ReplayGuard {
  private seen = new Map<string, number>();
  constructor(private readonly skewMs = DEFAULT_SKEW_MS, private readonly since = Date.now()) {}

  /** true — the message is new (and now remembered), false — already seen. */
  accept(e: Envelope, now: Date = new Date()): boolean {
    this.prune(now);
    if (Date.parse(e.created_at) < this.since) return false;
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

/** Communication channel (ADR 0003). Implemented by participants: HTTP API, WebSocket. */
export interface Channel {
  /** Send a message. Returns the reply if the channel is synchronous and the reply came at once. */
  send(envelope: Envelope): Promise<Envelope | null>;
}

function structuralErrors(r: unknown, signed: boolean): string[] {
  const e: string[] = [];
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return ['the envelope must be an object'];
  const o = r as Record<string, unknown>;
  const allowed = new Set<string>([...FIELDS, ...(signed ? ['sig'] : [])]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) e.push(`${k}: extra field`);
  for (const k of allowed) if (!(k in o)) e.push(`${k}: missing`);
  if (e.length) return e;
  if (o.v !== ENVELOPE_VERSION) e.push(`v: expected ${ENVELOPE_VERSION}`);
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) e.push('id: 16 bytes in base64url');
  if (!isDid(o.from)) e.push('from: not a did:accord');
  if (!isDid(o.to) && !(o.to === ALL_SUBSCRIBERS && o.type === SHARED_TYPE && o.reply_to === null)) e.push('to: not a did:accord');
  if (typeof o.type !== 'string' || !TYPE_RE.test(o.type)) e.push('type: a string of [a-z0-9._-]');
  if (o.reply_to !== null && (typeof o.reply_to !== 'string' || !ID_RE.test(o.reply_to))) e.push('reply_to: a message id or null');
  for (const k of ['created_at', 'expires_at'] as const)
    if (!isTime(o[k])) e.push(`${k}: RFC 3339 in UTC`);
  try { assertAccordJson(o.body, 'body'); } catch (err) { e.push((err as Error).message); }
  if (signed && typeof o.sig !== 'string') e.push('sig: a string');
  return e;
}
