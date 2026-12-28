// AP2 (Agent Payments Protocol v0.2): JOSE and SD-JWT — only what AP2 mandates need. No third-party libraries: WebCrypto.
// SD-JWT is RFC 9901; the delegation chain (dSD-JWT) is draft-gco-oauth-delegate-sd-jwt-00: links joined by "~~".
// Signatures here are ES256 (P-256), as in AP2. This is classical cryptography, needed only for compatibility at the edge:
// the gateway does not trust a mandate's root on its signature alone but checks it against its own list of issued ones (ADR 0033).

export interface EcJwk { kty: 'EC'; crv: 'P-256'; x: string; y: string; kid?: string; use?: string; alg?: string }
/** A private key as a JWK (our own type: not every TypeScript configuration has JsonWebKey from the DOM). */
export interface PrivateJwk { kty: string; crv?: string; x?: string; y?: string; d?: string; [k: string]: unknown }
export interface EcKeyPair { publicJwk: EcJwk; privateJwk: PrivateJwk; kid?: string }

const te = new TextEncoder(), td = new TextDecoder();
export const b64u = (b: Uint8Array | string): string => Buffer.from(typeof b === 'string' ? te.encode(b) : b).toString('base64url');
export const unb64u = (s: string): Uint8Array<ArrayBuffer> => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  return new Uint8Array(Buffer.from(s, 'base64url'));
};
export const sha256b64u = (s: string): string => b64u(new Uint8Array(new Bun.CryptoHasher('sha256').update(te.encode(s)).digest()));
const json = (s: string): Record<string, unknown> => {
  const v = JSON.parse(td.decode(unb64u(s))) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('the JWT part is not a JSON object');
  return v as Record<string, unknown>;
};

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
/** importKey for a JWK: WebCrypto types differ between TypeScript configurations, so the call goes through a narrow signature. */
type Key = Parameters<typeof crypto.subtle.sign>[1];
const importJwk = (jwk: object, usage: 'sign' | 'verify'): Promise<Key> =>
  (crypto.subtle.importKey as unknown as (f: 'jwk', k: object, a: object, e: boolean, u: string[]) => Promise<Key>)('jwk', jwk, ALG, false, [usage]);
const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;

/** A new P-256 key pair (ES256). */
export async function generateEcKey(kid?: string): Promise<EcKeyPair> {
  const k = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey('jwk', k.publicKey) as PrivateJwk;
  const priv = await crypto.subtle.exportKey('jwk', k.privateKey) as PrivateJwk;
  return { publicJwk: { kty: 'EC', crv: 'P-256', x: pub.x!, y: pub.y!, ...(kid ? { kid } : {}) }, privateJwk: priv, ...(kid ? { kid } : {}) };
}

