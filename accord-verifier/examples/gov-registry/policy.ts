// Example: a state registry (ADR 0039). Citizens have a person passport with an anchor (sphere gov); agencies are organizations
// with the claim agency (which agency it is): only its signature under a certificate or permit is accepted by other agencies and
// checking parties as the signature of the state. Document numbers do not get into the passport.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';
/** Agencies the registry confirms (example). */
const AGENCIES = ['business', 'fire', 'health', 'land', 'police', 'tax', 'court'];

export function govRegistryPolicy(): VerifierPolicy {
  return {
    name: 'State registry of citizens and agencies',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'a document is required: { country, number }' };
      if (a.kind === 'organization') {
        if (typeof c.legal_name !== 'string') return { reject: 'required: legal_name' };
        if (c.agency !== undefined && !AGENCIES.includes(String(c.agency))) return { reject: `agency: ${AGENCIES.join(', ')}` };
        return { approve: true, days: 365 };
      }
      return { reject: 'the registry checks citizens and organizations' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(typeof c.agency === 'string' ? { agency: c.agency } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('gov', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number) };
    },
  };
}
