// Example: a pharmacy's rule for "prescription" items. The core and the commerce profile do not know what a prescription is: they check
// the document (signatures, holder, fields, use), and the pharmacy decides whose signatures it accepts (ADR 0014).
import type { Did, PresentedDocument } from 'accord-core';

type Presented = Extract<PresentedDocument, { ok: true }>;

/**
 * A prescription is valid if it was signed first by a doctor entitled to prescribe and then by a medical organization (clinic),
 * and both passports were issued by registries the pharmacy trusts for medical claims. A revoked doctor's passport
 * is visible at once (a subscription to the registry's journal) — the pharmacy no longer sells by such a prescription.
 */
export function rxAccept(healthRegistries: Did[]) {
  return (d: Presented): string | null => {
    const [doctor, ...rest] = d.signers;
    const clinic = rest.at(-1);
    if (!doctor || doctor.kind !== 'person' || doctor.claims.may_prescribe !== true || !healthRegistries.includes(doctor.issuer)) return 'the first signature must be by a doctor entitled to prescribe (license registry passport)';
    if (!clinic || clinic.kind !== 'organization' || clinic.claims.license_kind !== 'clinic' || !healthRegistries.includes(clinic.issuer)) return 'a licensed clinic must sign over the doctor';
    return null;
  };
}
