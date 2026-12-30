// Example: a 'notary'. The operator looks at what the applicant reported and decides. From the date of birth
// the verifier derives 'over 18' and 'over 21', so that the date of birth need not be shown.
import type { CredentialKind, Json } from 'accord-core';
import type { VerifierPolicy } from '../../src/index.ts';

export function ageClaims(kind: CredentialKind, claims: Record<string, Json>, now: Date): Record<string, Json> {
  const out: Record<string, Json> = { ...claims };
  if (kind !== 'person' || typeof claims.birth_date !== 'string') return out;
  const bd = new Date(claims.birth_date + 'T00:00:00Z');
  if (Number.isNaN(bd.getTime())) return out;
  let age = now.getUTCFullYear() - bd.getUTCFullYear();
  if (now.getUTCMonth() < bd.getUTCMonth() || (now.getUTCMonth() === bd.getUTCMonth() && now.getUTCDate() < bd.getUTCDate())) age--;
  out.age_over_18 = age >= 18;
  out.age_over_21 = age >= 21;
  return out;
}

export const notaryPolicy: VerifierPolicy = {
  name: 'Verification center (operator)',
  kinds: ['person', 'organization'],
  check: () => 'manual',
  // the number of the document does not go into the passport, only the anchor by which the network knows that two passports are one person (ADR 0163)
  async derive(kind, claims, now, ctx) {
    const { document, ...rest } = claims, d = document as { country?: unknown; number?: unknown } | undefined, out = ageClaims(kind, rest, now);
    if (kind !== 'person' || typeof d?.country !== 'string' || typeof d.number !== 'string') return document === undefined ? out : { ...out, document };
    return { ...out, anchor_network: await ctx.anchor('network', d.country, d.number) };
  },
};
