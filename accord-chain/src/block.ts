// Блоки, голоса, решения. Согласие узлов по списку с мгновенной окончательностью (класс BFT). ADR 0009
import { canonicalBytes, hashId, signBytes, verifyBytes, concat, utf8, toB64u, fromB64u, type VerifyBytesOptions, type Did, type HashId, type KeyPair, type Json } from 'accord-core';
import { Machine, stateHash, type ChainEvent, type State } from './state.ts';
import { inheritTree, unwrapTracked } from './merkle.ts';
import { inheritMembers } from './members.ts';
import type { Tx } from './tx.ts';

export interface Block {
  v: 0;
  chain: string;
  height: number;
  /** Часы сети: время блока, мс. Строго растёт. */
  time: number;
  prev: HashId | null;
  proposer: Did;
  txs: Tx[];
  /** Хеш состояния после блока: узлы исполняют блок сами и сверяют. */
  state: HashId;
}
/**
 * Заголовок блока: вместо операций — их хеш (spec 12 §Блок). id блока — хеш заголовка, поэтому доказательство листа
 * состояния несёт только заголовок: чужие операции блока (и свои недавние) с доказательством не уходят.
 */
export interface BlockHeader extends Omit<Block, 'txs'> { txs: HashId }
export const blockHeader = (b: Block | BlockHeader): BlockHeader => (typeof b.txs === 'string' ? b as BlockHeader : { ...(b as Block), txs: hashId((b as Block).txs as unknown as Json) });
export const blockId = (b: Block | BlockHeader): HashId => hashId(blockHeader(b) as unknown as Json);

export type VoteKind = 'prevote' | 'precommit';
export interface Vote { v: 0; chain: string; kind: VoteKind; height: number; round: number; block: HashId | null; validator: Did; sig: string }
export interface Proposal { v: 0; chain: string; height: number; round: number; valid_round: number; block: Block; proposer: Did; sig: string }
/** Решение по высоте: больше 2/3 узлов подписали precommit за блок. */
export interface Commit { height: number; round: number; block: HashId; precommits: Vote[] }

const VOTE_DOMAIN = 'accord/vote/v0\n', PROPOSAL_DOMAIN = 'accord/proposal/v0\n';
const voteBytes = (v: Omit<Vote, 'sig'>) => concat(utf8(VOTE_DOMAIN), canonicalBytes({ v: v.v, chain: v.chain, kind: v.kind, height: v.height, round: v.round, block: v.block, validator: v.validator }));
const proposalBytes = (p: Omit<Proposal, 'sig'>) => concat(utf8(PROPOSAL_DOMAIN), canonicalBytes({ v: p.v, chain: p.chain, height: p.height, round: p.round, valid_round: p.valid_round, block: blockId(p.block), proposer: p.proposer }));

/** Смены ключей валидаторов по состоянию сети (keyHistoryOf): голос прежним набором после смены не принимается. */
export type KeyHistory = (did: Did) => VerifyBytesOptions['history'];
const sigOk = (did: Did, sig: string, msg: Uint8Array, kh?: KeyHistory) => {
  try { const s = fromB64u(sig), h = kh?.(did); return verifyBytes(did, s, msg, h ? { history: h, live: true } : {}); } catch { return false; }
};

export function signVote(keys: KeyPair, v: Omit<Vote, 'sig' | 'validator' | 'v'>): Vote {
  const u = { v: 0 as const, ...v, validator: keys.did };
  return { ...u, sig: toB64u(signBytes(keys, voteBytes(u))) };
}
export const voteOk = (v: Vote, kh?: KeyHistory): boolean => !!v && v.v === 0 && (v.kind === 'prevote' || v.kind === 'precommit') && sigOk(v.validator, v.sig, voteBytes(v), kh);

export function signProposal(keys: KeyPair, p: Omit<Proposal, 'sig' | 'proposer' | 'v'>): Proposal {
  const u = { v: 0 as const, ...p, proposer: keys.did };
  return { ...u, sig: toB64u(signBytes(keys, proposalBytes(u))) };
}
export const proposalOk = (p: Proposal, kh?: KeyHistory): boolean => !!p && p.v === 0 && !!p.block && sigOk(p.proposer, p.sig, proposalBytes(p), kh);

