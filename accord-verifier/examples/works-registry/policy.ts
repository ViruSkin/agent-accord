// Example: a registry of tradespeople and contractors (ADR 0036). People have a passport with an anchor (sphere works) and permits for works
// that must not be done without a permit (electrical, gas); organizations go by name. Document and permit numbers do not
// get into the passport: only 'has a permit'.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';
/** Permits the registry confirms: kind of works → claim in the passport. */
const PERMITS: Record<string, string> = { electric: 'permit_electric', gas: 'permit_gas', food_packaging: 'cert_food_packaging' };

/** Who owns an organization, by the registry's own book: people and other organizations, share — percent. The applicant is not asked: it may not know. */
export type OwnersBook = Record<string, { person?: Doc; organization?: string; share: number }[]>;
const OWNER_SHARE = 25;
/** People behind an organization, also through others: a share in a share is multiplied, several ways to the same person add up. */
export function ownersOf(book: OwnersBook, name: string): Doc[] {
  const sum = new Map<string, { doc: Doc; share: number }>();
  const walk = (n: string, part: number, path: string[]) => { for (const o of book[n] ?? []) {
    const share = part * o.share / 100;
    if (o.person) { const k = JSON.stringify([o.person.country, o.person.number]); sum.set(k, { doc: o.person, share: (sum.get(k)?.share ?? 0) + share }); }
    if (o.organization && !path.includes(o.organization)) walk(o.organization, share, [...path, o.organization]);
  } };
  walk(name, 100, [name]);
  return [...sum.values()].filter(x => x.share >= OWNER_SHARE).map(x => x.doc);
}

export function worksRegistryPolicy(o: { owners?: OwnersBook } = {}): VerifierPolicy {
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
      if (kind === 'organization') {
        // marks of the owners (ADR 0168): the same person gives the same mark in every organization, and nobody can tell who it is
        const owners = await Promise.all(ownersOf(o.owners ?? {}, String(c.legal_name)).map(d => ctx.anchor('owner', d.country, d.number)));
        return { legal_name: c.legal_name!, owners: owners.sort(), ...p };
      }
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('works', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number), ...p };
    },
  };
}
