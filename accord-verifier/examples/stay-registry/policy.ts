// Example: a registry for the hotel sphere (ADR 0077). Guests and private hosts have a person passport with an anchor (sphere
// stay); hotels are organizations, the lodging_license mark (a license to accommodate guests) is given on application; a real estate
// registry is an organization with the title_registry mark: only its signature under a title document is accepted by the guest's
// agent as a private host's right to take guests. Document numbers do not get into the passport.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function stayRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of guests, hotels and title registries',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'a document is required: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'required: legal_name' };
      return { reject: 'the registry checks people and organizations' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.lodging_license === true ? { lodging_license: true } : {}), ...(c.title_registry === true ? { title_registry: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('stay', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number) };
    },
  };
}
