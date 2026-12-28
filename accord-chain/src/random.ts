// The network's random number (spec 12 §Random number, ADR 0121). Every validator has committed to a secret in advance; proposing a block it
// opens this secret and commits to the next one. The number is mixed from the opened secrets only, so the contents of a block do not affect it.
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { canonicalBytes, concat, utf8, toHex, toB64u, fromB64u, type Did, type HashId, type KeyPair, type Json } from 'accord-core';
import type { State } from './state.ts';

/** What a block carries for the random number: the opened secret (null — there was no commitment yet) and the commitment to the next one. */
export interface Turn { proposer: Did; reveal: string | null; next: HashId }
/** A validator's commitment in the state: how many secrets it has opened and the commitment to the next one. */
export interface Commitment { n: number; commit: HashId }

const id = (b: Uint8Array) => `sha256:${toHex(sha256(b))}` as HashId;
const SECRET = utf8('accord/turn-secret/v0\n'), COMMIT = utf8('accord/turn-commit/v0\n'), RANDOM = utf8('accord/random/v0\n');
export const turnCommit = (reveal: string): HashId => id(concat(COMMIT, fromB64u(reveal)));
export const genesisRandom = (chain: string): HashId => id(concat(RANDOM, canonicalBytes({ chain })));
/** The number after a block. The secret of a former one cannot be used again: the height is mixed in as well. */
export const nextRandom = (prev: HashId, height: number, reveal: string | null): HashId => id(concat(RANDOM, canonicalBytes({ prev, height, reveal } as unknown as Json)));

/** The secret number n is derived from one key set: nothing to store, and after a restart it is the same. */
const secretOf = (own: Uint8Array, chain: string, n: number): string => toB64u(hmac(sha256, sha256(concat(SECRET, own)), utf8(`${chain}\n${n}`)));

/** The turn of a validator: open what it committed to (perhaps with a former key set) and commit to the next secret with the present set. */
export function turnOf(s: Pick<State, 'chain' | 'turns'>, keys: KeyPair): Turn {
  const t = s.turns?.[keys.did], n = t?.n ?? 0;
  const next = turnCommit(secretOf(keys.secretKey, s.chain, n + 1));
  if (!t) return { proposer: keys.did, reveal: null, next };
  const reveal = [keys.secretKey, ...keys.previous].map(k => secretOf(k, s.chain, n)).find(x => turnCommit(x) === t.commit);
  if (!reveal) throw new Error('the secret we committed to is not ours: the keys of this validator are not complete');
  return { proposer: keys.did, reveal, next };
}

/** Whether a block opens exactly what its proposer committed to; null — it does. */
export function turnError(s: Pick<State, 'turns'>, t: Turn): string | null {
  const c = s.turns?.[t.proposer];
  if (typeof t.next !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(t.next)) return 'next: a commitment to the next secret is needed';
  if (!c) return t.reveal === null ? null : 'reveal: this validator has not committed to anything yet';
  if (typeof t.reveal !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(t.reveal) || turnCommit(t.reveal) !== c.commit) return 'reveal: not the secret this validator committed to';
  return null;
}

const DRAW = utf8('accord/draw/v0\n');
/** The lot (spec 12 §Drawing a role): one of the keys by a block's random number; the deal's id makes the lots of one block independent. */
export function drawKey(keys: Did[], random: HashId, escrow: string): Did {
  const sorted = [...keys].sort();
  return sorted[Number(BigInt(`0x${toHex(sha256(concat(DRAW, canonicalBytes({ random, escrow }))))}`) % BigInt(sorted.length))]!;
}
