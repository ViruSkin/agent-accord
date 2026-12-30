// Example: a registry for home leasing (ADR 0037). Tenants and private landlords have a person passport with an anchor (sphere lease);
// organizations go by name; a real estate registry is an organization with the title_registry mark: only its signature under
// a title document is accepted by the tenant's agent as the right to lease out. Document numbers do not get into the passport.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function leaseRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of tenants, landlords and title registries',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'a document is required: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'required: legal_name' };
      return { reject: 'the registry checks people and organizations' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.title_registry === true ? { title_registry: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('lease', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number) };
    },
  };
}
