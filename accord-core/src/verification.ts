// Client side of a verifier: applying for a passport and receiving it. spec: 09
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import { verifyBytes, type Did, type KeyPair } from './identity.ts';
import { fromB64u, toB64u, toHex } from './bytes.ts';
import { ristretto255_oprf } from '@noble/curves/ed25519.js';
import type { Json } from './canonical.ts';
import { verifyUserCredential } from './user-credential.ts';
import { MT_PRESENT, verifyCredentialBundle, credentialSigningBytes, disclosureDigest, type Credential, type CredentialKind, type Disclosure, type PresentationResult, type TrustView } from './credential.ts';
// The decision on an application comes only by subscription (awaitCredential).

export const MT_VERIFIER_APPLY = 'verifier.apply';
export const MT_VERIFIER_APPLICATION = 'verifier.application';
export const MT_VERIFIER_WATCH = 'verifier.watch';

export interface CredentialApplication { id: string; status: string; reason: string | null; credential?: Credential; disclosures?: Disclosure[] }

export async function applyForCredential(ch: Channel, keys: KeyPair, verifier: Did, input: { kind: CredentialKind; claims: Record<string, Json>; audience?: Did }): Promise<CredentialApplication> {
  const res = await request(ch, keys, createEnvelope(keys, { to: verifier, type: MT_VERIFIER_APPLY, body: input as unknown as Json }), MT_VERIFIER_APPLICATION);
  return res.body as unknown as CredentialApplication;
}


// ---------- the decision arrives by itself ----------
import { subscribeStream } from './ws.ts';

/**
 * Wait for the verifier's decision on an application: a WebSocket subscription, the decision and the passport
 * arrive at the moment of approval or refusal. Without polling.
 */
export function awaitCredential(verifierUrl: string, keys: KeyPair, verifier: Did, id: string): Promise<CredentialApplication> {
  return new Promise((resolve, reject) => {
    let done = false;
    const sub = subscribeStream(verifierUrl, keys, verifier, MT_VERIFIER_WATCH, { id }, {
      onEvent: env => {
        if (env.type !== MT_VERIFIER_APPLICATION) return;
        const b = env.body as unknown as CredentialApplication;
        if (b.status === 'pending') return;
        if (b.credential && b.credential.subject !== keys.did) { done = true; sub.close(); reject(new Error('the verifier issued the passport for a different key')); return; }
        done = true; sub.close(); resolve(b);
      },
      onError: e => { if (!done) reject(e); },
      onClose: () => { if (!done) reject(new Error('the connection to the verifier closed before the decision')); },
    });
  });
}

// ---------- presentation on request (spec 09 §Presentation) ----------

/** Ask a participant to present its passport: the body is the names of the needed claims. The reply is an accord.credential.present envelope. */
export const MT_PRESENT_REQUEST = 'accord.credential.request';

/**
 * Ask a participant (for example, a shop found without an indexer) to present its passport and verify
 * it by our own trust view. The participant discloses only what it agrees to disclose.
 */
export async function requestPresentation(channel: Channel, keys: KeyPair, holder: Did, claims: string[], view: TrustView): Promise<PresentationResult> {
  const res = await request(channel, keys, createEnvelope(keys, { to: holder, type: MT_PRESENT_REQUEST, body: { claims } }), MT_PRESENT);
  if (res.from !== holder) return { ok: false, errors: ['the passport was presented by another participant'] };
  return verifyCredentialBundle(res.body, holder, view, { audience: keys.did });
}

// ---------- reputation anchor (ADR 0012) ----------

/**
 * The anchor is computed blindly (spec 09 §Reputation anchor, ADR 0067): the verifier sends { sphere, blinded } — a
 * blinded document number (OPRF, RFC 9497, ristretto255-SHA512), the accreditor replies { evaluated }. The accreditor
 * sees neither the number nor the country.
 */
export const MT_ANCHOR_REQUEST = 'accreditor.anchor';
export const MT_ANCHOR = 'accreditor.anchor_value';
export const ANCHOR_SPHERE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Input of the anchor function: "country|number", the number without spaces, in capitals. */
export function anchorInput(country: string, number: string): Uint8Array {
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('country: an ISO 3166 country code, two letters');
  const n = number.replace(/\s+/g, '').toUpperCase();
  if (!n || n.length > 64) throw new Error('number: the document number');
  return new TextEncoder().encode(`${country}|${n}`);
}

/** The sphere's key at the accreditor: derived from its secret anchor seed and the sphere name. */
export function anchorKey(seed: Uint8Array, sphere: string): Uint8Array {
  return ristretto255_oprf.oprf.deriveKeyPair(seed, new TextEncoder().encode(`accord/anchor/v1/${sphere}`)).secretKey;
}

