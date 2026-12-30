// Example: a registry of identity documents. Checks a document that is issued once in a lifetime and issues a person passport
// with anchors by sphere (ADR 0012): an organizer counts tickets per person by the anchor of the sphere events (`anchor`), a classifieds
// board — limits by the anchor of the sphere board (`anchor_board`), a news indexer — one reaction and the comment limit
// per person by the anchor of the sphere news (`anchor_news`). Anchors of different spheres cannot be linked. By `anchor_network` the network
// knows that two passports are one person (ADR 0163). The document number
// does not go into the passport.
import type { VerifierPolicy } from '../../src/index.ts';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function idRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Registry of identity documents',
    kinds: ['person'],
    check: a => a.kind === 'person' && isDoc(a.claims.document) && typeof a.claims.name === 'string' ? { approve: true, days: 365 } : { reject: 'required: name and document: { country, number }' },
    async derive(_kind, c, _now, ctx) {
      const d = c.document as Doc;
      return { name: c.name!, human: true, anchor: await ctx.anchor('events', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number), anchor_board: await ctx.anchor('board', d.country, d.number), anchor_news: await ctx.anchor('news', d.country, d.number) };
    },
  };
}
