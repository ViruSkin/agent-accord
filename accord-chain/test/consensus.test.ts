// A validator after a restart: repeats its recorded votes instead of voting anew (spec 12 §Node consensus, ADR 0105)
import { describe, expect, test } from 'bun:test';
import { generateKeyPair } from 'accord-core';
import { Consensus, type ConsensusMemory, type ConsensusMsg } from '../src/consensus.ts';
import { blockId, signProposal, signVote, type Block } from '../src/block.ts';

const keys = Array.from({ length: 4 }, () => generateKeyPair()).sort((a, b) => a.did < b.did ? -1 : 1);
const dids = keys.map(k => k.did);
const block = (n: number, height = 1, round = 0): Block => ({ v: 0, chain: 'x', height, time: n, prev: null, proposer: dids[(height + round) % 4]!, txs: [], state: 'sha256:' + String(n).repeat(64).slice(0, 64) }) as unknown as Block;
const node = (me: number, memory: ConsensusMemory | null = null, height = 1) => {
  const out: ConsensusMsg[] = []; const saved: ConsensusMemory[] = []; let built = 0;
  const c = new Consensus({ keys: keys[me]!, chain: 'x', validators: () => dids, build: () => block(++built + (memory ? 5 : 0), height), valid: () => true,
    broadcast: m => { if (m.t === 'vote') expect((saved.at(-1) ?? memory)?.votes.some(v => v.sig === m.v.sig)).toBe(true); out.push(m); }, decide: () => {}, behind: () => {},
    persist: m => { saved.push(structuredClone(m)); }, memory, timeouts: { propose: 60_000, vote: 60_000, step: 0 } }, height);
  return { c, out, saved, votes: () => out.flatMap(m => m.t === 'vote' ? [m.v] : []) };
};
const proposal = (b: Block, round = 0, height = 1) => ({ t: 'proposal' as const, p: signProposal(keys[(height + round) % 4]!, { chain: 'x', height, round, valid_round: -1, block: b }) });
const vote = (i: number, kind: 'prevote' | 'precommit', b: Block | null, round = 0) => ({ t: 'vote' as const, v: signVote(keys[i]!, { chain: 'x', kind, height: 1, round, block: b && blockId(b) }) });

describe('validator memory', () => {
  test('after a restart at the same step — the same vote, not a different one', () => {
    const a = node(0); a.c.receive(proposal(block(1))); a.c.stop();
    expect(a.votes().map(v => v.block)).toEqual([blockId(block(1))]);
    const b = node(0, a.saved.at(-1)!); b.c.receive(proposal(block(2))); b.c.stop();     // a different block was proposed
    expect(b.votes().map(v => [v.kind, v.block])).toEqual([['prevote', blockId(block(1))]]);
    // without the memory the same node would sign a second vote — an equivocation
    const c = node(0); c.c.receive(proposal(block(2))); c.c.stop();
    expect(c.votes()[0]!.block).toBe(blockId(block(2)));
  });

  test('the locked block is remembered: in the next round it does not vote for another one', () => {
    const a = node(0), x = block(1);
    a.c.receive(proposal(x)); a.c.receive(vote(2, 'prevote', x)); a.c.receive(vote(3, 'prevote', x)); a.c.stop();
    expect(a.votes().map(v => v.kind)).toEqual(['prevote', 'precommit']);
    expect(a.saved.at(-1)!.lockedRound).toBe(0);
    const b = node(0, a.saved.at(-1)!);
    b.c.receive(vote(2, 'prevote', null, 1)); b.c.receive(vote(3, 'prevote', null, 1));   // the network moved to round 1
    b.c.receive(proposal(block(2, 1, 1), 1)); b.c.stop();
    expect(b.votes().filter(v => v.round === 1 && v.kind === 'prevote').map(v => v.block)).toEqual([null]);
  });

  test('after a restart the proposer repeats its proposal', () => {
    const a = node(1); a.c.wake(); a.c.stop();
    const b = node(1, a.saved.at(-1)!); b.c.wake(); b.c.stop();
    const p = (o: ConsensusMsg[]) => o.flatMap(m => m.t === 'proposal' ? [blockId(m.p.block)] : []);
    expect(p(b.out)).toEqual(p(a.out));
  });

  test('the blocks on disk are behind the votes: it stays silent until the recorded height', () => {
    const a = node(0, null, 2); a.c.receive(proposal(block(1, 2), 0, 2)); a.c.stop();
    const b = node(0, a.saved.at(-1)!, 1); b.c.receive(proposal(block(3)));
    expect(b.votes()).toEqual([]);
    b.c.reset(2); b.c.receive(proposal(block(4, 2), 0, 2)); b.c.stop();
    expect(b.votes().map(v => [v.height, v.block])).toEqual([[2, blockId(block(1, 2))]]);
  });
});