/** The accreditor's side: evaluate the function on a blinded input. It does not learn the input. */
export function evaluateAnchor(key: Uint8Array, blinded: string): string {
  return toB64u(ristretto255_oprf.oprf.blindEvaluate(key, fromB64u(blinded)));
}

/** Anchor by a document issued once in a lifetime: OPRF with the sphere's key at the accreditor, the input is blinded. */
export async function requestAnchor(channel: Channel, keys: KeyPair, accreditor: Did, input: { sphere: string; country: string; number: string }): Promise<string> {
  if (!ANCHOR_SPHERE_RE.test(input.sphere)) throw new Error('sphere: the sphere name');
  const x = anchorInput(input.country, input.number);
  const b = ristretto255_oprf.oprf.blind(x);
  const res = await request(channel, keys, createEnvelope(keys, { to: accreditor, type: MT_ANCHOR_REQUEST, body: { sphere: input.sphere, blinded: toB64u(b.blinded) } }), MT_ANCHOR);
  const e = (res.body as { evaluated?: unknown } | null)?.evaluated;
  if (typeof e !== 'string') throw new Error('the accreditor did not return an anchor response');
  return `anchor:${input.sphere}:${toHex(ristretto255_oprf.oprf.finalize(x, b.blind, fromB64u(e)))}`;
}

// ---------- passport copy batch (spec 09 §Passport copy batch, ADR 0065) ----------
export const MT_VERIFIER_COPIES = 'verifier.copies';
export const MT_VERIFIER_COPIES_ISSUED = 'verifier.copies.issued';

/**
 * Ask the verifier for copies of our passport for one-time keys: an envelope from the holder (the did in the passport),
 * with the source passport and the disclosed claims — the verifier does not keep claim values after issue. Each copy is
 * verified: the verifier's signature, its own key, the claims belong to it.
 */
export async function requestCredentialCopies(ch: Channel, keys: KeyPair, verifier: Did, input: { credential: Credential; disclosures: Disclosure[]; keys: Did[] }): Promise<{ credential: Credential; disclosures: Disclosure[] }[]> {
  const r = await request(ch, keys, createEnvelope(keys, { to: verifier, type: MT_VERIFIER_COPIES, body: input as unknown as Json }), MT_VERIFIER_COPIES_ISSUED);
  const copies = ((r.body as { copies?: unknown } | null)?.copies ?? []) as { credential: Credential; disclosures: Disclosure[] }[];
  if (!Array.isArray(copies) || copies.length !== input.keys.length) throw new Error('the verifier issued a wrong number of copies');
  copies.forEach((c, i) => {
    const sig = (() => { try { return fromB64u(c.credential.sig); } catch { return new Uint8Array(); } })();
    if (c.credential?.issuer !== verifier || c.credential.subject !== input.keys[i] || c.credential.kind !== input.credential.kind
      || !verifyBytes(verifier, sig, credentialSigningBytes(c.credential), { at: c.credential.issued_at }) || !c.disclosures.every(d => c.credential.digests.includes(disclosureDigest(d))))
      throw new Error(`copy ${i + 1} does not match`);
  });
  return copies;
}

// ---------- user credential for AP2 mandates (spec 14 §Mandates from a user credential, ADR 0069) ----------
export const MT_VERIFIER_USER_CREDENTIAL = 'verifier.user_credential';
export const MT_VERIFIER_USER_CREDENTIAL_ISSUED = 'verifier.user_credential.issued';

/**
 * Ask for a user credential for the key of one's own device: an envelope from the passport holder, with the passport
 * and the did of the device key. The reply is verified: the verifier's signature, the device key, the disclosed did is
 * our own. view is needed to check the verifier's accreditation; without it — only the signature and the fields.
 */
export async function requestUserCredential(ch: Channel, keys: KeyPair, verifier: Did, input: { credential: Credential; device: Did }, view?: TrustView): Promise<string> {
  const r = await request(ch, keys, createEnvelope(keys, { to: verifier, type: MT_VERIFIER_USER_CREDENTIAL, body: input as unknown as Json }), MT_VERIFIER_USER_CREDENTIAL_ISSUED);
  const sd = (r.body as { user_credential?: unknown } | null)?.user_credential;
  if (typeof sd !== 'string') throw new Error('the verifier did not issue a credential');
  const anyView = { accreditationFor: () => ({}), isCredentialRevoked: () => false } as unknown as TrustView;
  const v = verifyUserCredential(sd, view ?? anyView);
  if (!v.ok) throw new Error(`the credential does not match: ${v.errors.join('; ')}`);
  if (v.info.issuer !== verifier || v.info.device !== input.device || v.info.subject !== keys.did) throw new Error('the credential is for another key or another person');
  return sd;
}
