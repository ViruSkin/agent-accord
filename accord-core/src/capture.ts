// Capture proof: a device (camera, phone) with its own key and device passport signs the digest of the shot, the time
// and place of capture at the moment of capture. Anyone can check it later: the device's signature, the device passport
// from an accredited verifier (the manufacturer), the passport not revoked. The core does not know where the shot will
// be used (news, a rental act, a complaint): this is proof that "this file was shot by this device at this time and
// place", nothing more. spec: 09 §Capture proof
import { canonicalBytes, HASH_ID_RE, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';
import { verifyCredentialBundle, type Credential, type Disclosure, type TrustView } from './credential.ts';
import { DEFAULT_SKEW_MS } from './envelope.ts';
import { sha256 } from '@noble/hashes/sha2.js';

export const CAPTURE_SIG_DOMAIN = 'accord/capture/v0\n';
/** String form of the proof (for record fields): a prefix and base64url of canonical JSON. */
export const CAPTURE_TOKEN_PREFIX = 'axc0.';

/** What the device signs. hash — sha256 of the shot's file (sha256:<hex>). */
export interface CaptureClaim {
  v: 0;
  device: Did;
  hash: HashId;
  taken_at: string;
  zone: { lat_e6: number; lon_e6: number } | null;
}
/** The whole proof: the device's signature and its passport with disclosed claims (manufacturer, model). */
export interface Capture extends CaptureClaim { sig: string; credential: Credential; disclosures: Disclosure[] }

const FIELDS = ['v', 'device', 'hash', 'taken_at', 'zone'] as const;
const claimOf = (c: CaptureClaim): CaptureClaim => Object.fromEntries(FIELDS.map(k => [k, c[k]])) as unknown as CaptureClaim;
const sigBytes = (c: CaptureClaim) => concat(utf8(CAPTURE_SIG_DOMAIN), canonicalBytes(claimOf(c) as unknown as Json));

/** sha256 of a file as an id (sha256:<hex>) — what the device signs and what is put into evidence. */
export function fileHash(bytes: Uint8Array): HashId {
  const d = sha256(bytes);
  return `sha256:${[...d].map(b => b.toString(16).padStart(2, '0')).join('')}` as HashId;
}

/**
 * Sign a shot with the device key. Called in the device itself at the moment of capture (the key does not leave it).
 * passport — the device passport (kind: device) and the disclosures the device shows (usually manufacturer and model).
 */
export function signCapture(device: KeyPair, input: { hash: HashId; taken_at?: string; zone?: { lat_e6: number; lon_e6: number } | null }, passport: { credential: Credential; disclosures: Disclosure[] }): Capture {
  if (!HASH_ID_RE.test(input.hash)) throw new TypeError('hash: sha256:<hex>');
  if (passport.credential.subject !== device.did || passport.credential.kind !== 'device') throw new Error('a passport of this device is required (kind: device)');
  const c: CaptureClaim = { v: 0, device: device.did, hash: input.hash, taken_at: input.taken_at ?? new Date().toISOString(), zone: input.zone ?? null };
  return { ...c, sig: toB64u(signBytes(device, sigBytes(c))), credential: passport.credential, disclosures: passport.disclosures };
}

export type CaptureResult =
  | { ok: true; capture: Capture; device: Did; claims: Record<string, Json>; accreditation: { id: string; accreditor: Did } }
  | { ok: false; errors: string[] };

/**
 * Verification: form, the device's signature, the device passport was valid at the moment of capture (the verifier is
 * accredited by a trusted accreditor, the passport is not revoked — revocation means the device key is no longer
 * trusted), the time is not in the future. The device itself says when the shot was taken, so its passport MUST also be valid when
 * the proof was received: a device with an expired passport cannot date a shot back. received — when the checker got the proof (its
 * own record; by default — now).
 */
export function verifyCapture(raw: unknown, view: TrustView, o: { now?: Date; received?: Date } = {}): CaptureResult {
  const c = raw as Capture;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, errors: ['capture proof: an object'] };
  const errors: string[] = [];
  for (const k of Object.keys(c)) if (![...FIELDS, 'sig', 'credential', 'disclosures'].includes(k)) errors.push(`extra field ${k}`);
  if (c.v !== 0) errors.push('v: expected 0');
  if (!isDid(c.device)) errors.push('device: did');
  if (typeof c.hash !== 'string' || !HASH_ID_RE.test(c.hash)) errors.push('hash: sha256:<hex>');
  if (!isTime(c.taken_at)) errors.push('taken_at: RFC 3339 UTC');
  if (c.zone !== null && !(c.zone && Number.isSafeInteger(c.zone.lat_e6) && Number.isSafeInteger(c.zone.lon_e6) && Object.keys(c.zone).length === 2)) errors.push('zone: { lat_e6, lon_e6 } or null');
  if (typeof c.sig !== 'string') errors.push('sig: a string');
  if (errors.length) return { ok: false, errors };
  let sig: Uint8Array;
  try { sig = fromB64u(c.sig); } catch { return { ok: false, errors: ['sig: not base64url'] }; }
  if (!verifyBytes(c.device, sig, sigBytes(c), { at: c.taken_at })) return { ok: false, errors: ['the device signature does not match'] };
  const now = (o.now ?? new Date()).getTime();
  if (Date.parse(c.taken_at) > now + DEFAULT_SKEW_MS) return { ok: false, errors: ['taken_at: from the future'] };
  if (c.credential?.kind !== 'device') return { ok: false, errors: ['the passport is not a device passport'] };
  const p = verifyCredentialBundle({ credential: c.credential, disclosures: c.disclosures }, c.device, view, { now: new Date(c.taken_at) });
  if (!p.ok) return { ok: false, errors: p.errors.map(e => `device passport: ${e}`) };
  const r = verifyCredentialBundle({ credential: c.credential, disclosures: c.disclosures }, c.device, view, { now: o.received ?? new Date(now) });
  if (!r.ok) return { ok: false, errors: r.errors.map(e => `device passport when the proof was received: ${e}`) };
  return { ok: true, capture: c, device: c.device, claims: p.claims, accreditation: p.accreditation };
}

/** The proof as a string — for a record field. */
export const captureToken = (c: Capture): string => CAPTURE_TOKEN_PREFIX + toB64u(canonicalBytes(c as unknown as Json));
/** Parse a proof string; null — not a proof. */
export function parseCaptureToken(s: string): Capture | null {
  if (typeof s !== 'string' || !s.startsWith(CAPTURE_TOKEN_PREFIX)) return null;
  try { return JSON.parse(new TextDecoder().decode(fromB64u(s.slice(CAPTURE_TOKEN_PREFIX.length)))) as Capture; } catch { return null; }
}
