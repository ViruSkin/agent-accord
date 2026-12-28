// Quote: a node's signed commitment to keep the terms until a deadline. spec: 04 §Quote
import { canonicalBytes, assertAccordJson, type Json } from './canonical.ts';
import { historyFor, isDid, signBytes, verifyBytes, type Did, type KeyHistories, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';

export const MT_QUOTE_REQUEST = 'node.quote.request';
export const MT_QUOTE = 'node.quote';
export const QUOTE_SIG_DOMAIN = 'accord/quote/v0\n';

export interface UnsignedQuote {
  v: 0;
  id: string;
  issuer: Did;        // who promises (a shop, a carrier…)
  to: Did;            // whom it is issued to
  profile: string;    // the sphere profile the terms follow
  request: Json;      // what was asked
  terms: Json;        // what is promised
  issued_at: string;
  expires_at: string; // the terms hold until this moment (including the reserve)
}
export interface Quote extends UnsignedQuote { sig: string }

const FIELDS = ['v', 'id', 'issuer', 'to', 'profile', 'request', 'terms', 'issued_at', 'expires_at'] as const;

export function quoteSigningBytes(q: UnsignedQuote): Uint8Array {
  const u: Record<string, unknown> = {};
  for (const k of FIELDS) u[k] = q[k];
  return concat(utf8(QUOTE_SIG_DOMAIN), canonicalBytes(u));
}

/**
 * Deal key binding (spec 07 §Anonymous review): "deal key deal_key is mine", signed by the quote's issuer without
 * the addressee and the terms. It links a party to the key of its role without disclosing whom the quote was for.
 */
/** at — when the link was made (the issue time of the quote). */
export interface DealKeyBinding { issuer: Did; deal_key: Did; at: string; sig: string }
export const DEAL_KEY_DOMAIN = 'accord/deal-key/v2\n';
const bindingBytes = (issuer: Did, key: Did, at: string) => concat(utf8(DEAL_KEY_DOMAIN), canonicalBytes({ at, deal_key: key, issuer }));
export function verifyDealKeyBinding(raw: unknown, o: KeyHistories = {}): DealKeyBinding | null {
  const b = raw as DealKeyBinding;
  if (!b || typeof b !== 'object' || !isDid(b.issuer) || !isDid(b.deal_key) || !isTime(b.at) || typeof b.sig !== 'string') return null;
  try { return verifyBytes(b.issuer, fromB64u(b.sig), bindingBytes(b.issuer, b.deal_key, b.at), { at: b.at, ...historyFor(o, b.issuer) }) ? { issuer: b.issuer, deal_key: b.deal_key, at: b.at, sig: b.sig } : null; } catch { return null; }
}
/** Deal key binding from a quote (if the quote carries it). */
export function dealKeyBinding(q: Quote, o: KeyHistories = {}): DealKeyBinding | null {
  const t = q.terms as { deal_key?: unknown; deal_key_proof?: unknown } | null;
  return t && isDid(t.deal_key) && typeof t.deal_key_proof === 'string' ? verifyDealKeyBinding({ issuer: q.issuer, deal_key: t.deal_key, at: q.issued_at, sig: t.deal_key_proof }, o) : null;
}

export function signQuote(keys: KeyPair, input: { to: Did; profile: string; request: Json; terms: Json; ttlMs: number; now?: Date; id?: string }): Quote {
  assertAccordJson(input.request); assertAccordJson(input.terms);
  const now = input.now ?? new Date();
  // the deal key in the terms comes with a binding: a "the key is mine" signature without the addressee (for anonymous
  // reviews about us)
  const t = input.terms as Record<string, Json> | null;
  if (t && typeof t === 'object' && !Array.isArray(t) && isDid(t.deal_key) && t.deal_key_proof === undefined)
    input = { ...input, terms: { ...t, deal_key_proof: toB64u(signBytes(keys, bindingBytes(keys.did, t.deal_key as Did, now.toISOString()))) } };
  const u: UnsignedQuote = { v: 0, id: input.id ?? toB64u(crypto.getRandomValues(new Uint8Array(16))), issuer: keys.did, to: input.to, profile: input.profile,
    request: input.request, terms: input.terms, issued_at: now.toISOString(), expires_at: new Date(now.getTime() + input.ttlMs).toISOString() };
  return { ...u, sig: toB64u(signBytes(keys, quoteSigningBytes(u))) };
}

export function verifyQuote(raw: unknown, opts: { now?: Date; issuer?: Did; to?: Did } & KeyHistories = {}): { ok: true; quote: Quote } | { ok: false; errors: string[] } {
  const q = raw as Quote;
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['the quote must be an object'] };
  const e: string[] = [];
  for (const k of Object.keys(q)) if (![...FIELDS, 'sig'].includes(k as never)) e.push(`${k}: extra field`);
  if (q.v !== 0 || typeof q.id !== 'string' || !isDid(q.issuer) || !isDid(q.to) || typeof q.profile !== 'string') e.push('quote structure');
  if (!isTime(q.issued_at) || !isTime(q.expires_at)) e.push('dates');
  if (e.length) return { ok: false, errors: e };
  let sig: Uint8Array;
  try { sig = fromB64u(q.sig); } catch { return { ok: false, errors: ['sig'] }; }
  if (!verifyBytes(q.issuer, sig, quoteSigningBytes(q), { at: q.issued_at, ...historyFor(opts, q.issuer) })) return { ok: false, errors: ['the quote signature does not match'] };
  if (opts.issuer && q.issuer !== opts.issuer) e.push('the quote is from another node');
  if (opts.to && q.to !== opts.to) e.push('the quote is not issued to us');
  if (opts.now && Date.parse(q.expires_at) <= opts.now.getTime()) e.push('the quote has expired');
  return e.length ? { ok: false, errors: e } : { ok: true, quote: q };
}
