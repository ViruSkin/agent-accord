// Blocks, votes, decisions. Consensus of listed nodes with instant finality (BFT class). ADR 0009
import { canonicalBytes, hashId, signBytes, verifyBytes, concat, utf8, toB64u, fromB64u, type SignatureTime, type VerifyBytesOptions, type Did, type HashId, type KeyPair, type Json } from 'accord-core';
import { turnError, turnOf, type Turn } from './random.ts';
import { Machine, stateHash, validatorsOf, type ChainEvent, type State } from './state.ts';
import { inheritTree, unwrapTracked } from './merkle.ts';
import { inheritMembers } from './members.ts';
import type { Tx } from './tx.ts';

export interface Block {
  v: 0;
  chain: string;
  height: number;
  /** The network clock: block time, ms. Strictly increases. */
  time: number;
  prev: HashId | null;
  proposer: Did;
  /** For the network's random number: the proposer's secret, its commitment to the next one and the number after this block. */
  reveal: string | null;
  next: HashId;
  random: HashId;
  txs: Tx[];
  /** The hash of the state after the block: nodes execute the block themselves and compare. */
  state: HashId;
}
/**
 * Block header: their hash instead of the operations (spec 12 §Block). The block id is the hash of the header, so a state leaf
 * proof carries only the header: other people's operations in the block (and one's own recent ones) do not travel with the proof.
 */
export interface BlockHeader extends Omit<Block, 'txs'> { txs: HashId }
export const blockHeader = (b: Block | BlockHeader): BlockHeader => (typeof b.txs === 'string' ? b as BlockHeader : { ...(b as Block), txs: hashId((b as Block).txs as unknown as Json) });
export const blockId = (b: Block | BlockHeader): HashId => hashId(blockHeader(b) as unknown as Json);

export type VoteKind = 'prevote' | 'precommit';
export interface Vote { v: 0; chain: string; kind: VoteKind; height: number; round: number; block: HashId | null; validator: Did; sig: string }
export interface Proposal { v: 0; chain: string; height: number; round: number; valid_round: number; block: Block; proposer: Did; sig: string }
/** The decision at a height: more than 2/3 of the nodes have signed a precommit for the block. */
export interface Commit { height: number; round: number; block: HashId; precommits: Vote[] }

const VOTE_DOMAIN = 'accord/vote/v0\n', PROPOSAL_DOMAIN = 'accord/proposal/v0\n';
const voteBytes = (v: Omit<Vote, 'sig'>) => concat(utf8(VOTE_DOMAIN), canonicalBytes({ v: v.v, chain: v.chain, kind: v.kind, height: v.height, round: v.round, block: v.block, validator: v.validator }));
const proposalBytes = (p: Omit<Proposal, 'sig'>) => concat(utf8(PROPOSAL_DOMAIN), canonicalBytes({ v: p.v, chain: p.chain, height: p.height, round: p.round, valid_round: p.valid_round, block: blockId(p.block), proposer: p.proposer }));

/** Validators' key rotations by the network state (keyHistoryOf): a vote by the previous set is not accepted after a rotation. */
export type KeyHistory = (did: Did) => VerifyBytesOptions['history'];
const sigOk = (did: Did, sig: string, msg: Uint8Array, kh?: KeyHistory, time: SignatureTime = { live: true }) => {
  try { const h = kh?.(did); return verifyBytes(did, fromB64u(sig), msg, { ...time, ...(h ? { history: h } : {}) }); } catch { return false; }
};

export function signVote(keys: KeyPair, v: Omit<Vote, 'sig' | 'validator' | 'v'>): Vote {
  const u = { v: 0 as const, ...v, validator: keys.did };
  return { ...u, sig: toB64u(signBytes(keys, voteBytes(u))) };
}
/**
 * A vote as evidence of an equivocation, possibly brought after the validator rotated its keys: a previous set counts too — the rotation does not
 * undo what was signed — unless its secrets were declared stolen: then it may be the thief who signed.
 */
export const voteEvidenceOk = (v: Vote, kh?: KeyHistory): boolean => voteForm(v) && sigOk(v.validator, v.sig, voteBytes(v), kh, { at: 0 });
const voteForm = (v: Vote): boolean => !!v && v.v === 0 && (v.kind === 'prevote' || v.kind === 'precommit') && Number.isSafeInteger(v.height) && Number.isSafeInteger(v.round) && v.round >= 0;
export const voteOk = (v: Vote, kh?: KeyHistory): boolean => voteForm(v) && sigOk(v.validator, v.sig, voteBytes(v), kh);

export function signProposal(keys: KeyPair, p: Omit<Proposal, 'sig' | 'proposer' | 'v'>): Proposal {
  const u = { v: 0 as const, ...p, proposer: keys.did };
  return { ...u, sig: toB64u(signBytes(keys, proposalBytes(u))) };
}
export const proposalOk = (p: Proposal, kh?: KeyHistory): boolean => !!p && p.v === 0 && !!p.block && Number.isSafeInteger(p.height) && Number.isSafeInteger(p.round) && p.round >= 0 && Number.isSafeInteger(p.valid_round) && sigOk(p.proposer, p.sig, proposalBytes(p), kh);

/** How many votes are needed: more than 2/3 of the list. */
export const quorum = (n: number) => Math.floor(2 * n / 3) + 1;
/** At least one honest node: f + 1. */
export const oneHonest = (n: number) => Math.floor((n - 1) / 3) + 1;