/** Сколько голосов нужно: больше 2/3 списка. */
export const quorum = (n: number) => Math.floor(2 * n / 3) + 1;
/** Хотя бы один честный узел: f + 1. */
export const oneHonest = (n: number) => Math.floor((n - 1) / 3) + 1;

/** Проверка решения: больше 2/3 узлов списка подписали precommit за этот блок в одном раунде. */
export function commitOk(c: Commit, validators: Did[], chain: string, kh?: KeyHistory): boolean {
  const set = new Set(validators), seen = new Set<Did>();
  for (const v of c.precommits ?? []) {
    if (v.kind !== 'precommit' || v.chain !== chain || v.height !== c.height || v.round !== c.round || v.block !== c.block || !set.has(v.validator) || seen.has(v.validator) || !voteOk(v, kh)) continue;
    seen.add(v.validator);
  }
  return seen.size >= quorum(validators.length);
}

export interface Executed { state: State; events: ChainEvent[]; results: { id: HashId; ok: boolean; code: string | null; error: string | null }[] }

/** Исполнить блок на копии состояния. Время — время блока. */
export type ProofCheck = (id: HashId) => boolean;

export function execute(s: State, txs: Tx[], time: number, proofOk?: ProofCheck): Executed {
  const next = structuredClone(s);
  inheritTree(next, s);                    // дерево родителя: пересчитаются только листья, задетые блоком
  inheritMembers(next, s);                 // и дерево списка анонимного лимита
  const m = new Machine(next, time, proofOk);
  m.begin();
  // сбой в операции не роняет узел: операция записывается как неудачная (одинаково на всех узлах)
  const results = txs.map(tx => { let r: ReturnType<Machine['apply']>; try { r = m.apply(tx); } catch (e) { r = { ok: false, code: 'internal', error: (e as Error).message }; } let id: HashId; try { id = hashId(tx as unknown as Json); } catch { id = 'sha256:' + '0'.repeat(64) as HashId; } return { id, ...r }; });
  next.height = s.height + 1;
  next.time = time;
  next.last = null;
  return { state: next, events: unwrapTracked(m.events), results };
}

/** Собрать блок: исполнить операции и записать хеш получившегося состояния. */
export function buildBlock(s: State, txs: Tx[], time: number, proposer: Did, proofOk?: ProofCheck): { block: Block; exec: Executed } {
  const draft = execute(s, txs, time, proofOk);
  const block: Block = { v: 0, chain: s.chain, height: s.height + 1, time, prev: s.last, proposer, txs, state: stateHash(draft.state) };
  draft.state.last = blockId(block);
  return { block, exec: draft };
}

/** Проверить чужой блок: та же высота, тот же предыдущий, время растёт, состояние сходится. */
export function verifyBlock(s: State, b: Block, now: number, proofOk?: ProofCheck): { ok: true; exec: Executed } | { ok: false; error: string } {
  if (b?.v !== 0 || b.chain !== s.chain) return { ok: false, error: 'другая сеть' };
  if (b.height !== s.height + 1) return { ok: false, error: 'высота' };
  if (b.prev !== s.last) return { ok: false, error: 'предыдущий блок' };
  if (!Number.isSafeInteger(b.time) || b.time <= s.time) return { ok: false, error: 'время блока не растёт' };
  if (b.time > now + s.params.max_drift_ms) return { ok: false, error: 'время блока из будущего' };
  if (!Array.isArray(b.txs) || new Set(b.txs.map(t => t.sig)).size !== b.txs.length) return { ok: false, error: 'повтор операций в блоке' };
  const exec = execute(s, b.txs, b.time, proofOk);
  if (stateHash(exec.state) !== b.state) return { ok: false, error: 'состояние после блока не сходится' };
  exec.state.last = blockId(b);
  return { ok: true, exec };
}
