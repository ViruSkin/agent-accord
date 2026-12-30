// Example: a registry for the telecom sphere (ADR 0075). Subscribers have a person passport with an anchor (sphere telecom); operators are
// organizations with the telecom_license mark (a telecom license): the subscriber's agent connects only to those; an emergency
// service is an organization with agency: emergency, the only one an operator lets calls through to without a contract. Document numbers
// do not get into the passport.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function telecomRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of telecom subscribers and operators',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'a document is required: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'required: legal_name' };
      return { reject: 'the registry checks people and organizations' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.telecom_license === true ? { telecom_license: true } : {}), ...(c.agency === 'emergency' ? { agency: 'emergency' } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('telecom', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number) };
    },
  };
}
