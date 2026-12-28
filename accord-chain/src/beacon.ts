// The network beacon (spec 12 §Beacon): the random number of the first decided block with a time not earlier than T. Before the time nobody knows it, after it
// it is the same for everyone and is checked by the validators' signatures. A source of randomness for "due date" checks (ADR 0056).
import type { Did } from 'accord-core';
import { blockId, commitOk, type Block, type Commit } from './block.ts';

export interface Beacon { chain: string; height: number; time: number; id: string }

/** The beacon of time at: the validator quorum is checked, the block is the first not earlier than at (the previous block is earlier). wait — wait for it. */
export async function beaconAt(url: string, at: number, o: { chain: string; validators: Did[]; wait?: boolean }): Promise<Beacon | null> {
  const res = await fetch(`${url}/beacon?at=${at}${o.wait ? '&wait=1' : ''}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`beacon: HTTP ${res.status}`);
  const r = await res.json() as { prev: Block | null; block: Block; commit: Commit };
  const id = blockId(r.block);
  if (r.commit.block !== id || r.commit.height !== r.block.height || !commitOk(r.commit, o.validators, o.chain)) throw new Error('beacon: the block is not signed by a quorum of validators');
  if (r.block.chain !== o.chain || r.block.time < at) throw new Error('beacon: the block is from another network or before the time');
  if (r.block.height > 1) {
    if (!r.prev || blockId(r.prev) !== r.block.prev || r.prev.time >= at) throw new Error('beacon: the block is not the first after the time');
  }
  return { chain: o.chain, height: r.block.height, time: r.block.time, id: r.block.random };
}
