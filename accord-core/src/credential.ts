// Passports, accreditations, revocations, selective disclosure. spec: 09
import { assertAccordJson, canonicalBytes, hashId, HASH_ID_RE, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';
import { verifyRecord, type RecordId, type SignedRecord } from './record.ts';
import { createEnvelope, verifyEnvelope, DEFAULT_SKEW_MS, type Envelope, type VerifyEnvelopeOptions } from './envelope.ts';

export const CREDENTIAL_VERSION = 0;
export const CREDENTIAL_SIG_DOMAIN = 'accord/credential/v0\n';

/** Record types in public journals. */
export const RT = {
  accreditation: 'accord.accreditation',
  /** Arbiter accreditation: { arbiter, valid_from, valid_until, url, name, stake }. */
  arbiterAccreditation: 'accord.accreditation.arbiter',
  /** An accredited arbiter has moved: { arbiter, url } (ADR 0146). */
  arbiterAddress: 'accord.accreditation.arbiter.address',
  accreditationRevoke: 'accord.accreditation.revoke',
  credentialRevoke: 'accord.credential.revoke',
} as const;

/** Type of the message with which a holder shows a passport. */
export const MT_PRESENT = 'accord.credential.present';

/** Passport kinds: person, organization, vehicle (taxi sphere, ADR 0012), device (camera, phone — capture proof). */
export type CredentialKind = 'person' | 'organization' | 'vehicle' | 'device';
export const CREDENTIAL_KINDS: readonly CredentialKind[] = ['person', 'organization', 'vehicle', 'device'];
const KINDS = CREDENTIAL_KINDS;

// ---------- passport ----------

export interface UnsignedCredential {
  v: 0;
  id: string;              // random 16 bytes, base64url; revocation refers to it
  kind: CredentialKind;
  issuer: Did;             // verifier
  subject: Did;            // holder
  audience: Did | null;    // audience-bound passport: only for this recipient
  issued_at: string;
  expires_at: string;
  digests: string[];       // hashes of the claims, sorted
}
export interface Credential extends UnsignedCredential { sig: string }

/** A claim in disclosed form. Kept by the holder, shown selectively. */
export interface Disclosure { salt: string; name: string; value: Json }

const CRED_FIELDS = ['v', 'id', 'kind', 'issuer', 'subject', 'audience', 'issued_at', 'expires_at', 'digests'] as const;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const rand16 = () => toB64u(crypto.getRandomValues(new Uint8Array(16)));

export const disclosureDigest = (d: Disclosure): string => hashId({ salt: d.salt, name: d.name, value: d.value });

export function credentialSigningBytes(c: UnsignedCredential): Uint8Array {
  const u: Record<string, unknown> = {};
  for (const k of CRED_FIELDS) u[k] = c[k];
  return concat(utf8(CREDENTIAL_SIG_DOMAIN), canonicalBytes(u));
}

export interface IssueInput {
  subject: Did;
  kind: CredentialKind;
  claims: Record<string, Json>;
  audience?: Did | null;
  ttlMs: number;
  now?: Date;
  id?: string;
  /** Decoys: they hide how many claims the passport really has. */
  decoys?: number;
  /** For deterministic examples. */
  salts?: Record<string, string>;
}

export function issueCredential(issuer: KeyPair, input: IssueInput): { credential: Credential; disclosures: Disclosure[] } {
  assertAccordJson(input.claims, 'claims');
  const now = input.now ?? new Date();
  const disclosures: Disclosure[] = Object.entries(input.claims).map(([name, value]) => ({ salt: input.salts?.[name] ?? rand16(), name, value }));
  const digests = disclosures.map(disclosureDigest);
  for (let i = 0; i < (input.decoys ?? 0); i++) digests.push(hashId({ decoy: rand16() }));
  digests.sort();
  const u: UnsignedCredential = {
    v: CREDENTIAL_VERSION,
    id: input.id ?? rand16(),
    kind: input.kind,
    issuer: issuer.did,
    subject: input.subject,
    audience: input.audience ?? null,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + input.ttlMs).toISOString(),
    digests,
  };
  const errs = credentialStructureErrors(u, false);
  if (errs.length) throw new TypeError(`invalid passport: ${errs.join('; ')}`);
  return { credential: { ...u, sig: toB64u(signBytes(issuer, credentialSigningBytes(u))) }, disclosures };
}

// ---------- passport copy batch (spec 09 §Passport copy batch, ADR 0065) ----------

export const MAX_CREDENTIAL_COPIES = 20;
const DAY_MS = 86_400_000;

