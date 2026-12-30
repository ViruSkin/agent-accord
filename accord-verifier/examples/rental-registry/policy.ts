// Example: a registry of vehicles for rental (ADR 0013). Renters have a person passport with license categories and an anchor
// (sphere rental); rental vehicles have a vehicle passport on the vehicle's own key with its owner (keeper) and an anchor by VIN.
// Document numbers do not get into the passport: the accreditor computes the anchor.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function rentalRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of vehicles and drivers',
    kinds: ['person', 'organization', 'vehicle'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'a document is required: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'required: legal_name' };
      if (a.kind === 'vehicle') {
        for (const k of ['vin', 'country', 'plate', 'model', 'category', 'inspection_until', 'keeper']) if (typeof c[k] !== 'string') return { reject: `required field: ${k}` };
        if (c.category !== 'A' && c.category !== 'B') return { reject: 'category: A or B' };
        return { approve: true, days: 365 };
      }
      return { reject: 'the registry checks people, rental companies and vehicles' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      // the authority that issues fines (ADR 0043): the renter accepts only its signature under a fine
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.traffic_authority === true ? { traffic_authority: true } : {}) };
      if (kind === 'person') {
        const d = c.document as Doc;
        const cats = Array.isArray(c.licenses) ? (c.licenses as Json[]).filter((x): x is string => typeof x === 'string') : [];
        return { anchor: await ctx.anchor('rental', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number), ...(cats.includes('A') ? { license_a: true } : {}), ...(cats.includes('B') ? { license_b: true } : {}) };
      }
      return { plate: c.plate!, model: c.model!, category: c.category!, inspection_until: c.inspection_until!, keeper: c.keeper!,
        anchor: await ctx.anchor('vehicle', String(c.country), String(c.vin)) };
    },
  };
}
