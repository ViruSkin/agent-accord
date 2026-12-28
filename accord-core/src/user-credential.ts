// User credential for AP2 mandates and JOSE signature with the core's hybrid key. spec: 14 §Mandates from a user
// credential, ADR 0069.
//
// AP2 (the User Credential model) builds a mandate as a presentation of a user credential: an accredited verifier
// issues an SD-JWT VC with the key of the person's device in cnf, the device signs the mandate as a KB-SD-JWT
// (draft-gco-oauth-delegate-sd-jwt). Here both signatures are the core's hybrid post-quantum signatures (01), not ES256:
// a person's consent cannot be forged even with a quantum computer. The core's signature carries the signer's key set, so
// the key is given simply by its did: cnf = { kid: did } (RFC 7800 §3.4).
import { sha256 } from '@noble/hashes/sha2.js';
import { signBytes, verifyBytes, isDid, type Did, type KeyPair } from './identity.ts';
import { fromB64u, toB64u, utf8 } from './bytes.ts';
import type { Json } from './canonical.ts';
import { DEFAULT_SKEW_MS } from './envelope.ts';
import type { Credential, TrustView } from './credential.ts';

/** alg in the JWS header: the core's hybrid signature (signatures by all keys of the set, 01 §Signature). */
export const JOSE_ALG = 'ACCORD-HYBRID';
/** vct of the user credential. */
export const VCT_USER = 'accord.user.1';
const JOSE_DOMAIN = 'accord/jose/v1\n';
const td = new TextDecoder();

export const b64uJson = (v: unknown): string => toB64u(utf8(JSON.stringify(v)));
const jsonOf = (s: string): Record<string, unknown> => {
  const v = JSON.parse(td.decode(fromB64u(s))) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('a JWT part is not a JSON object');
  return v as Record<string, unknown>;
};
/** SHA-256 of a string in base64url — digests of disclosures, sd_hash, transaction_data_hashes (RFC 9901). */
export const sha256b64u = (s: string): string => toB64u(sha256(utf8(s)));

/** Compact JWS with the core's hybrid signature. kid — the signer's did. */
export function signHybridJws(keys: KeyPair, header: Record<string, unknown>, payload: Record<string, unknown>): string {
  const h = b64uJson({ ...header, alg: JOSE_ALG, kid: keys.did }), p = b64uJson(payload);
  return `${h}.${p}.${toB64u(signBytes(keys, utf8(JOSE_DOMAIN + h + '.' + p)))}`;
}

/** Verify a core JWS: alg, kid = the expected signer (if given), signature. at — the signing time, for rotated keys. */
export function verifyHybridJws(jws: string, signer?: Did, at?: string | ((payload: Record<string, unknown>) => string | undefined)): { header: Record<string, unknown>; payload: Record<string, unknown>; signer: Did } {
  const parts = typeof jws === 'string' ? jws.split('.') : [];
  if (parts.length !== 3) throw new Error('a JWS must have three parts');
  const [h, p, s] = parts as [string, string, string];
  const header = jsonOf(h), payload = jsonOf(p);
  if (header.alg !== JOSE_ALG) throw new Error(`algorithm ${String(header.alg)} — expected ${JOSE_ALG}`);
  if (!isDid(header.kid)) throw new Error('kid is not a did');
  if (signer !== undefined && header.kid !== signer) throw new Error('signed by someone other than expected');
  let sig: Uint8Array;
  try { sig = fromB64u(s); } catch { throw new Error('the signature is not base64url'); }
  const when = typeof at === 'function' ? at(payload) : at;
  if (!verifyBytes(header.kid, sig, utf8(JOSE_DOMAIN + h + '.' + p), when !== undefined ? { at: when } : { live: true })) throw new Error('the signature does not match');
  return { header, payload, signer: header.kid };
}

/** Disclosure of an object property [salt, name, value] (RFC 9901 §4.2.1) and its digest. */
export function discloseClaim(name: string, value: Json): { disclosure: string; digest: string } {
  const disclosure = b64uJson([toB64u(crypto.getRandomValues(new Uint8Array(16))), name, value]);
  return { disclosure, digest: sha256b64u(disclosure) };
}

export interface UserCredentialInfo { id: string; issuer: Did; device: Did; subject: Did | null; iat: number; exp: number }

/**
 * Issue a user credential: an SD-JWT VC (typ dc+sd-jwt, vct accord.user.1) for the key of the person's device. It is
 * based on the person's valid passport at this verifier; the validity is no longer than the passport's. The person's
 * did (sub) is a selectively disclosable claim: the device shows it only to those who need it. The verifier remembers
 * the credential id with the passport: revoking the passport revokes the credential too (09 §Passport revocation).
 */