/**
 * Passport copies for the holder's one-time keys: each has its own id, salts, decoys and signature; the issue time is
 * the start of the day, the expiry is no later than the start of the day the source passport ends. The copies share
 * only the disclosed claims and the verifier, so two checkers who got different copies cannot link the presentations.
 * The claims are those the holder disclosed to the verifier from the source passport.
 */
/** notBefore — a bound common to all copies of the verifier (for example, its first issued passport): the start of the day cannot
 *  be earlier than its accreditation. */
export function issueCredentialCopies(issuer: KeyPair, input: { base: Credential; claims: Record<string, Json>; keys: Did[]; now?: Date; decoys?: number; notBefore?: Date }): { credential: Credential; disclosures: Disclosure[] }[] {
  const { base, keys } = input;
  if (!keys.length || keys.length > MAX_CREDENTIAL_COPIES || new Set(keys).size !== keys.length || !keys.every(isDid) || keys.includes(base.subject))
    throw new Error(`keys: from 1 to ${MAX_CREDENTIAL_COPIES} different one-time keys, not the did of the holder`);
  if (base.audience !== null) throw new Error('an audience-bound passport gives no copies');
  const t = (input.now ?? new Date()).getTime(), issued = Math.max(t - (t % DAY_MS), input.notBefore?.getTime() ?? 0);
  const e = Date.parse(base.expires_at), expires = e - (e % DAY_MS);
  if (expires <= issued) throw new Error('the source passport expires on this day: copies cannot be issued');
  return keys.map(subject => issueCredential(issuer, { subject, kind: base.kind, claims: input.claims, ttlMs: expires - issued, now: new Date(issued), decoys: input.decoys ?? 4 }));
}

function credentialStructureErrors(c: unknown, signed: boolean): string[] {
  const e: string[] = [];
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return ['the passport must be an object'];
  const o = c as Record<string, unknown>;
  const allowed = new Set<string>([...CRED_FIELDS, ...(signed ? ['sig'] : [])]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) e.push(`${k}: extra field`);
  for (const k of allowed) if (!(k in o)) e.push(`${k}: missing`);
  if (e.length) return e;
  if (o.v !== CREDENTIAL_VERSION) e.push('v: expected 0');
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) e.push('id: 16 bytes in base64url');
  if (!KINDS.includes(o.kind as CredentialKind)) e.push('kind: person | organization | vehicle | device');
  if (!isDid(o.issuer)) e.push('issuer: not a did');
  if (!isDid(o.subject)) e.push('subject: not a did');
  if (o.audience !== null && !isDid(o.audience)) e.push('audience: did or null');
  if (!isTime(o.issued_at)) e.push('issued_at: RFC 3339 UTC');
  if (!isTime(o.expires_at)) e.push('expires_at: RFC 3339 UTC');
  if (isTime(o.issued_at) && isTime(o.expires_at) && Date.parse(o.expires_at) <= Date.parse(o.issued_at)) e.push('expires_at: earlier than issued_at');
  if (!Array.isArray(o.digests) || !o.digests.every(d => typeof d === 'string' && HASH_ID_RE.test(d))) e.push('digests: an array of sha256:<hex>');
  else {
    const ds = o.digests as string[];
    const sorted = [...ds].sort();
    if (sorted.some((d, i) => d !== ds[i] || (i > 0 && d === sorted[i - 1]))) e.push('digests: must be sorted and without repeats');
  }
  if (signed && typeof o.sig !== 'string') e.push('sig: a string');
  return e;
}

// ---------- public records: accreditation and revocations ----------

export interface AccreditationBody {
  verifier: Did;
  kinds: CredentialKind[];
  valid_from: string;
  valid_until: string;
  deposit: Json;          // the stake in the Accord Network (spec 09 §Stake); null — none
  [k: string]: Json;
}
export interface AccreditationRevokeBody { accreditation: RecordId; since: string; reason: string; [k: string]: Json }
/** copies — ids of this passport's copies (spec 09 §Passport copy batch): revoked together with it. */
export interface CredentialRevokeBody { credential: string; reason: string; copies?: string[]; [k: string]: Json | undefined }

