// Example: a registry for the title transfer sphere (ADR 0078). Sellers and buyers have a person passport with an anchor (sphere
// property) or are organizations; title registries (land, vehicles) are organizations with the title_registry mark: only
// their signature under a title document and a registry statement is accepted by the buyer's agent. Document numbers do not
// get into the passport.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function propertyRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of people, organizations and title registries',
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
      return { anchor: await ctx.anchor('property', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number) };
    },
  };
}
