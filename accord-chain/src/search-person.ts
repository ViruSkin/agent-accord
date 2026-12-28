// The free share of search goes to a person, not to a key (spec 03 §Search subscription, ADR 0118): "my passport is in the network's list",
// with a tag in the scope of this indexer and this hour. One passport gives one tag an hour; the indexer learns neither whose it is
// nor that two hours or two indexers were visited by the same person. The proof is bound to the one-time key that will search.
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8, type Did } from 'accord-core';
import { membersError, type ReviewPerson } from './review-person.ts';
import { fieldOf, hex, personPublic, verifyWith } from './zk.ts';

export type SearchPerson = ReviewPerson;
export const SEARCH_HOUR_MS = 3_600_000;
export const searchHour = (now = Date.now()): number => Math.floor(now / SEARCH_HOUR_MS);
/** The scope of the tag: 2^43 + 40 bits of the hash — does not overlap with reviews (2^40…) and ballots (2^42…). */
export function searchScope(indexer: Did, hour: number): number {
  const h = sha256(utf8(`accord/search-person/v1\n${indexer}\n${hour}`));
  return 2 ** 43 + (h[0]! * 2 ** 32 + h[1]! * 2 ** 24 + h[2]! * 2 ** 16 + h[3]! * 2 ** 8 + h[4]!);
}
/** The tag is for this key only: whoever overhears the proof gets nothing. */
export const searchPersonMessage = (indexer: Did, hour: number, holder: Did) => hex(fieldOf(utf8(`accord/search-person/v1\n${indexer}\n${hour}\n${holder}`)));

/** Check the proof: the tag nf or an error. taken — whether the tag has been used: asked before the expensive check. */
export async function verifySearchPerson(p: SearchPerson | undefined, o: { indexer: Did; hour: number; holder: Did; validators: Did[][]; taken: (nf: string) => boolean }): Promise<{ nf: string } | { error: string }> {
  if (!p || typeof p.proof !== 'string' || !p.inputs || !p.members) return { error: 'a proof of a passport is required' };
  if (p.inputs.scope !== searchScope(o.indexer, o.hour)) return { error: 'the tag is not for this indexer and this hour' };
  if (p.inputs.msg !== searchPersonMessage(o.indexer, o.hour, o.holder)) return { error: 'the tag is for another key' };
  let pub: string[];
  try { pub = personPublic(p.inputs); } catch { return { error: 'the public values of the tag are wrong' }; }
  if (o.taken(p.inputs.nf)) return { error: 'the free share of this hour has already been given' };
  if (!o.validators.some(v => membersError(p, v) === null)) return { error: 'the list of passports is not confirmed by a network we trust' };
  if (!(await verifyWith('person', p.proof, pub))) return { error: 'the proof does not verify' };
  return { nf: p.inputs.nf };
}