export function accreditationBodyErrors(b: unknown): string[] {
  const e: string[] = [];
  const o = b as Record<string, unknown>;
  if (typeof b !== 'object' || b === null) return ['body: an object'];
  if (!isDid(o.verifier)) e.push('verifier: did');
  if (!Array.isArray(o.kinds) || o.kinds.length === 0 || !o.kinds.every(k => KINDS.includes(k as CredentialKind))) e.push('kinds: a non-empty list of person | organization | vehicle | device');
  if (!isTime(o.valid_from) || !isTime(o.valid_until) || Date.parse(o.valid_until as string) <= Date.parse(o.valid_from as string)) e.push('valid_from / valid_until: RFC 3339, from < until');
  if (!('deposit' in o)) e.push('deposit: missing');
  return e;
}

interface AccreditationEntry { id: RecordId; accreditor: Did; body: AccreditationBody; revokedSince: number | null }

export interface ArbiterAccreditationBody { arbiter: Did; valid_from: string; valid_until: string; url: string; name: string; stake: Json; [k: string]: Json }
interface ArbiterEntry { id: RecordId; accreditor: Did; body: ArbiterAccreditationBody; revokedSince: number | null }

/**
 * The checker's trust view: what it knows from the journals of accreditors and verifiers.
 * Records are first verified as a chain (verifyChain), then passed here.
 */
export class TrustView {
  private readonly roots: Set<Did>;
  private accreditations = new Map<RecordId, AccreditationEntry>();
  /** Revocations that came before the accreditation itself: by accreditation and author (anyone can write a record about any accreditation). */
  private pendingRevokes = new Map<string, number>();
  private pending(id: RecordId, author: Did): number | null { return this.pendingRevokes.get(`${id} ${author}`) ?? null; }
  private revoked = new Map<string, Set<string>>(); // issuer → passport ids
  private arbiters = new Map<RecordId, ArbiterEntry>();
  /** Accreditor → arbiter → its latest address in this accreditor's journal. */
  private addresses = new Map<Did, Map<Did, { url: string; at: number }>>();
  private address(r: SignedRecord, arbiter: Did, url: string) { (this.addresses.get(r.author) ?? this.addresses.set(r.author, new Map()).get(r.author)!).set(arbiter, { url, at: Date.parse(r.created_at) }); }

  constructor(trustRoots: Did[]) { this.roots = new Set(trustRoots); }

  isTrustRoot(d: Did): boolean { return this.roots.has(d); }

  /** Takes records; returns a list of the skipped ones with the reason. Unknown types are ignored. */
  ingest(records: SignedRecord[]): string[] {
    const skipped: string[] = [];
    for (const r of records) {
      const v = verifyRecord(r);
      if (!v.ok) { skipped.push(`${r?.type}: ${v.errors.join('; ')}`); continue; }
      if (r.type === RT.accreditation) {
        if (!this.roots.has(r.author)) { skipped.push('accreditation from an untrusted accreditor'); continue; }
        const errs = accreditationBodyErrors(r.body);
        if (errs.length) { skipped.push(`accreditation: ${errs.join('; ')}`); continue; }
        this.accreditations.set(v.id, { id: v.id, accreditor: r.author, body: r.body as AccreditationBody, revokedSince: this.pending(v.id, r.author) });
      } else if (r.type === RT.arbiterAccreditation) {
        if (!this.roots.has(r.author)) { skipped.push('arbiter accreditation from an untrusted accreditor'); continue; }
        const b = r.body as Partial<ArbiterAccreditationBody>;
        if (!isDid(b?.arbiter) || !isTime(b.valid_from) || !isTime(b.valid_until) || typeof b.url !== 'string') { skipped.push('arbiter accreditation: invalid body'); continue; }
        this.arbiters.set(v.id, { id: v.id, accreditor: r.author, body: b as ArbiterAccreditationBody, revokedSince: this.pending(v.id, r.author) });
        this.address(r, b.arbiter, b.url);
      } else if (r.type === RT.arbiterAddress) {
        const b = r.body as { arbiter?: unknown; url?: unknown } | null;
        if (!this.roots.has(r.author)) { skipped.push('an arbiter\'s address from an untrusted accreditor'); continue; }
        if (!isDid(b?.arbiter) || typeof b!.url !== 'string') { skipped.push('an arbiter\'s address: invalid body'); continue; }
        this.address(r, b!.arbiter as Did, b!.url);
      } else if (r.type === RT.accreditationRevoke) {
        const b = r.body as Partial<AccreditationRevokeBody>;
        if (typeof b?.accreditation !== 'string' || !isTime(b.since)) { skipped.push('accreditation revocation: invalid body'); continue; }
        const since = Date.parse(b.since);
        const a = this.accreditations.get(b.accreditation as RecordId) ?? this.arbiters.get(b.accreditation as RecordId);
        if (a) { if (a.accreditor === r.author) a.revokedSince = Math.min(a.revokedSince ?? Infinity, since); else skipped.push('revocation of an accreditation issued by someone else'); }
        else if (this.roots.has(r.author)) this.pendingRevokes.set(`${b.accreditation} ${r.author}`, Math.min(this.pending(b.accreditation as RecordId, r.author) ?? Infinity, since));
      } else if (r.type === RT.credentialRevoke) {
        const b = r.body as Partial<CredentialRevokeBody>;
        if (typeof b?.credential !== 'string' || (b.copies !== undefined && (!Array.isArray(b.copies) || !b.copies.every(x => typeof x === 'string')))) { skipped.push('passport revocation: invalid body'); continue; }
        let set = this.revoked.get(r.author);
        if (!set) this.revoked.set(r.author, set = new Set());
        set.add(b.credential);
        for (const c of b.copies ?? []) set.add(c);
      }
    }
    return skipped;
  }

