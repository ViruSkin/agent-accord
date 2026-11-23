// Котировка: подписанное обязательство узла держать условия до срока. spec: 04 §Котировка
import { canonicalBytes, assertAoxJson, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const MT_QUOTE_REQUEST = 'node.quote.request';
export const MT_QUOTE = 'node.quote';
export const QUOTE_SIG_DOMAIN = 'aox/quote/v0\n';

export interface UnsignedQuote {
  v: 0;
  id: string;
  issuer: Did;        // кто обещает (магазин, служба доставки…)
  to: Did;            // кому выдана
  profile: string;    // профиль сферы, по которому составлены условия
  request: Json;      // что спросили
  terms: Json;        // что обещано
  issued_at: string;
  expires_at: string; // до этого момента условия держатся (в том числе резерв)
}
export interface Quote extends UnsignedQuote { sig: string }

const FIELDS = ['v', 'id', 'issuer', 'to', 'profile', 'request', 'terms', 'issued_at', 'expires_at'] as const;

export function quoteSigningBytes(q: UnsignedQuote): Uint8Array {
  const u: Record<string, unknown> = {};
  for (const k of FIELDS) u[k] = q[k];
  return concat(utf8(QUOTE_SIG_DOMAIN), canonicalBytes(u));
}

export function signQuote(keys: KeyPair, input: { to: Did; profile: string; request: Json; terms: Json; ttlMs: number; now?: Date; id?: string }): Quote {
  assertAoxJson(input.request); assertAoxJson(input.terms);
  const now = input.now ?? new Date();
  const u: UnsignedQuote = { v: 0, id: input.id ?? toB64u(crypto.getRandomValues(new Uint8Array(16))), issuer: keys.did, to: input.to, profile: input.profile,
    request: input.request, terms: input.terms, issued_at: now.toISOString(), expires_at: new Date(now.getTime() + input.ttlMs).toISOString() };
  return { ...u, sig: toB64u(signBytes(keys.secretKey, quoteSigningBytes(u))) };
}

export function verifyQuote(raw: unknown, opts: { now?: Date; issuer?: Did; to?: Did } = {}): { ok: true; quote: Quote } | { ok: false; errors: string[] } {
  const q = raw as Quote;
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['котировка — объект'] };
  const e: string[] = [];
  for (const k of Object.keys(q)) if (![...FIELDS, 'sig'].includes(k as never)) e.push(`${k}: лишнее поле`);
  if (q.v !== 0 || typeof q.id !== 'string' || !isDid(q.issuer) || !isDid(q.to) || typeof q.profile !== 'string') e.push('структура котировки');
  if (Number.isNaN(Date.parse(q.issued_at)) || Number.isNaN(Date.parse(q.expires_at))) e.push('сроки');
  if (e.length) return { ok: false, errors: e };
  let sig: Uint8Array;
  try { sig = fromB64u(q.sig); } catch { return { ok: false, errors: ['sig'] }; }
  if (sig.length !== 64 || !verifyBytes(q.issuer, sig, quoteSigningBytes(q))) return { ok: false, errors: ['подпись котировки не сходится'] };
  if (opts.issuer && q.issuer !== opts.issuer) e.push('котировка не от того узла');
  if (opts.to && q.to !== opts.to) e.push('котировка выдана не нам');
  if (opts.now && Date.parse(q.expires_at) <= opts.now.getTime()) e.push('котировка просрочена');
  return e.length ? { ok: false, errors: e } : { ok: true, quote: q };
}
