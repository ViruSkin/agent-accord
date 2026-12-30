// Example: a registry of tradespeople and contractors (ADR 0036). People have a passport with an anchor (sphere works) and permits for works
// that must not be done without a permit (electrical, gas); organizations go by name. Document and permit numbers do not
// get into the passport: only 'has a permit'.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';
/** Permits the registry confirms: kind of works → claim in the passport. */
const PERMITS: Record<string, string> = { electric: 'permit_electric', gas: 'permit_gas', food_packaging: 'cert_food_packaging' };

export function worksRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of tradespeople and contractors',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'a document is required: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'required: legal_name' };
      return { reject: 'the registry checks people and organizations' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      const permits = Array.isArray(c.permits) ? (c.permits as Json[]).filter((x): x is string => typeof x === 'string' && x in PERMITS) : [];
      const p = Object.fromEntries(permits.map(x => [PERMITS[x]!, true]));
      if (kind === 'organization') return { legal_name: c.legal_name!, ...p };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('works', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number), ...p };
    },
  };
}