  /** The verifier's accreditation for this kind of passport valid at the moment at. */
  accreditationFor(verifier: Did, kind: CredentialKind, at: Date): { id: RecordId; accreditor: Did } | null {
    const t = at.getTime();
    for (const a of this.accreditations.values()) {
      if (a.body.verifier !== verifier || !a.body.kinds.includes(kind)) continue;
      if (t < Date.parse(a.body.valid_from) || t >= Date.parse(a.body.valid_until)) continue;
      if (a.revokedSince !== null && t >= a.revokedSince) continue;
      return { id: a.id, accreditor: a.accreditor };
    }
    return null;
  }

  /** The arbiter's accreditation valid at the moment at. */
  arbiterAccreditation(arbiter: Did, at: Date = new Date()): { id: RecordId; accreditor: Did; url: string; name: string } | null {
    const t = at.getTime();
    for (const a of this.arbiters.values()) {
      if (a.body.arbiter !== arbiter) continue;
      if (t < Date.parse(a.body.valid_from) || t >= Date.parse(a.body.valid_until)) continue;
      if (a.revokedSince !== null && t >= a.revokedSince) continue;
      return { id: a.id, accreditor: a.accreditor, url: this.addresses.get(a.accreditor)?.get(arbiter)?.url ?? a.body.url, name: a.body.name };
    }
    return null;
  }

  /** The latest known address of an arbiter, whether or not it is still accredited: it goes on judging the deals it was drawn for. */
  arbiterUrl(arbiter: Did): string | null {
    let last: { url: string; at: number } | null = null;
    for (const m of this.addresses.values()) { const x = m.get(arbiter); if (x && (!last || x.at > last.at)) last = x; }
    return last?.url ?? null;
  }

  /** All arbiters accredited by trusted accreditors at the moment at, with addresses. */
  accreditedArbiters(at: Date = new Date()): { did: Did; url: string; name: string }[] {
    const seen = new Map<Did, { did: Did; url: string; name: string }>();
    for (const a of this.arbiters.values()) { const x = this.arbiterAccreditation(a.body.arbiter, at); if (x) seen.set(a.body.arbiter, { did: a.body.arbiter, url: x.url, name: x.name }); }
    return [...seen.values()];
  }

  isCredentialRevoked(issuer: Did, credentialId: string): boolean {
    return this.revoked.get(issuer)?.has(credentialId) ?? false;
  }
}

export interface VerifyCredentialOptions {
  now?: Date;
  /** Who is checking. Required if the passport is audience-bound. */
  audience?: Did;
  maxSkewMs?: number;
}

export type CredentialResult =
  | { ok: true; credential: Credential; accreditation: { id: RecordId; accreditor: Did } }
  | { ok: false; errors: string[] };

/**
 * issued_at is put by the issuer, so it proves nothing once the issuer is no longer trusted: whoever has its key could issue
 * passports dated before the accreditation ended. Therefore the accreditation MUST be valid both at the moment of issue and now;
 * when the verifier's accreditation ends, the holder gets a passport from another one (spec 09 §Passport chain).
 *
 * Chain verification: passport signature → verifier accredited at the moment of issue
 * by a trusted accreditor and is still accredited → passport not revoked and not expired.
 */
