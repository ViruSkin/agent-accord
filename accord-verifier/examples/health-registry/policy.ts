// Example: a registry of medical licenses. Issues passports to doctors (a person: the right to prescribe)
// and to medical organizations (clinic, pharmacy). Licence numbers do not go into the passport — only the conclusions.
// The registry here is a check of fields; a real one checks against the state register of licenses.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

const ORG_KINDS = ['clinic', 'pharmacy'];

export function healthRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of medical licenses',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') {
        for (const k of ['full_name', 'license_number', 'specialty']) if (typeof c[k] !== 'string') return { reject: `required field: ${k}` };
        return { approve: true, days: 365 };
      }
      if (a.kind === 'organization') {
        if (typeof c.legal_name !== 'string' || typeof c.license_number !== 'string') return { reject: 'required: legal_name and license_number' };
        if (!ORG_KINDS.includes(String(c.license_kind))) return { reject: `license_kind: ${ORG_KINDS.join(' | ')}` };
        return { approve: true, days: 365 };
      }
      return { reject: 'the registry checks doctors and medical organizations' };
    },
    derive(kind, c) {
      if (kind === 'person') return { full_name: c.full_name!, specialty: c.specialty!, may_prescribe: true };
      const out: Record<string, Json> = { legal_name: c.legal_name!, organization: true, license_kind: c.license_kind! };
      return out;
    },
  };
}
