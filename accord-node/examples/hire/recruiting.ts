// An employer at a job board (ADR 0126): search among anonymous cards, new ones as they appear, an invitation to a published vacancy. Every card is
// checked here again: the signature, the documents, their revocation — the board is not taken at its word.
import { createEnvelope, HttpChannel, request, seal, subscribeStream, type Did, type Document, type Json } from 'accord-core';
import { documentRevocation } from '../../../accord-chain/src/index.ts';
import type { Employer } from './employer-service.ts';
import { MT_JOBS as MT, cardChallenge, cardMatches, checkShown, signInvite, signedCardErrors, type CardQuery, type JobCard, type SignedCard } from './profile.ts';

export interface BoardRef { did: Did; url: string }
export interface Candidate { card: Did; about: JobCard; /** verified documents: what is shown on the card */ documents: { type: string; fields: Record<string, Json> }[]; until: string }

/** A card as the employer may believe it; null — the board has shown something wrong. */
async function verified(e: Employer, board: BoardRef, q: CardQuery, c: SignedCard): Promise<Candidate | null> {
  if (signedCardErrors(c, board.did).length || !cardMatches(q, c)) return null;
  const documents: Candidate['documents'] = [];
  for (const d of c.documents) {
    const x = await checkShown(d, { requester: board.did, challenge: cardChallenge(c.by), view: e.o.trust.view, maxAgeMs: Infinity, revoked: async (doc: Document) => !!await documentRevocation(e.node.party!.client, doc) });
    if (!x.ok) return null;
    documents.push({ type: x.type, fields: x.fields });
  }
  return { card: c.by, about: c.card, documents, until: c.until };
}
const ask = async (e: Employer, board: BoardRef, type: string, answer: string, body: Json) => (await request(new HttpChannel(board.url), e.node.keys, createEnvelope(e.node.keys, { to: board.did, type, body }), answer)).body;

export async function findCandidates(e: Employer, board: BoardRef, q: CardQuery, skip = 0): Promise<{ total: number; candidates: Candidate[] }> {
  const r = await ask(e, board, MT.find, MT.found, { query: q, skip } as unknown as Json) as unknown as { total: number; cards: SignedCard[] };
  return { total: r.total, candidates: (await Promise.all(r.cards.map(c => verified(e, board, q, c)))).filter(c => c !== null) };
}
export function watchCandidates(e: Employer, board: BoardRef, q: CardQuery, on: (c: Candidate) => void) {
  return subscribeStream(board.url, e.node.keys, board.did, MT.watch, { query: q } as unknown as Json, { keep: true, onEvent: env => {
    if (env.type === MT.match) void verified(e, board, q, (env.body as unknown as { card: SignedCard }).card).then(c => { if (c) on(c); }, () => {});
  } });
}
/** Invite the owner of a card to our open vacancy: sealed for the card, the board sees only that there is an invitation. */
export async function invite(e: Employer, board: BoardRef, card: Did, vacancy: string, text?: string): Promise<string> {
  const url = e.node.config().public_url;
  if (!url) throw new Error('the node has no public address');
  const i = signInvite(e.node.keys, { url, card, vacancy, ...(text ? { text } : {}), at: new Date().toISOString() });
  return (await ask(e, board, MT.invite, MT.invite, { card, vacancy, sealed: await seal(i as unknown as Json, [card]) } as unknown as Json) as { id: string }).id;
}