export function verifyCredential(c: unknown, view: TrustView, opts: VerifyCredentialOptions = {}): CredentialResult {
  const errors = credentialStructureErrors(c, true);
  if (errors.length) return { ok: false, errors };
  const cred = c as Credential;
  let sig: Uint8Array;
  try { sig = fromB64u(cred.sig); } catch { return { ok: false, errors: ['sig: not base64url'] }; }
  if (!verifyBytes(cred.issuer, sig, credentialSigningBytes(cred), { at: cred.issued_at })) return { ok: false, errors: ['sig: the signature does not match'] };

  const now = (opts.now ?? new Date()).getTime();
  const skew = opts.maxSkewMs ?? DEFAULT_SKEW_MS;
  if (Date.parse(cred.issued_at) > now + skew) errors.push('issued_at: from the future');
  if (Date.parse(cred.expires_at) <= now) errors.push('the passport has expired');
  if (cred.audience !== null && cred.audience !== opts.audience) errors.push('the passport is addressed to another recipient');
  const acc = view.accreditationFor(cred.issuer, cred.kind, new Date(cred.issued_at));
  if (!acc) errors.push('the verifier was not accredited by a trusted accreditor at the moment of issue');
  else if (!view.accreditationFor(cred.issuer, cred.kind, new Date(now))) errors.push('the verifier is no longer accredited: its accreditation has expired or is revoked');
  if (view.isCredentialRevoked(cred.issuer, cred.id)) errors.push('the passport is revoked');
  return errors.length || !acc ? { ok: false, errors } : { ok: true, credential: cred, accreditation: acc };
}

// ---------- presentation ----------

export interface PresentationBody { credential: Credential; disclosures: Disclosure[] }

/** Select the claims to disclose by name. */
export const selectDisclosures = (all: Disclosure[], names: string[]): Disclosure[] => all.filter(d => names.includes(d.name));

/**
 * A presentation is an envelope from the passport holder to the recipient. The envelope's signature proves
 * that the holder itself is presenting, and `to` and the expiry prevent forwarding the presentation to others.
 */
export function createPresentation(holder: KeyPair, input: { to: Did; credential: Credential; disclosures: Disclosure[]; now?: Date; ttlMs?: number }): Envelope {
  if (input.credential.subject !== holder.did) throw new Error('only its holder can present a passport');
  const body: PresentationBody = { credential: input.credential, disclosures: input.disclosures };
  return createEnvelope(holder, { to: input.to, type: MT_PRESENT, body: body as unknown as Json, ...(input.now ? { now: input.now } : {}), ...(input.ttlMs ? { ttlMs: input.ttlMs } : {}) });
}

export type PresentationResult =
  | { ok: true; holder: Did; credential: Credential; claims: Record<string, Json>; accreditation: { id: RecordId; accreditor: Did } }
  | { ok: false; errors: string[] };

/** Verification of a passport with disclosed claims presented by participant holder. */
export function verifyCredentialBundle(body: unknown, holder: Did, view: TrustView, opts: VerifyCredentialOptions = {}): PresentationResult {
  const b = body as Partial<PresentationBody> | null;
  if (!b || typeof b !== 'object' || !Array.isArray(b.disclosures)) return { ok: false, errors: ['expected { credential, disclosures }'] };
  const cr = verifyCredential(b.credential, view, opts);
  if (!cr.ok) return cr;
  if (cr.credential.subject !== holder) return { ok: false, errors: ['the passport is not presented by its holder'] };
  const digests = new Set(cr.credential.digests);
  const claims: Record<string, Json> = {};
  const errors: string[] = [];
  for (const d of b.disclosures as unknown[]) {
    const x = d as Partial<Disclosure>;
    if (!x || typeof x.salt !== 'string' || typeof x.name !== 'string' || !('value' in x)) { errors.push('disclosure: { salt, name, value }'); continue; }
    try { assertAccordJson(x.value); } catch (err) { errors.push((err as Error).message); continue; }
    if (!digests.has(disclosureDigest(x as Disclosure))) { errors.push(`claim ${x.name}: not from this passport`); continue; }
    if (x.name in claims) { errors.push(`claim ${x.name}: repeated`); continue; }
    claims[x.name] = x.value as Json;
  }
  return errors.length ? { ok: false, errors } : { ok: true, holder, credential: cr.credential, claims, accreditation: cr.accreditation };
}

export function verifyPresentation(envelope: unknown, view: TrustView, opts: VerifyEnvelopeOptions & { self: Did }): PresentationResult {
  const ev = verifyEnvelope(envelope, opts);
  if (!ev.ok) return ev;
  if (ev.envelope.type !== MT_PRESENT) return { ok: false, errors: [`type: expected ${MT_PRESENT}`] };
  return verifyCredentialBundle(ev.envelope.body, ev.envelope.from, view, { audience: opts.self, ...(opts.now ? { now: opts.now } : {}) });
}
