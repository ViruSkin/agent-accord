// One-time blind tokens (spec 09 §One-time tokens, ADR 0114): the issuer gives a batch without seeing the tokens, later recognizes any of them as its
// own and cannot tell whom it gave it to. VOPRF, RFC 9497, ristretto255-SHA512. The issuer proves that the whole batch is made with the
// key it has published: it cannot mark a person with a separate key.
import { ristretto255_oprf } from '@noble/curves/ed25519.js';
import { fromB64u, toB64u } from './bytes.ts';

// evaluate is there in every mode, the library's types name it only for some of them
const V = ristretto255_oprf.voprf as typeof ristretto255_oprf.voprf & { evaluate(secretKey: Uint8Array, input: Uint8Array): Uint8Array };
export const TOKENS_MAX = 100;

/** A token: t — a random number chosen by the holder, w — the issuer's function of it. Bearer: whoever shows it first uses it. */
export interface Token { t: string; w: string }
/** What the holder keeps between the request and the answer; only blinded goes to the issuer. */
export interface TokenRequest { blinded: string[]; secret: { t: string; blind: string }[] }
export interface TokenAnswer { evaluated: string[]; proof: string }
export interface TokenKey { secret: Uint8Array; public: string }

/** The issuer's key for one purpose and period (scope): the tokens are valid as long as the issuer accepts this key. */
export function tokenKey(seed: Uint8Array, scope: string): TokenKey {
  const k = V.deriveKeyPair(seed, new TextEncoder().encode(`accord/tokens/v0/${scope}`));
  return { secret: k.secretKey, public: toB64u(k.publicKey) };
}
export function requestTokens(n: number): TokenRequest {
  if (!Number.isSafeInteger(n) || n < 1 || n > TOKENS_MAX) throw new Error(`tokens: from 1 to ${TOKENS_MAX}`);
  const secret: TokenRequest['secret'] = [], blinded: string[] = [];
  for (let i = 0; i < n; i++) {
    const t = crypto.getRandomValues(new Uint8Array(32)), b = V.blind(t);
    secret.push({ t: toB64u(t), blind: toB64u(b.blind) }); blinded.push(toB64u(b.blinded));
  }
  return { blinded, secret };
}
/** The issuer's side: one proof for the whole batch. */
export function answerTokens(key: TokenKey, blinded: string[]): TokenAnswer {
  if (!Array.isArray(blinded) || blinded.length < 1 || blinded.length > TOKENS_MAX || new Set(blinded).size !== blinded.length) throw new Error(`blinded: from 1 to ${TOKENS_MAX} different elements`);
  const r = V.blindEvaluateBatch(key.secret, fromB64u(key.public), blinded.map(fromB64u));
  return { evaluated: r.evaluated.map(toB64u), proof: toB64u(r.proof) };
}
/** Throws if the batch is not made with publicKey. */
export function openTokens(req: TokenRequest, publicKey: string, a: TokenAnswer): Token[] {
  if (!Array.isArray(a?.evaluated) || a.evaluated.length !== req.secret.length) throw new Error('the issuer answered with another number of tokens');
  const out = V.finalizeBatch(req.secret.map((s, i) => ({ input: fromB64u(s.t), blind: fromB64u(s.blind), evaluated: fromB64u(a.evaluated[i]!), blinded: fromB64u(req.blinded[i]!) })), fromB64u(publicKey), fromB64u(a.proof));
  return req.secret.map((s, i) => ({ t: s.t, w: toB64u(out[i]!) }));
}
/** The issuer's check. Whether the token has already been used is for the issuer to keep. */
export function tokenValid(key: TokenKey, x: unknown): x is Token {
  const k = x as Token | null;
  if (typeof k?.t !== 'string' || typeof k.w !== 'string') return false;
  try {
    const t = fromB64u(k.t), w = fromB64u(k.w), want = V.evaluate(key.secret, t);
    if (t.length !== 32 || w.length !== want.length) return false;
    let d = 0;
    for (let i = 0; i < w.length; i++) d |= w[i]! ^ want[i]!;
    return d === 0;
  } catch { return false; }
}