/** Checking a decision: more than 2/3 of the listed nodes have signed a precommit for this block in one round. */
export function commitOk(c: Commit, validators: Did[], chain: string, kh?: KeyHistory): boolean {
  const set = new Set(validators), seen = new Set<Did>();
  if (!Array.isArray(c?.precommits)) return false;
  for (const v of c.precommits) {
    if (!v || v.kind !== 'precommit' || v.chain !== chain || v.height !== c.height || v.round !== c.round || v.block !== c.block || !set.has(v.validator) || seen.has(v.validator) || !voteOk(v, kh)) continue;
    seen.add(v.validator);
  }
  return seen.size >= quorum(validators.length);
}

export interface Executed { state: State; events: ChainEvent[]; results: { id: HashId; ok: boolean; code: string | null; error: string | null; refused?: true }[] }

/** Execute a block on a copy of the state. The time is the block time. */
export type ProofCheck = (id: HashId) => boolean;

export function execute(s: State, txs: Tx[], time: number, proofOk?: ProofCheck, turn?: Turn): Executed {
  const next = structuredClone(s);
  inheritTree(next, s);                    // the parent's tree: only the leaves touched by the block are recomputed
  inheritMembers(next, s);                 // and the tree of the anonymous limit list
  const m = new Machine(next, time, proofOk);
  if (turn) m.turn(turn, s.height + 1);
  m.begin();
  // a failure in an operation does not bring the node down: the operation is recorded as failed (the same on all nodes)
  const results = txs.map(tx => {
    let id: HashId;
    try { id = hashId(tx as unknown as Json); } catch { return { id: `sha256:${'0'.repeat(64)}` as HashId, ok: false, code: 'bad_request', error: 'not an operation', refused: true as const }; }
    try { return { id, ...m.apply(tx) }; } catch (e) { return { id, ok: false, code: 'internal', error: (e as Error).message, refused: true as const }; }
  });
  next.height = s.height + 1;
  next.time = time;
  next.last = null;
  return { state: next, events: unwrapTracked(m.events), results };
}

/** Limits of a block (spec 12 §Admission): the whole block has to be passed on within a round. */
export const MAX_BLOCK_TXS = 2000, MAX_BLOCK_BYTES = 8 * 1024 * 1024;
/** How far the time of a new block may be behind the clocks of those voting for it. */
export const MAX_LAG_MS = 10_000;

/** Build a block: execute the operations, leave out those that are not admitted, write down the hash of the resulting state. */
export function buildBlock(s: State, txs: Tx[], time: number, proposer: KeyPair, proofOk?: ProofCheck): { block: Block; exec: Executed } {
  const turn = turnOf(s, proposer), draft = execute(s, txs, time, proofOk, turn);
  const admitted = txs.filter((_, i) => !draft.results[i]!.refused);   // the refused ones left no trace in the state
  const block: Block = { v: 0, chain: s.chain, height: s.height + 1, time, prev: s.last, ...turn, random: draft.state.random, txs: admitted, state: stateHash(draft.state) };
  draft.state.last = blockId(block);
  return { block, exec: draft };
}

/** fresh — it has just been proposed for the first time: its time is also not far behind now. */
/** Check someone else's block: the same height, the same previous block, the time increases, the state matches. */
export function verifyBlock(s: State, b: Block, now: number, proofOk?: ProofCheck, fresh = false): { ok: true; exec: Executed } | { ok: false; error: string } {
  if (b?.v !== 0 || b.chain !== s.chain) return { ok: false, error: 'another network' };
  if (b.height !== s.height + 1) return { ok: false, error: 'height' };
  if (b.prev !== s.last) return { ok: false, error: 'previous block' };
  if (!Number.isSafeInteger(b.time) || b.time <= s.time) return { ok: false, error: 'the block time does not increase' };
  if (b.time > now + s.params.max_drift_ms) return { ok: false, error: 'the block time is in the future' };
  if (fresh && b.time < now - MAX_LAG_MS) return { ok: false, error: 'the block time lags behind the clock' };
  if (!Array.isArray(b.txs) || b.txs.length > MAX_BLOCK_TXS || b.txs.some(t => !t || typeof t !== 'object') || new Set(b.txs.map(t => t.sig)).size !== b.txs.length) return { ok: false, error: 'repeated operations in the block' };
  if (b.txs.length && utf8(JSON.stringify(b.txs)).length > MAX_BLOCK_BYTES) return { ok: false, error: 'the block is too large' };
  if (!validatorsOf(s).includes(b.proposer)) return { ok: false, error: 'the proposer is not a validator' };
  const turn = { proposer: b.proposer, reveal: b.reveal, next: b.next }, wrong = turnError(s, turn);
  if (wrong) return { ok: false, error: wrong };
  const exec = execute(s, b.txs, b.time, proofOk, turn);
  if (exec.state.random !== b.random) return { ok: false, error: 'the random number does not match' };
  const refused = exec.results.find(r => r.refused);
  if (refused) return { ok: false, error: `an operation that cannot be in a block: ${refused.error}` };
  if (stateHash(exec.state) !== b.state) return { ok: false, error: 'the state after the block does not match' };
  exec.state.last = blockId(b);
  return { ok: true, exec };
}