export function issueUserCredential(issuer: KeyPair, input: { base: Credential; device: Did; now?: Date }): { sdjwt: string; id: string } {
  const { base, device } = input;
  if (!isDid(device) || device === base.subject) throw new Error('device: the did of the device key, not of the person');
  if (base.kind !== 'person') throw new Error('a user credential requires a passport of a person');
  const iat = Math.floor((input.now ?? new Date()).getTime() / 1000), exp = Math.floor(Date.parse(base.expires_at) / 1000);
  if (exp <= iat) throw new Error('the passport has expired');
  const id = toB64u(crypto.getRandomValues(new Uint8Array(16)));
  const sub = discloseClaim('sub', base.subject);
  const jwt = signHybridJws(issuer, { typ: 'dc+sd-jwt' }, { iss: issuer.did, vct: VCT_USER, jti: id, iat, exp, cnf: { kid: device }, _sd_alg: 'sha-256', _sd: [sub.digest] });
  return { sdjwt: `${jwt}~${sub.disclosure}~`, id };
}

/** Parse an SD-JWT link jwt~d1~…~ (without a separate KB-JWT). */
export function splitSd(s: string): { jwt: string; disclosures: string[] } {
  const parts = typeof s === 'string' ? s.split('~') : [];
  if (parts.length < 2 || parts.at(-1) !== '') throw new Error('an SD-JWT must end with "~"');
  const [jwt, ...rest] = parts.slice(0, -1) as [string, ...string[]];
  if (!jwt || rest.some(d => !d)) throw new Error('empty part of an SD-JWT');
  return { jwt, disclosures: rest };
}

/**
 * Verify a user credential: the verifier's signature, the verifier was accredited for passports of people at the moment
 * of issue, the credential is not revoked and not expired, the disclosures belong to it. Returns the device's did
 * (cnf.kid) and, if disclosed, the person's did.
 */
export function verifyUserCredential(sd: string, view: TrustView, opts: { now?: Date } = {}): { ok: true; info: UserCredentialInfo } | { ok: false; errors: string[] } {
  try {
    const { jwt, disclosures } = splitSd(sd);
    // the signature is by the verifier's key set at the moment of issue (iat)
    const { header, payload: p } = verifyHybridJws(jwt, undefined, x => Number.isSafeInteger(x.iat) ? new Date((x.iat as number) * 1000).toISOString() : undefined);
    const iss = p.iss, now = Math.floor((opts.now ?? new Date()).getTime() / 1000);
    const errors: string[] = [];
    if (header.typ !== 'dc+sd-jwt') errors.push('typ is not dc+sd-jwt');
    if (iss !== header.kid) errors.push('iss is not the signer');
    if (p.vct !== VCT_USER) errors.push(`vct is not ${VCT_USER}`);
    if (typeof p.jti !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(p.jti)) errors.push('jti: 16 bytes in base64url');
    if (!Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp)) errors.push('iat, exp must be whole seconds');
    const device = (p.cnf as { kid?: unknown } | undefined)?.kid;
    if (!isDid(device)) errors.push('cnf.kid is not a device did');
    if (p._sd_alg !== 'sha-256') errors.push('_sd_alg: only sha-256');
    if (errors.length) return { ok: false, errors };
    const iat = p.iat as number, exp = p.exp as number;
    if (exp <= now) errors.push('the credential has expired');
    if (iat * 1000 > (now * 1000) + DEFAULT_SKEW_MS) errors.push('iat is from the future');
    if (!view.accreditationFor(iss as Did, 'person', new Date(iat * 1000))) errors.push('the verifier was not accredited for passports of people at the moment of issue');
    if (view.isCredentialRevoked(iss as Did, p.jti as string)) errors.push('the credential is revoked');
    const digests = new Set(Array.isArray(p._sd) ? p._sd as string[] : []);
    let subject: Did | null = null;
    for (const d of disclosures) {
      if (!digests.delete(sha256b64u(d))) { errors.push('the disclosure is not from this credential'); continue; }
      const a = JSON.parse(td.decode(fromB64u(d))) as unknown;
      if (!Array.isArray(a) || a.length !== 3 || a[1] !== 'sub' || !isDid(a[2])) { errors.push('the disclosure is not [salt, "sub", did] "sub", did]'); continue; }
      subject = a[2];
    }
    return errors.length ? { ok: false, errors } : { ok: true, info: { id: p.jti as string, issuer: iss as Did, device: device as Did, subject, iat, exp } };
  } catch (e) { return { ok: false, errors: [(e as Error).message] }; }
}