/** A public key from a JWK: only EC P-256, nothing extra (the private part d is rejected). */
export function checkEcJwk(j: unknown): EcJwk {
  const k = j as Record<string, unknown> | null;
  if (!k || k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string') throw new Error('the key is not EC P-256');
  if ('d' in k) throw new Error('the public key contains a private part');
  if (unb64u(k.x).length !== 32 || unb64u(k.y).length !== 32) throw new Error('the P-256 key has the wrong length');
  return { kty: 'EC', crv: 'P-256', x: k.x, y: k.y };
}

/** Compact JWS (ECDSA signatures are randomised: the same content gives different signatures). */
export async function signJws(header: Record<string, unknown>, payload: Record<string, unknown>, key: EcKeyPair): Promise<string> {
  const h = b64u(JSON.stringify({ alg: 'ES256', ...header })), p = b64u(JSON.stringify(payload));
  const k = await importJwk(key.privateJwk, 'sign');
  const sig = new Uint8Array(await crypto.subtle.sign(SIG, k, te.encode(`${h}.${p}`)));
  return `${h}.${p}.${b64u(sig)}`;
}

/** Verify a compact JWS with a public key; return the header and the payload. */
export async function verifyJws(jws: string, pub: EcJwk): Promise<{ header: Record<string, unknown>; payload: Record<string, unknown> }> {
  const parts = jws.split('.');
  if (parts.length !== 3) throw new Error('the JWS does not have three parts');
  const [h, p, s] = parts as [string, string, string];
  const header = json(h);
  if (header.alg !== 'ES256') throw new Error(`algorithm ${String(header.alg)} is not accepted — only ES256`);
  const k = await importJwk({ ...checkEcJwk(pub), ext: true }, 'verify');
  const sig = unb64u(s);
  if (sig.length !== 64) throw new Error('the ES256 signature has the wrong length');
  if (!await crypto.subtle.verify(SIG, k, sig, te.encode(`${h}.${p}`))) throw new Error('the signature does not verify');
  return { header, payload: json(p) };
}

/** Header and payload of a JWT without verifying the signature (to learn kid, typ). */
export function peekJwt(jwt: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('the JWT does not have three parts');
  return { header: json(parts[0]!), payload: json(parts[1]!) };
}

// ---------- SD-JWT ----------

/** An SD-JWT link: a signed JWT and disclosures. The link string is jwt~d1~…~ (with "~" at the end). */
export interface SdToken { jwt: string; disclosures: string[] }
export const sdString = (t: SdToken): string => t.jwt + '~' + t.disclosures.map(d => d + '~').join('');

/** Disclosure of an array element [salt, value] (RFC 9901 §4.2.2) and its digest. */
function disclose(value: unknown): { disclosure: string; digest: string } {
  const disclosure = b64u(JSON.stringify([b64u(crypto.getRandomValues(new Uint8Array(16))), value]));
  return { disclosure, digest: sha256b64u(disclosure) };
}

/**
 * Issue a link with a mandate. The mandate is a hidden element of the delegate_payload array: the signed JWT holds only its
 * digest, the mandate itself is in the disclosure (this is how AP2 lets a verifier be shown only what is needed).
 */
export async function issueSd(opts: { typ: string; claims: Record<string, unknown>; mandate: Record<string, unknown>; key: EcKeyPair }): Promise<SdToken> {
  const d = disclose(opts.mandate);
  const jwt = await signJws({ typ: opts.typ, ...(opts.key.kid ? { kid: opts.key.kid } : {}) }, { ...opts.claims, _sd_alg: 'sha-256', delegate_payload: [{ '...': d.digest }] }, opts.key);
  return { jwt, disclosures: [d.disclosure] };
}

/** Parse a link jwt~d1~…~. */
export function parseSd(s: string): SdToken {
  if (!s.includes('~')) throw new Error('SD-JWT without the "~" separator');
  const parts = s.split('~');
  if (parts.at(-1) !== '') throw new Error('an SD-JWT link must end with "~" (AP2 does not use a separate KB-JWT)');
  const [jwt, ...rest] = parts.slice(0, -1) as [string, ...string[]];
  if (!jwt || rest.some(d => !d)) throw new Error('empty SD-JWT part');
  return { jwt, disclosures: rest };
}

/** A chain of links: root~…~~link~…~ (draft-gco-oauth-delegate-sd-jwt-00). */
export function parseChain(s: string): SdToken[] {
  if (typeof s !== 'string' || s.length > 64_000) throw new Error('the mandate chain is not a string or is too long');
  return s.split('~~').map((seg, i, all) => parseSd(i < all.length - 1 ? seg + '~' : seg));
}
export const chainString = (tokens: SdToken[]): string => tokens.map(sdString).map((s, i, all) => i < all.length - 1 ? s.slice(0, -1) : s).join('~~');

/**
 * Verify a link's signature and disclose delegate_payload: exactly one mandate, the digest of the disclosure is in the signed JWT.
 * There must be no extra disclosures.
 */
export async function verifySd(t: SdToken, pub: EcJwk): Promise<{ header: Record<string, unknown>; payload: Record<string, unknown>; mandate: Record<string, unknown> }> {
  const { header, payload } = await verifyJws(t.jwt, pub);
  if (payload._sd_alg !== undefined && payload._sd_alg !== 'sha-256') throw new Error(`_sd_alg ${String(payload._sd_alg)} is not supported`);
  const dp = payload.delegate_payload;
  if (!Array.isArray(dp) || dp.length !== 1) throw new Error('delegate_payload does not hold exactly one mandate');
  const item = dp[0] as Record<string, unknown> | null;
  const byDigest = new Map(t.disclosures.map(d => [sha256b64u(d), d] as const));
  if (byDigest.size !== t.disclosures.length) throw new Error('duplicate disclosure');
  let mandate: unknown;
  if (item && typeof item['...'] === 'string') {
    const d = byDigest.get(item['...'] as string);
    if (!d) throw new Error('the mandate is hidden: its disclosure is missing');
    const arr = JSON.parse(td.decode(unb64u(d))) as unknown;
    if (!Array.isArray(arr) || arr.length !== 2 || typeof arr[0] !== 'string') throw new Error('the mandate disclosure is not [salt, value]');
    mandate = arr[1];
    byDigest.delete(item['...'] as string);
  } else mandate = item;
  if (byDigest.size) throw new Error('disclosures that do not belong to the mandate');   // the gateway neither issues nor accepts nested disclosures
  if (!mandate || typeof mandate !== 'object' || Array.isArray(mandate)) throw new Error('the mandate is not an object');
  return { header, payload, mandate: mandate as Record<string, unknown> };
}

/** Binding of a link to the previous one: sd_hash = SHA-256 of the previous link's string (jwt~d…~). */
export const sdHash = (prev: SdToken): string => sha256b64u(sdString(prev));

/**
 * Close an open mandate (the AI agent's side): a KB-SD-JWT link signed with the agent's key from the open mandate's cnf,
 * with the verifier's aud and nonce. Returns the whole chain as a string. Agents and tests need it; the gateway itself does not call it.
 */
export async function closeMandate(openChain: string, agentKey: EcKeyPair, closed: Record<string, unknown>, aud: string, nonce: string): Promise<string> {
  const tokens = parseChain(openChain);
  const prev = tokens.at(-1)!;
  const hop = await issueSd({ typ: 'kb+sd-jwt', claims: { iat: Math.floor(Date.now() / 1000), aud, nonce, sd_hash: sdHash(prev) }, mandate: closed, key: agentKey });
  return chainString([...tokens, hop]);
}

/** A receipt's reference: SHA-256 of the last link of the chain, like sd_hash (AP2 v0.2 §Agent Authorization, Receipt). */
export const leafReference = (tokens: SdToken[]): string => sdHash(tokens.at(-1)!);
