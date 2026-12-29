// Power of attorney (spec 04 §Deal by power of attorney, ADR 0096): a document held by the representative — on whose
// behalf and within what scope it concludes deals. Signed by the principal (by consent) or by an agency the party
// trusts to appoint representatives (by law: guardianship, a parent). Verified by every party that is offered a deal;
// revocation is the network operation document.revoke (spec 09 §Holder documents), everyone learns at the same moment.
import type { Agreement } from './agreement.ts';
import type { RoleKeySecret } from './staff.ts';
import { draftDocument, signDocument, verifyDocumentPresentation, type Document, type DocumentPresentation, type HeldDocument } from './document.ts';
import { profileName } from './agreement.ts';
import type { TrustView, PresentationBody } from './credential.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { canonicalBytes, type Json } from './canonical.ts';

/** Kind of the power of attorney document — common to all spheres: the core knows it. */
export const POWER_TYPE = 'accord.power';
/** consent — the principal signed it itself; law — appointed by an agency (guardianship, a court, a parent by birth certificate). */
export type PowerBasis = 'consent' | 'law';
/** Scope: names of sphere profiles (without the version) and roles; '*' — any. The validity period is that of the document itself. */
export interface PowerScope { profiles: string[]; roles: string[] }
export interface PowerFields extends PowerScope { principal: Did; basis: PowerBasis }
export const POWER_FIELDS = ['principal', 'basis', 'profiles', 'roles'] as const;

/**
 * Issue a power of attorney. signer — the passport of the signer (the principal or the agency) with disclosed claims:
 * it will be verified by everyone the representative shows it to. For basis 'law' the agency signs (keys — its keys).
 */
export function issuePower(keys: KeyPair, input: { representative: Did; principal?: Did; basis?: PowerBasis; scope: PowerScope; ttlMs: number; signer: PresentationBody; now?: Date }): HeldDocument {
  const basis = input.basis ?? 'consent';
  const principal = input.principal ?? keys.did;
  if (basis === 'consent' && principal !== keys.did) throw new Error('a power of attorney by consent is signed by the principal itself');
  if (principal === input.representative) throw new Error('the representative cannot be the principal itself');
  const scopeErr = scopeErrors(input.scope);
  if (scopeErr.length) throw new Error(scopeErr.join('; '));
  const fields: PowerFields = { principal, basis, profiles: input.scope.profiles, roles: input.scope.roles };
  const { document, disclosures } = draftDocument({ type: POWER_TYPE, holder: input.representative, fields: fields as unknown as Record<string, Json>, ttlMs: input.ttlMs, ...(input.now ? { now: input.now } : {}) });
  if (input.signer.credential.subject !== keys.did) throw new Error('the signer passport does not belong to the signer');
  return { document: signDocument(keys, document), disclosures, signers: [input.signer] };
}

function scopeErrors(s: Partial<PowerScope> | undefined): string[] {
  const ok = (a: unknown) => Array.isArray(a) && a.length > 0 && a.every(x => typeof x === 'string' && x.length > 0);
  return !s || !ok(s.profiles) || !ok(s.roles) ? ['scope: profiles and roles are non-empty lists of strings'] : [];
}

/** Show the power of attorney to a party of the deal: the checker needs all fields. */
export const presentPower = (h: HeldDocument): DocumentPresentation => ({ document: h.document, disclosures: h.disclosures.filter(d => (POWER_FIELDS as readonly string[]).includes(d.name)), signers: h.signers });

/** Whether the power of attorney covers a deal of this profile in this role. */
export const powerCovers = (f: PowerScope, profile: string, role: string) =>
  (f.profiles.includes('*') || f.profiles.includes(profileName(profile))) && (f.roles.includes('*') || f.roles.includes(role));

export interface PowerCheck {
  /** The checker's trust view: the signers' passports are verified by it. */
  view(): TrustView;
  /** Whether the power of attorney is revoked (a query to the network at the moment of verification); without it revocation is not checked. */
  revoked?(doc: Document): Promise<boolean>;
  /** Whom the checker trusts to appoint representatives by law (basis 'law'): by the signer's passport. */
  authority?(signer: { did: Did; kind: string; issuer: Did; claims: Record<string, Json> }): boolean;
}

export type PowerResult = { ok: true; fields: PowerFields; document: Document } | { ok: false; errors: string[] };

/**
 * Verify a power of attorney: presented by the representative (holder), on behalf of principal, for a deal of profile
 * in role. By consent — the principal itself is among the signers; by law — a signer the checker trusts with this
 * (authority). Then — revocation in the network, if the checker asks for it.
 */
export async function verifyPower(raw: unknown, o: { representative: Did; principal: Did; profile: string; role: string; check: PowerCheck; now?: Date }): Promise<PowerResult> {
  const v = verifyDocumentPresentation(raw, o.representative, o.check.view(), o.now ? { now: o.now } : {});
  if (!v.ok) return { ok: false, errors: v.errors.map(e => 'power of attorney: ' + e) };
  if (v.document.type !== POWER_TYPE) return { ok: false, errors: ['this is not a power of attorney'] };
  const f = v.fields as unknown as Partial<PowerFields>;
  const e = scopeErrors(f as PowerScope);
  if (e.length) return { ok: false, errors: e };
  if (f.principal !== o.principal) return { ok: false, errors: ['the power of attorney is from another principal'] };
  if (f.basis === 'consent') { if (!v.signers.some(s => s.did === o.principal)) return { ok: false, errors: ['the power of attorney is not signed by the principal'] }; }
  else if (f.basis === 'law') { if (!o.check.authority || !v.signers.some(s => o.check.authority!(s))) return { ok: false, errors: ['representation by law: we do not trust the signer to appoint representatives'] }; }
  else return { ok: false, errors: ['basis: consent | law'] };
  if (!powerCovers(f as PowerScope, o.profile, o.role)) return { ok: false, errors: [`the power of attorney does not cover ${profileName(o.profile)} in role ${o.role}`] };
  if (o.check.revoked && await o.check.revoked(v.document)) return { ok: false, errors: ['the power of attorney is revoked'] };
  return { ok: true, fields: f as PowerFields, document: v.document };
}

/** Representative → principal: a deal paid for with the principal's money, `{ sealed }` (spec 04 §What the principal is told, ADR 0148). */
export const MT_POWER_DEAL = 'power.deal';
/** opened — the content keys of the sealed parts the representative can open, by their commitments; urls — where the sides are; key — of the principal's role in the deal. */
export interface PowerDeal { agreement: Agreement; opened: Record<string, string>; urls: Record<Did, string>; key?: RoleKeySecret }

/** Whoever holds the key of a role in a deal acts for that role after the deal, under their own did (spec 04 §Acting by the key of the role, ADR 0150). */
const actingBytes = (o: { deal: string; did: Did }) => concat(utf8('accord/acting/v1\n'), canonicalBytes({ deal: o.deal, did: o.did } as unknown as Json));
export const signActing = (key: KeyPair, o: { deal: string; did: Did }): string => toB64u(signBytes(key, actingBytes(o)));
export function actsByKey(key: Did | undefined, sig: unknown, o: { deal: string; did: Did }): boolean {
  try { return !!key && typeof sig === 'string' && verifyBytes(key, fromB64u(sig), actingBytes(o), { live: true }); } catch { return false; }
}
