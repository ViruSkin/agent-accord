// Example: a registry for the securities sphere (ADR 0093). Investors have a person passport with an anchor (sphere stocks);
// venues are organizations with the venue_license mark (a trading venue license): the agent places orders only with those.
// Document numbers do not get into the passport.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function stocksRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of venues and investors',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'a document is required: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'required: legal_name' };
      return { reject: 'the registry checks people and organizations' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.venue_license === true ? { venue_license: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('stocks', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number) };
    },
  };
}
