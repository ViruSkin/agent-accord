// A node of the Accord network: stores blocks, checks and proposes them, accepts operations, sends out events.
// Nodes are connected directly by WebSockets. On startup a node connects to all known nodes itself;
// whoever starts later will connect to us. There are no timer-based retries.
import { takePublic, type TakeInputs } from './will.ts';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalBytes, concat, utf8, fromB64u, toB64u, signBytes, verifyBytes, isDid, signChainClosure, closureCertBytes, type ChainClosure, type Did, type HashId, type Json, type KeyPair, closeOnSilence, reconnectPause, readCapped, WS_IDLE_S } from 'accord-core';
import { brief, POOL_PAGE, type Brief } from './store.ts';
import { CHUNK, groupHash, groupOf, leafBytes, MAX_CHUNKS, MAX_GROUP_BITS, treePart, type TreeName } from './light.ts';
import { MemberTree, memberTreeOf } from './members.ts';
import { Machine, resultForAll, genesisBound, genesisState, keyHistoryOf, nextDeadline, rollAt, validatorsOf, type ChainEvent, type Genesis, type PoolOutput, type State } from './state.ts';
import { stateProof, type StateKey } from './merkle.ts';
import { MAX_BLOCK_BYTES, MAX_BLOCK_TXS, blockId, blockHeader, buildBlock, commitOk, verifyBlock, type Block, type Commit, type Executed, type Vote } from './block.ts';
import { Consensus, type ConsensusMemory, type ConsensusMsg } from './consensus.ts';
import { MAX_TX_BYTES, proofBinding, txErrors, txId, signTx, type Tx } from './tx.ts';
import { accountView } from './views.ts';
import { hex, unhex, NoteTree, proofQueue, verifyWith, transferPublic, lockPublic, claimPublic, ratePublic, purseLockPublic, pursePayPublic, groupSumPublic, movePublic, moveOutPublic, type MoveInputs, type MoveOutInputs, type GroupSumInputs, type PublicInputs, type LockInputs, type ClaimInputs, type RateInputs, claimTaxPublic, type ClaimTaxInputs, personPublic, type PersonInputs } from './zk.ts';
import type { NoteCipher } from './notes.ts';

const SHIELDED = new Set(['shield.mint', 'shield.deposit', 'shield.transfer', 'shield.withdraw', 'shield.redeem', 'shield.escrow.open', 'shield.escrow.deposit', 'shield.escrow.claim', 'shield.escrow.move', 'shield.escrow.spend', 'shield.move.out', 'group.sum', 'will.take']);

/** Which circuit and which public values a shielded operation has. */
function proofOf(tx: Tx): { circuit: 'purselock' | 'pursepay' | 'transfer' | 'lock' | 'claim' | 'groupsum' | 'move' | 'moveout' | 'spend' | 'claimtax' | 'inherit'; list: string[]; proof: string } | null {
  const b = tx.body as { proof?: unknown; inputs?: unknown };
  if (typeof b?.proof !== 'string' || !b.inputs || typeof b.inputs !== 'object') return null;
  try {
    const bind = proofBinding(tx);
    // money of a joint purse (ADR 0127): that the limit is the one of the rule used is checked at execution
    const purse = (b as { purse?: { id: string; limit: string; to?: string; seen: string } }).purse;
    if (purse && (tx.type === 'shield.escrow.open' || tx.type === 'shield.escrow.deposit')) return { circuit: 'purselock', list: purseLockPublic(b.inputs as LockInputs, purse.id, purse.limit, purse.seen, bind), proof: b.proof };
    if (purse && tx.type === 'shield.transfer') return { circuit: 'pursepay', list: pursePayPublic(b.inputs as PublicInputs, purse.id, purse.limit, purse.to ?? hex(0n), purse.seen, bind), proof: b.proof };
    if (tx.type === 'shield.move.out') return { circuit: 'moveout', list: moveOutPublic(b.inputs as MoveOutInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.move') return { circuit: 'move', list: movePublic(b.inputs as MoveInputs, bind), proof: b.proof };
    // spending by power of attorney (ADR 0097): the same public inputs as for a move, proven by the line's recipient
    if (tx.type === 'shield.escrow.spend') return { circuit: 'spend', list: movePublic(b.inputs as MoveInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.open' || tx.type === 'shield.escrow.deposit') return { circuit: 'lock', list: lockPublic(b.inputs as LockInputs, bind), proof: b.proof };
    // a taxable payout (ADR 0099): the public inputs include the hash of the rate table and the tax note
    if (tx.type === 'shield.escrow.claim' && 'tax_cm' in (b.inputs as object)) return { circuit: 'claimtax', list: claimTaxPublic(b.inputs as ClaimTaxInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.claim') return { circuit: 'claim', list: claimPublic(b.inputs as ClaimInputs, bind), proof: b.proof };
    if (tx.type === 'will.take') return { circuit: 'inherit', list: takePublic(b.inputs as TakeInputs, bind), proof: b.proof };
    if (tx.type === 'group.sum') return { circuit: 'groupsum', list: groupSumPublic(b.inputs as GroupSumInputs), proof: b.proof };
    return { circuit: 'transfer', list: transferPublic(b.inputs as PublicInputs, bind), proof: b.proof };
  } catch { return null; }
}

/** Whether an operation needs a proof check: a shielded operation or an anonymous one (with a limit proof). */
export const needsProof = (tx: Tx): boolean => SHIELDED.has(tx.type) || (tx.type === 'vote.cast' && (tx.body as { inputs?: unknown } | null)?.inputs !== undefined) || !!(tx.body as { rl?: unknown } | null)?.rl;

/**
 * Check an operation's proofs (spec 12 §Shielded wallets, §Anonymous sender). The check is asynchronous, so
 * the node does it before executing the block; the execution gets only the result (proofOk).
 */
export async function txProofOk(tx: Tx, urgent = false): Promise<boolean> {
  const rl = (tx.body as { rl?: { proof?: unknown; inputs?: RateInputs } } | null)?.rl;
  const hexOk = (l: string[]) => l.every(x => typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x));
  const checks: Promise<boolean>[] = [];
  if (SHIELDED.has(tx.type)) { const p = proofOf(tx); checks.push(p && hexOk(p.list) ? verifyWith(p.circuit, p.proof, p.list, urgent) : Promise.resolve(false)); }
  if (tx.type === 'vote.cast') { const b = tx.body as { proof?: unknown; inputs?: PersonInputs }; let l: string[] = []; try { l = personPublic(b.inputs as PersonInputs); } catch { l = []; } checks.push(typeof b.proof === 'string' && l.length && hexOk(l) ? verifyWith('person', b.proof, l, urgent) : Promise.resolve(false)); }
  if (rl) { let l: string[] = []; try { l = ratePublic(rl.inputs as RateInputs); } catch { l = []; } checks.push(typeof rl.proof === 'string' && l.length && hexOk(l) ? verifyWith('ratelimit', rl.proof, l, urgent) : Promise.resolve(false)); }
  return checks.length > 0 && (await Promise.all(checks)).every(Boolean);
}

export interface Peer { did: Did; url: string }
type P2P = ConsensusMsg
  | { t: 'challenge'; c: string }
  | { t: 'hello'; did: Did; height: number; c: string; sig: string }
  | { t: 'tx'; tx: Tx }
  | { t: 'get_blocks'; from: number }
  | { t: 'blocks'; items: { block: Block; commit: Commit }[] }
  | { t: 'decided'; block: Block; commit: Commit }
  | { t: 'closure_sig'; escrow: string; validator: Did; sig: string };

export const WATCH_DOMAIN = 'accord/watch/v1\n';
export const watchBytes = (w: { chain: string; did: Did; c: string }) => concat(utf8(WATCH_DOMAIN), canonicalBytes({ chain: w.chain, did: w.did, c: w.c }));
/** The hello of a node answers the challenge of this very connection: someone else's or an old one is of no use (spec 12 §Links between nodes). */
const helloBytes = (h: { chain: string; did: Did; c: string }) => concat(utf8('accord/p2p-hello/v1\n'), canonicalBytes({ chain: h.chain, did: h.did, c: h.c }));
const challenge = () => toB64u(crypto.getRandomValues(new Uint8Array(32)));

/** Write and wait for the disk: otherwise a power failure would erase what the node has already signed or decided. */
function durable(path: string, flag: 'a' | 'w', text: string) {
  const fd = openSync(path, flag);
  try { const b = Buffer.from(text); for (let off = 0; off < b.length;) off += writeSync(fd, b, off); fsyncSync(fd); } finally { closeSync(fd); }
}

const MAX_DELAY = 2 ** 31 - 1;
const SYNC_BATCH = 200, SYNC_BYTES = 16 * 1024 * 1024;
/** Limits of what strangers can make a node hold (spec 12 §Admission). */
const MEMPOOL_TXS = 20_000, MEMPOOL_BYTES = 128 * 1024 * 1024, MEMPOOL_PER_SENDER = 1000, MEMPOOL_PER_STRANGER = 10, PROOF_QUEUE = 512;
const SOCKETS_PER_NODE = 8, GUESTS = 64, BEACON_WAITERS = 1000, MAX_WATCHERS = 20_000;
type Sock = { send(s: string): unknown; close(): unknown };
/** A link to another node: what we asked it, who it has proven to be, how many old blocks it may still ask for. */
interface Link { sock: Sock; c: string; did: Did | null; budget: number; at: number; busy: number }

/** A subscriber. light — not the whole network but these groups of it (spec 12 §Light wallet). */
interface Watcher { did: Did; light?: { bits: number; groups: Set<number> } }
/** How many groups one light wallet may follow. */
const MAX_GROUPS = 4096;
const lightOf = (x: unknown): { bits: number; groups: Set<number> } | null => {
  const l = x as { bits?: unknown; groups?: unknown } | null;
  if (!l || !Number.isInteger(l.bits) || (l.bits as number) < 0 || (l.bits as number) > MAX_GROUP_BITS || !Array.isArray(l.groups) || l.groups.length > MAX_GROUPS || !l.groups.every(g => Number.isInteger(g) && g >= 0 && g < 2 ** (l.bits as number))) return null;
  return { bits: l.bits as number, groups: new Set(l.groups as number[]) };
};
/** What one operation (or the deadlines at the start of a block) has done, and the ids it concerns: an operation, deals, purses. */
interface Batch { hashes: number[]; events: ChainEvent[] }
function batchesOf(events: ChainEvent[]): Batch[] {
  const out: Batch[] = [];
  let ids = new Set<string>(), own: ChainEvent[] = [];
  const end = () => { if (own.length) out.push({ hashes: [...ids].map(groupHash), events: own }); ids = new Set(); own = []; };
  for (const e of events) {
    own.push(e);
    if (e.kind === 'pescrow') ids.add(e.id);
    if (e.kind === 'purse') ids.add(e.purse);
    if (e.kind === 'tx') { ids.add(e.id); end(); }
  }
  end();
  return out;
}
const IN_GROUPS = new Set(['pescrow', 'pool', 'tx', 'member']);
/** What of these a subscriber hears: their own and the common ones; a light wallet — the common ones of its groups, without the encrypted notes. */
function heardBy(w: Watcher, all: ChainEvent[], batches: () => Batch[]): ChainEvent[] {
  const l = w.light, mine = (e: ChainEvent) => e.to.includes(w.did), common = (e: ChainEvent) => !!(e as { all?: true }).all;
  if (!l) return all.filter(e => mine(e) || common(e));
  return batches().flatMap(b => {
    const near = b.hashes.some(h => l.groups.has(groupOf(h, l.bits)));
    return b.events.filter(e => mine(e) || (common(e) && (!IN_GROUPS.has(e.kind) || (near && e.kind !== 'member')))).map(e => (e.kind === 'pool' ? { ...e, outputs: e.outputs.map(brief) as PoolOutput[] } : e));
  });
}

export interface NodeOptions {
  dir: string;
  genesis: Genesis;
  keys: KeyPair;
  port: number;
  hostname?: string;
  peers?: Peer[];
  timeouts?: { propose: number; vote: number; step: number };
  /** The node has stopped by itself because it could not go on. */
  onFail?: (e: Error) => void;
  /** For tests: one's own clock. */
  clock?: () => number;
}

/** A root key set signs with SLH-DSA too (about 50 KB), and the signature carries the rotations. */
const MAX_WATCH_HELLO = 256 * 1024;

export class ChainNode {
  state: State;
  private mempool = new Map<HashId, Tx>();
  private consensus: Consensus;
  /** Links with the nodes that have proven who they are. One node may have several (it dialled us and we dialled it): none of them is displaced by another. */
  private links = new Map<Sock, Link>();
  private mempoolBytes = 0;
  private bySender = new Map<Did, number>();
  private watchers = new Map<Sock, Watcher>();
  /** The events of recent blocks: to resend to a subscriber whose connection broke (from the height up to which it received everything). */
  private recent: { height: number; time: number; events: Executed['events']; batches?: Batch[] }[] = [];
  private blockListeners = new Set<(b: Block, ev: ChainEvent[], results: Executed['results']) => void>();
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private server: ReturnType<typeof Bun.serve>;
  private blocksPath: string;
  /** Where each decided block lies in the file and its time: the blocks themselves are not kept in memory. */
  private index: { off: number; len: number; time: number }[] = [];
  private blocksEnd = 0;
  private beaconWaiters = new Set<() => void>();
  /** The last decided block and the decision on it: for proofs of state leaves (/proof). */
  private lastDecided: { block: Block; commit: Commit } | null = null;
  private now: () => number;
  private syncing = { height: -1, at: 0 };
  /** Operations whose proofs have been checked. The check is asynchronous — before the block is executed. */
  private verified = new Set<HashId>();
  private proofOk = (id: HashId) => this.verified.has(id);
  /** Notes and nullifiers — for snapshots to wallets. */
  private outputs: PoolOutput[] = [];
  private tree = new NoteTree();
  /** Notes that came from deals and purses, with the groups these belong to: for a light wallet that was away. */
  private marked: { at: number; hashes: number[]; outputs: Brief[]; nullifiers: string[] }[] = [];
  private nullifiers: string[] = [];
  private members: { index: number; leaf: string }[] = [];
  /** Validators' signatures under deal closure certificates (spec 07). */
  private closureSigs = new Map<string, Map<Did, string>>();

  constructor(private o: NodeOptions) {
    this.now = o.clock ?? (() => Date.now());
    if (!genesisBound(o.genesis)) throw new Error('the network name must be bound to its genesis (bindGenesis)');
    mkdirSync(o.dir, { recursive: true });
    this.blocksPath = join(o.dir, 'blocks.jsonl');
    const gPath = join(o.dir, 'genesis.json');
    if (!existsSync(gPath)) writeFileSync(gPath, JSON.stringify(o.genesis, null, 2) + '\n');
    this.state = genesisState(o.genesis);
    // restore the state from our own blocks
    if (existsSync(this.blocksPath)) {
      const file = readFileSync(this.blocksPath);
      for (let off = 0; off < file.length;) {
        const nl = file.indexOf(10, off);
        // the last line without an end was torn by a crash: the block was not acknowledged by us, the other nodes will send it again
        if (nl < 0) { truncateSync(this.blocksPath, off); break; }
        const { block, commit, bad } = JSON.parse(file.toString('utf8', off, nl)) as { block: Block; commit: Commit; bad?: HashId[] };
        // proofs were checked when the block was decided; those that failed are recorded next to the block — the same execution result
        const failed = new Set(bad ?? []);
        const v = verifyBlock(this.state, block, block.time, id => !failed.has(id));
        if (!v.ok) throw new Error(`block ${block.height}: ${v.error}`);
        this.lastDecided = { block, commit };
        this.index.push({ off, len: nl - off, time: block.time });
        this.state = v.exec.state;
        this.notePool(v.exec.events);
        this.blocksEnd = off = nl + 1;
      }
    }
    const votesPath = join(o.dir, 'consensus.json');
    this.consensus = new Consensus({
      keys: o.keys, chain: o.genesis.chain,
      validators: () => validatorsOf(this.state),
      build: () => this.build(),
      valid: (b, fresh) => verifyBlock(this.state, b, this.now(), this.proofOk, fresh).ok,
      failed: e => this.fail(e),
      broadcast: m => this.broadcast(m),
      decide: (b, c) => this.commit(b, c, true),
      behind: h => this.requestSync(h),
      equivocation: (a, b) => this.reportEquivocation(a, b),
      keyHistory: did => keyHistoryOf(this.state, did),
      memory: existsSync(votesPath) ? JSON.parse(readFileSync(votesPath, 'utf8')) as ConsensusMemory : null,
      // written whole to a temporary file and swapped in: an interrupted write does not spoil the previous file
      persist: m => { durable(votesPath + '.tmp', 'w', JSON.stringify(m)); renameSync(votesPath + '.tmp', votesPath); },
      ...(o.timeouts ? { timeouts: o.timeouts } : {}),
    }, this.state.height + 1);
    // the proofs of our own recorded proposal and of the locked block have to be checked again: the results were only in memory
    const m = existsSync(votesPath) ? JSON.parse(readFileSync(votesPath, 'utf8')) as ConsensusMemory : null;
    if (m?.height === this.state.height + 1) void this.checkProofs([...m.proposals.map(p => p.block), m.lockedValue, m.validValue].flatMap(b => b?.txs ?? []), true);
    this.server = this.serve();
    for (const p of o.peers ?? []) if (p.did !== o.keys.did) this.dial(p);
    this.armDeadline();
  }

  get did() { return this.o.keys.did; }
  get port() { return this.server.port as number; }
  get url() { return `http://${this.o.hostname ?? '127.0.0.1'}:${this.port}`; }
  get height() { return this.state.height; }
  onBlock(fn: (b: Block, ev: ChainEvent[], results: Executed['results']) => void) { this.blockListeners.add(fn); return () => this.blockListeners.delete(fn); }

  private stopped = false;
  /** The node cannot go on (the disk is full, a decided block does not execute): it stops answering instead of living with a wrong state. */
  private fail(e: Error) { console.error(`the node has stopped at height ${this.state.height}:`, e.stack); this.stop(); this.o.onFail?.(e); }
  stop() {
    this.stopped = true;
    this.consensus.stop();
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    for (const s of this.links.keys()) try { s.close(); } catch { /* */ }
    this.server.stop(true);
  }

  // ---------- operations ----------
  private notePool(events: ChainEvent[]) {
    for (const e of events) {
      if (e.kind === 'pool') { for (const o of e.outputs) { this.outputs.push(o); this.tree.set(o.index, unhex(o.cm)); } for (const n of e.nullifiers) this.nullifiers.push(n); }
      if (e.kind === 'member') this.members.push({ index: e.index, leaf: e.leaf });
    }
    for (const b of batchesOf(events)) {
      if (!b.events.some(e => e.kind === 'pescrow' || e.kind === 'purse')) continue;
      const pools = b.events.filter(e => e.kind === 'pool'), outputs = pools.flatMap(e => e.outputs.map(brief));
      if (outputs.length) this.marked.push({ at: outputs[0]!.index, hashes: b.hashes, outputs, nullifiers: pools.flatMap(e => e.nullifiers) });
    }
  }

  /** Check the proofs of shielded operations (once per operation). */
  private async checkProofs(txs: Tx[], urgent = false): Promise<void> {
    await Promise.all(txs.map(async tx => {
      const id = txId(tx);
      if (this.verified.has(id) || !needsProof(tx)) return;
      if (await txProofOk(tx, urgent)) this.verified.add(id);
    }));
  }

  /** An equivocation is noticed — an operation with the proof at once (once per validator step). */
  private reported = new Set<string>();
  private reportEquivocation(a: Vote, b: Vote) {
    const key = `${a.validator}:${a.height}:${a.round}:${a.kind}`;
    if (this.reported.has(key) || this.state.equivocations?.[key]) return;
    this.reported.add(key);
    void this.submit(signTx(this.o.keys, { chain: this.state.chain, type: 'validator.equivocation', body: { votes: [a, b] } as unknown as Json, at: this.now() }));
  }

  /** Accept an operation into the queue and send it to the nodes. What cannot get into a block is refused here, before the costly checks. */
  async submit(tx: Tx, gossip = true): Promise<{ ok: true; id: HashId } | { ok: false; error: string }> {
    const no = (error: string) => ({ ok: false as const, error });
    const size = Buffer.byteLength(JSON.stringify(tx) ?? '');
    if (size > MAX_TX_BYTES) return no(`the operation is larger than ${MAX_TX_BYTES} bytes`);
    const errs = txErrors(tx, this.state.chain, keyHistoryOf(this.state, tx?.from));
    if (errs.length) return no(errs.join('; '));
    const id = txId(tx);
    if (this.mempool.has(id)) return { ok: true, id };
    if (this.mempool.size >= MEMPOOL_TXS || this.mempoolBytes + size > MEMPOOL_BYTES) return no('the node is overloaded: try later');
    const known = new Machine(this.state, this.now()).limitOf(tx.from);
    const cap = known === null || known.limit !== this.state.params.limits.none ? MEMPOOL_PER_SENDER : MEMPOOL_PER_STRANGER;
    if ((this.bySender.get(tx.from) ?? 0) >= cap) return no('too many operations of this sender are waiting');
    if (needsProof(tx) && !this.verified.has(id)) {
      if (proofQueue() >= PROOF_QUEUE) return no('the node is overloaded: try later');
      await this.checkProofs([tx]);
      if (!this.verified.has(id)) return no('the proof does not verify');
    }
    const refused = this.refusal(tx, id);
    if (refused) { this.verified.delete(id); return no(refused); }
    if (!this.mempool.has(id)) {
      this.mempool.set(id, tx); this.mempoolBytes += size;
      this.bySender.set(tx.from, (this.bySender.get(tx.from) ?? 0) + 1);
      if (gossip) this.broadcast({ t: 'tx', tx });
    }
    this.consensus.wake();
    return { ok: true, id };
  }
  /** Why the operation could not be in the next block; null — it could. */
  private refusal(tx: Tx, id: HashId): string | null {
    return new Machine(this.state, Math.max(this.now(), this.state.time + 1), this.proofOk).admit(tx, id, true)?.error ?? null;
  }
  private forget(id: HashId) {
    const tx = this.mempool.get(id);
    this.verified.delete(id);
    if (!tx) return;
    this.mempool.delete(id); this.mempoolBytes -= Buffer.byteLength(JSON.stringify(tx));
    const n = (this.bySender.get(tx.from) ?? 1) - 1;
    if (n > 0) this.bySender.set(tx.from, n); else this.bySender.delete(tx.from);
  }
  /** Drop operations that can no longer get into a block and tell their senders: there will be no result from the network. */
  private prune() {
    for (const [id, tx] of [...this.mempool]) {
      const error = this.refusal(tx, id);
      if (error) { this.forget(id); this.refused(tx, id, error); }
    }
  }
  private refused(tx: Tx, id: HashId, error: string) {
    const all = resultForAll(tx);
    const s = JSON.stringify({ t: 'events', height: this.state.height, time: this.state.time, events: [{ kind: 'tx', id, from: tx.from, type: tx.type, ok: false, error }] });
    const h = groupHash(id);
    for (const [sock, w] of this.watchers) if (w.did === tx.from || (all && (!w.light || w.light.groups.has(groupOf(h, w.light.bits))))) try { sock.send(s); } catch { /* */ }
  }

  private build(): Block {
    const sorted = [...this.mempool].sort((a, b) => a[1].at - b[1].at || (a[1].sig < b[1].sig ? -1 : 1));
    const txs: Tx[] = [];
    let bytes = 2;
    for (const [, tx] of sorted) {
      const n = Buffer.byteLength(JSON.stringify(tx)) + 1;
      if (txs.length >= MAX_BLOCK_TXS || bytes + n > MAX_BLOCK_BYTES) break;
      txs.push(tx); bytes += n;
    }
    const time = Math.max(this.now(), this.state.time + 1);
    const { block, exec } = buildBlock(this.state, txs, time, this.o.keys, this.proofOk);
    for (const r of exec.results) if (r.refused) { const tx = this.mempool.get(r.id); if (tx) { this.forget(r.id); this.refused(tx, r.id, r.error ?? 'refused'); } }
    return block;
  }

  private hasWork() {
    if (this.mempool.size) return true;
    const d = nextDeadline(this.state);
    return d !== null && d <= this.now();
  }

  /** A one-shot trigger for the nearest escrow deadline. */
  private armDeadline() {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    const d = nextDeadline(this.state);
    if (d === null) return;
    this.deadlineTimer = setTimeout(() => { this.deadlineTimer = null; if (this.hasWork()) this.consensus.wake(); else this.armDeadline(); }, Math.min(Math.max(0, d - this.now()), MAX_DELAY));
  }

  // ---------- decision ----------
  private commit(b: Block, c: Commit, announce: boolean) {
    const v = verifyBlock(this.state, b, Math.max(this.now(), b.time), this.proofOk);
    if (!v.ok) throw new Error(`a decided block does not execute: ${v.error}`);
    // the result of checking the proofs is stored with the block: on a restart the block is executed with the same result (spec 12 §Operation)
    const bad = b.txs.map(txId).filter((id, i) => needsProof(b.txs[i]!) && !this.verified.has(id));
    const line = JSON.stringify({ block: b, commit: c, ...(bad.length ? { bad } : {}) }), len = Buffer.byteLength(line);
    durable(this.blocksPath, 'a', line + '\n');
    this.index.push({ off: this.blocksEnd, len, time: b.time }); this.blocksEnd += len + 1;
    this.state = v.exec.state;
    this.lastDecided = { block: b, commit: c };
    for (const fn of [...this.beaconWaiters]) fn();
    this.notePool(v.exec.events);
    for (const tx of b.txs) this.forget(txId(tx));
    if (this.mempool.size) this.prune();
    if (announce) this.broadcast({ t: 'decided', block: b, commit: c });
    this.consensus.reset(this.state.height + 1);
    this.deliver(b, v.exec);
    this.signClosures(v.exec.events);
    for (const fn of this.blockListeners) { try { fn(b, v.exec.events, v.exec.results); } catch { /* a subscriber does not break the node */ } }
    this.armDeadline();
    if (this.hasWork()) queueMicrotask(() => this.consensus.wake());
  }

  /** A block with its decision from another node (we are catching up or missed the decision). The decision is checked before the costly proofs. */
  private async accept(b: Block, c: Commit): Promise<boolean> {
    const next = () => b?.height === this.state.height + 1;
    if (!next() || c?.block !== blockId(b) || c.height !== b.height) return false;
    if (!commitOk(c, validatorsOf(this.state), this.state.chain, did => keyHistoryOf(this.state, did))) return false;
    await this.checkProofs(b.txs, true);
    if (!next() || this.stopped) return false;                       // decided by ourselves meanwhile
    try { this.commit(b, c, false); return true; } catch (e) { this.fail(e as Error); return false; }
  }
  /** Decided blocks from the file, from the number i (from 0). */
  private blocksAt(i: number, count: number): { block: Block; commit: Commit }[] {
    const part: { block: Block; commit: Commit }[] = [];
    if (i < 0 || i >= this.index.length) return part;
    const fd = openSync(this.blocksPath, 'r');
    try {
      for (let bytes = 0; part.length < count && i < this.index.length; i++) {
        const { off, len } = this.index[i]!, buf = Buffer.alloc(len);
        if (part.length && bytes + len > SYNC_BYTES) break;
        for (let n = 0, k; n < len && (k = readSync(fd, buf, n, len - n, off + n)) > 0;) n += k;
        const { block, commit } = JSON.parse(buf.toString('utf8')) as { block: Block; commit: Commit };
        part.push({ block, commit }); bytes += len;
      }
    } finally { closeSync(fd); }
    return part;
  }
  /** The beacon: the first decided block with a time not earlier than at, and the one before it. */
  private beacon(at: number) {
    let lo = 0, hi = this.index.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.index[mid]!.time >= at) hi = mid; else lo = mid + 1; }
    if (lo >= this.index.length) return null;
    return { prev: lo > 0 ? this.blocksAt(lo - 1, 1)[0]!.block : null, ...this.blocksAt(lo, 1)[0]! };
  }

  // ---------- links between nodes ----------
  /** Validators and the nodes from our settings; the rest are guests: they get decided blocks but have no say. */
  private trusted(did: Did) { return validatorsOf(this.state).includes(did) || !!this.o.peers?.some(p => p.did === did); }
  private broadcast(m: P2P) {
    const s = JSON.stringify(m);
    for (const l of this.links.values()) if (l.did && (m.t === 'decided' || this.trusted(l.did))) try { l.sock.send(s); } catch { /* */ }
  }
  private hello(c: string): P2P {
    const h = { chain: this.state.chain, did: this.did, c };
    return { t: 'hello', did: this.did, height: this.state.height, c, sig: toB64u(signBytes(this.o.keys, helloBytes(h))) };
  }
  /** A new connection: ask the other side to prove who it is. */
  private link(sock: Sock) {
    const l: Link = { sock, c: challenge(), did: null, budget: 10, at: this.now(), busy: 0 };
    this.links.set(sock, l);
    sock.send(JSON.stringify({ t: 'challenge', c: l.c }));
  }

  /** A link that broke is dialled again at once, then with a growing pause; missed blocks come after the hello. */
  private dial(p: Peer, attempt = 0, again = false) {
    if (this.stopped) return;
    const u = new URL('/p2p', p.url); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try { ws = new WebSocket(u.toString()); } catch { return; }
    let up = false;
    closeOnSilence(ws);
    ws.onopen = () => { up = true; this.link(ws as unknown as Sock); };
    ws.onmessage = ev => this.onPeer(ws as unknown as Sock, String(ev.data));
    ws.onclose = () => { this.links.delete(ws as unknown as Sock);
      if (up || again) setTimeout(() => this.dial(p, up ? 0 : attempt + 1, true), reconnectPause(up ? 0 : attempt + 1)); };
    ws.onerror = () => { /* the node is not running yet — it will connect to us itself */ };
  }

  private requestSync(h: number) {
    const now = Date.now();
    if (h <= this.state.height || (this.syncing.height === this.state.height && now - this.syncing.at < 1000)) return;   // already asked
    this.syncing = { height: this.state.height, at: now };
    this.broadcast({ t: 'get_blocks', from: this.state.height + 1 });
  }

  private onPeer(sock: Sock, raw: string) {
    const l = this.links.get(sock);
    let m: P2P;
    try { m = JSON.parse(raw) as P2P; } catch { return; }
    if (!l || !m || typeof m !== 'object') return;
    this.handlePeer(l, m);
  }
  /** Catching up goes in its own order, proposals in theirs, votes are handled at once: a flood of one does not hold up the others. */
  private syncQueue: Promise<void> = Promise.resolve();
  private proposalQueue: Promise<void> = Promise.resolve();

  private handlePeer(l: Link, m: P2P) {
    const { sock } = l, say = (x: P2P) => { try { sock.send(JSON.stringify(x)); } catch { /* */ } };
    if (m.t === 'challenge') { if (typeof m.c === 'string' && m.c.length === 43) say(this.hello(m.c)); return; }
    if (m.t === 'hello') {
      if (l.did || !isDid(m.did) || m.did === this.did || m.c !== l.c) return;
      try { if (!verifyBytes(m.did, fromB64u(m.sig), helloBytes({ chain: this.state.chain, did: m.did, c: l.c }), { live: true, history: keyHistoryOf(this.state, m.did) })) return; } catch { return; }
      const same = [...this.links.values()].filter(x => x.did === m.did).length, guests = [...this.links.values()].filter(x => x.did && !this.trusted(x.did)).length;
      if (same >= SOCKETS_PER_NODE || (!this.trusted(m.did) && guests >= GUESTS)) { try { sock.close(); } catch { /* */ } return; }
      l.did = m.did;
      if (m.height > this.state.height) say({ t: 'get_blocks', from: this.state.height + 1 });
      // what was sent while there was no link was lost: the waiting operations and our word at this height
      if (this.trusted(m.did)) { for (const tx of [...this.mempool.values()].slice(0, 500)) say({ t: 'tx', tx }); for (const x of this.consensus.said()) say(x); }
      return;
    }
    if (!l.did) return;                                                  // it has not said who it is
    const trusted = this.trusted(l.did);
    switch (m.t) {
      case 'tx': {
        // each link has a limited number of operations being checked
        if (l.busy >= 64) return;
        l.busy++;
        void this.submit(m.tx, false).catch(() => {}).finally(() => { l.busy--; });
        return;
      }
      case 'get_blocks': {
        if (!Number.isSafeInteger(m.from) || m.from < 1 || m.from > this.index.length) return;
        const now = Date.now();
        l.budget = Math.min(10, l.budget + Math.max(0, now - l.at) / 100); l.at = now;
        if (l.budget < 1) return;
        l.budget--;
        say({ t: 'blocks', items: this.blocksAt(m.from - 1, SYNC_BATCH) });
        return;
      }
      case 'blocks': {
        if (!trusted || !Array.isArray(m.items) || m.items.length > SYNC_BATCH) return;
        this.syncQueue = this.syncQueue.then(async () => {
          let n = 0;
          for (const it of m.items) { if (!it?.block || it.block.height <= this.state.height) continue; if (!(await this.accept(it.block, it.commit))) break; n++; }
          if (n) say({ t: 'get_blocks', from: this.state.height + 1 });
        }).catch(() => {});
        return;
      }
      case 'decided': if (trusted) this.syncQueue = this.syncQueue.then(async () => { if (m.block?.height > this.state.height + 1) this.requestSync(m.block.height); else await this.accept(m.block, m.commit); }).catch(() => {}); return;
      case 'closure_sig': if (trusted) this.addClosureSig(m.escrow, m.validator, m.sig); return;
      case 'proposal':
        if (!trusted) return;
        // a proposal of another height is only a sign that we are behind; the proofs are checked for those that can be voted for
        if (!this.consensus.worth(m.p)) { this.consensus.receive(m); return; }
        this.proposalQueue = this.proposalQueue.then(async () => { if (this.consensus.worth(m.p)) await this.checkProofs(m.p.block.txs ?? [], true); this.consensus.receive(m); }).catch(() => {});
        return;
      case 'vote': if (trusted) this.consensus.receive(m); return;
    }
  }

  // ---------- closure certificates ----------
  /** A deal has closed: the validator signs the certificate and sends the signature to the other validators. */
  private signClosures(events: ChainEvent[]) {
    for (const e of events) if (e.kind === 'pescrow' && e.change.kind === 'closed') this.ownClosureSig(e.id);
  }
  private ownClosureSig(escrow: string) {
    const c = this.state.pescrows[escrow]?.closure as unknown as ChainClosure | undefined;
    if (!c || !validatorsOf(this.state).includes(this.did) || this.closureSigs.get(escrow)?.has(this.did)) return;
    const s = signChainClosure(this.o.keys, c);
    this.addClosureSig(escrow, s.validator, s.sig);
    this.broadcast({ t: 'closure_sig', escrow, validator: s.validator, sig: s.sig });
  }
  private addClosureSig(escrow: string, validator: Did, sig: string) {
    const c = this.state.pescrows[escrow]?.closure as unknown as ChainClosure | undefined;
    if (!c || !validatorsOf(this.state).includes(validator)) return;
    try { if (!verifyBytes(validator, fromB64u(sig), closureCertBytes(c), { live: true, history: keyHistoryOf(this.state, validator) })) return; } catch { return; }
    let m = this.closureSigs.get(escrow); if (!m) this.closureSigs.set(escrow, m = new Map());
    m.set(validator, sig);
  }
  /** The last decided block with its decision (the node's state is the one after it). */
  decided() { return this.lastDecided; }
  /** A closure certificate: the closure from the network state and the validators' signatures collected. */
  closureCert(escrow: string): { closure: ChainClosure; sigs: { validator: Did; sig: string }[] } | null {
    const c = this.state.pescrows[escrow]?.closure as unknown as ChainClosure | undefined;
    if (!c) return null;
    this.ownClosureSig(escrow);
    return { closure: c, sigs: [...(this.closureSigs.get(escrow) ?? new Map<Did, string>()).entries()].map(([validator, sig]) => ({ validator, sig })) };
  }

  // ---------- subscribers ----------
  private deliver(b: Block, exec: Executed) {
    const last: ChainNode['recent'][number] = { height: b.height, time: b.time, events: exec.events };
    this.recent.push(last);
    if (this.recent.length > RECENT_BLOCKS) this.recent.shift();
    for (const [sock, w] of this.watchers) {
      const did = w.did, mine = heardBy(w, exec.events, () => last.batches ??= batchesOf(exec.events));
      if (!mine.length) continue;
      // the account anew — if money or stakes moved where we are a party or the beneficiary
      const account = mine.some(e => e.kind === 'account' || e.kind === 'stake' || e.kind === 'redemption' || e.kind === 'succession');
      try { sock.send(JSON.stringify({ t: 'events', height: b.height, time: b.time, events: mine.map(({ to: _to, ...e }) => { const { all: _a, ...rest } = e as typeof e & { all?: true }; return rest; }), ...(account ? { account: accountView(this.state, did) } : {}) })); } catch { /* */ }
    }
  }

  /** Resend the events of the blocks after since: only one's own and the common ones, as in ordinary delivery. */
  private replay(sock: Sock, w: Watcher, since: number) {
    const did = w.did;
    for (const r of this.recent) {
      if (r.height <= since) continue;
      const mine = heardBy(w, r.events, () => r.batches ??= batchesOf(r.events));
      if (!mine.length) continue;
      const account = mine.some(e => e.kind === 'account' || e.kind === 'stake' || e.kind === 'redemption' || e.kind === 'succession');
      try { sock.send(JSON.stringify({ t: 'events', height: r.height, time: r.time, events: mine.map(({ to: _to, ...e }) => { const { all: _a, ...rest } = e as typeof e & { all?: true }; return rest; }), ...(account ? { account: accountView(this.state, did) } : {}) })); } catch { /* */ }
    }
  }

  /** Open deals, in these groups only for a light wallet. */
  private openDeals(l?: { bits: number; groups: Set<number> }) { return Object.values(this.state.pescrows).filter(e => e.state === 'locked' && (!l || l.groups.has(groupOf(groupHash(e.id), l.bits)))); }
  /** The roll of people as it was when a ballot was opened: one tree for everybody who votes. */
  private rolls = new Map<string, { leaves: string[]; tree: MemberTree }>();
  /** A tree of the network for light wallets: its nodes and its leaves. */
  private treeOf(of: TreeName, ballot: string | null): { at(level: number, i: number): bigint | undefined; size: number; root: bigint; leaves(from: number, to: number): string[] } | null {
    if (of === 'notes') return { at: (l, i) => this.tree.at(l, i), size: this.outputs.length, root: this.tree.root, leaves: (a, b) => this.outputs.slice(a, b).map(o => o.cm) };
    const s = this.state, list = of === 'members' ? s.members : s.people ?? { leaves: [], root: hex(MemberTree.empty().root) };
    let x = { leaves: list.leaves, tree: ballot === null ? memberTreeOf(s, list, of) : null as MemberTree | null };
    if (ballot !== null) {
      const was = s.ballots?.[ballot];
      if (of !== 'people' || !was?.roll || was.closed) return null;
      let r = this.rolls.get(ballot);
      if (!r) { const leaves = rollAt(s, was.roll); this.rolls.set(ballot, r = { leaves, tree: MemberTree.of(leaves.map(unhex)) }); if (this.rolls.size > 4) this.rolls.delete(this.rolls.keys().next().value!); }
      x = r;
    }
    const tree = x.tree!;
    return { at: (l, i) => tree.at(l, i), size: x.leaves.length, root: tree.root, leaves: (a, b) => x.leaves.slice(a, b) };
  }

  private serve() {
    const node = this;
    return Bun.serve<{ kind: 'p2p' | 'watch'; c: string }, never>({
      port: this.o.port, hostname: this.o.hostname ?? '127.0.0.1',
      // a proof check may wait in the engine's queue: do not cut off the request for being idle
      idleTimeout: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/p2p' || url.pathname === '/watch') return srv.upgrade(req, { data: { kind: url.pathname === '/p2p' ? 'p2p' : 'watch', c: challenge() } }) ? undefined : new Response('upgrade', { status: 400 });
        if (url.pathname === '/tx' && req.method === 'POST') {
          let tx: Tx;
          const text = await readCapped(req, MAX_TX_BYTES);
          if (text === null) return Response.json({ ok: false, error: `the operation is larger than ${MAX_TX_BYTES} bytes` }, { status: 413 });
          try { tx = JSON.parse(text) as Tx; } catch { return Response.json({ ok: false, error: 'json' }, { status: 400 }); }
          try {
            const r = await node.submit(tx);
            return Response.json(r, { status: r.ok ? 202 : 400 });
          } catch (e) {
            console.error('node: failure while accepting an operation', (e as Error).stack);
            return Response.json({ ok: false, error: 'node failure' }, { status: 500 });
          }
        }
        // anyone checks it against the network's name
        if (url.pathname === '/genesis') return Response.json(node.o.genesis);
        // outcomes of closed deals in a batch: for a party that was switched off when the deal closed (not polling — once at startup)
        if (url.pathname === '/closed') return Response.json(Object.fromEntries((url.searchParams.get('ids') ?? '').split(',').filter(Boolean).slice(0, 100)
          .map(id => { const e = node.state.pescrows[id]; return [id, e?.state === 'closed' ? e.closure : null]; })));
        if (url.pathname === '/closure') {
          const cert = node.closureCert(url.searchParams.get('id') ?? '');
          return cert ? Response.json(cert) : Response.json({ error: 'the deal is not closed' }, { status: 404 });
        }
        // document uses: by tags that only someone who has seen the document can compute (ADR 0014)
        if (url.pathname === '/uses') {
          const tags = (url.searchParams.get('tags') ?? '').split(',').filter(Boolean).slice(0, 100);
          return Response.json(Object.fromEntries(tags.map(t => [t, node.state.uses?.[t] ?? null])));
        }
        // who holds a transferable document now (a one-time key) and how many transfers there have been
        // auditors and copies of operations (spec 11): the copies are encrypted with the auditors' shares, anyone can read them — nobody can open them
        // tags of the copies for a period — for search by person: who is being looked for is visible only to those holding the keys of k auditors
        if (url.pathname === '/audit/tags') {
          const from = Number(url.searchParams.get('from') ?? 0), to = Number(url.searchParams.get('to') ?? Number.MAX_SAFE_INTEGER);
          return Response.json(Object.values(node.state.audits ?? {}).filter(c => c.at >= from && c.at < to).map(c => ({ tx: c.tx, at: c.at, tag: c.tag })));
        }
        if (url.pathname === '/audit') {
          const s = node.state, q = url.searchParams;
          if (!q.has('escrow') && !q.has('tx')) return Response.json(s.audit ?? null);
          const txs = new Set((q.get('tx') ?? '').split(',').filter(Boolean));
          return Response.json(Object.values(s.audits ?? {}).filter(c => (q.has('escrow') && c.escrow === q.get('escrow')) || txs.has(c.tx)));
        }
        // a proof of a state leaf (spec 12 §State root): the key is a JSON array, for example ["balance","did:accord:…","RUB"]
        if (url.pathname === '/proof') {
          let key: StateKey;
          try { key = JSON.parse(url.searchParams.get('key') ?? ''); if (!Array.isArray(key) || !key.every(x => typeof x === 'string' || Number.isSafeInteger(x))) throw 0; } catch { return Response.json({ error: 'key: a JSON array of strings and numbers' }, { status: 400 }); }
          const d = node.decided();
          if (!d) return Response.json({ error: 'there are no blocks yet' }, { status: 404 });
          // several at once: a light wallet hides the one it needs among others
          const more = url.searchParams.getAll('key').slice(1, 16).map(x => { try { const k = JSON.parse(x) as StateKey; return Array.isArray(k) && k.every(y => typeof y === 'string' || Number.isSafeInteger(y)) ? k : null; } catch { return null; } });
          if (more.some(k => !k)) return Response.json({ error: 'key: a JSON array of strings and numbers' }, { status: 400 });
          return Response.json({ block: blockHeader(d.block), commit: d.commit, proof: stateProof(node.state, key), head: stateProof(node.state, ['head']), ...(more.length ? { more: more.map(k => stateProof(node.state, k!)) } : {}) });
        }
        // parts of the trees for light wallets (spec 12 §Light wallet): a whole chunk, never a single path
        if (url.pathname === '/tree' || url.pathname === '/tree/leaves') {
          const q = url.searchParams, of = q.get('of') as TreeName, num = (x: string | null) => (x !== null && /^\d{1,15}$/.test(x) ? Number(x) : -1);
          const t = ['notes', 'members', 'people'].includes(of) ? node.treeOf(of, q.get('ballot')) : null;
          if (!t) return Response.json({ error: 'no such tree' }, { status: 404 });
          if (url.pathname === '/tree') {
            const chunks = (q.get('chunks') ?? '').split(',').map(num);
            if (chunks.length > MAX_CHUNKS || chunks.some(c => c < 0 || c * CHUNK >= Math.max(1, t.size))) return Response.json({ error: `chunks: up to ${MAX_CHUNKS} numbers inside the tree` }, { status: 400 });
            return Response.json(treePart(t.at, t.size, t.root, chunks));
          }
          const c = num(q.get('chunk')), from = num(q.get('from') ?? '0');
          if (c < 0 || from < 0 || from > CHUNK) return Response.json({ error: 'chunk, from: numbers' }, { status: 400 });
          return new Response(leafBytes(t.leaves(c * CHUNK + from, (c + 1) * CHUNK)) as Uint8Array<ArrayBuffer>, { headers: { 'content-type': 'application/octet-stream' } });
        }
        // what deals and purses of these groups have put into the note tree since this place, and hidden moves by the groups of their lines
        if (url.pathname === '/groups') {
          const q = url.searchParams, l = lightOf({ bits: Number(q.get('bits')), groups: (q.get('groups') ?? '').split(',').filter(Boolean).map(Number) }), from = Number(q.get('from') ?? 0);
          if (!l || !Number.isSafeInteger(from)) return Response.json({ error: 'bits, groups, from' }, { status: 400 });
          const near = (h: number[]) => h.some(x => l.groups.has(groupOf(x, l.bits)));
          if (q.get('hidden') === '1') return Response.json(Object.fromEntries(Object.entries(node.state.hidden_lines ?? {}).filter(([cm]) => near([groupHash(cm)]))));
          const found: ChainNode['marked'] = [];
          let next: number | null = null;
          for (const m of node.marked) if (m.at >= from && near(m.hashes)) { if (found.length === POOL_PAGE) { next = m.at; break; } found.push(m); }
          return Response.json({ batches: found.map(m => ({ outputs: m.outputs, nullifiers: m.nullifiers })), next });
        }
        // the roll of people (ADR 0163): now or as it was when a ballot was opened
        if (url.pathname === '/roll') {
          const s = node.state, id = url.searchParams.get('ballot'), was = id === null ? undefined : s.ballots?.[id]?.roll;
          if (id !== null && (!was || s.ballots![id]!.closed)) return Response.json({ error: 'there is no such open ballot for everybody' }, { status: 404 });
          return Response.json(rollAt(s, was));
        }
        if (url.pathname === '/ballot') { const bl = node.state.ballots?.[url.searchParams.get('id') ?? '']; return Response.json(bl ? { organizer: bl.organizer, title: bl.title, options: bl.options, opened_at: bl.opened_at, close_at: bl.close_at, tally: bl.tally, closed: bl.closed, voted: Object.keys(bl.nfs).length, ...(bl.asset !== undefined ? { asset: bl.asset } : {}), ...(bl.hidden ? { hidden: { reveal_until: bl.hidden.reveal_until, unrevealed: bl.hidden.left } } : {}), ...(bl.circle ? { circle: bl.circle } : {}), ...(bl.roll ? { roll: bl.roll } : {}) } : null); }
        if (url.pathname === '/pool') {
          // the history of notes by pages: everyone reads all of it, so the node does not learn whose note is whose
          const num = (k: string) => { const n = Number(url.searchParams.get(k) ?? 0); return Number.isSafeInteger(n) && n >= 0 ? n : 0; }, o = num('outputs'), n = num('nullifiers');
          const page = node.outputs.slice(o, o + POOL_PAGE);
          return Response.json({ outputs: url.searchParams.get('notes') === '1' ? page : page.map(brief), nullifiers: url.searchParams.get('notes') === '1' ? [] : node.nullifiers.slice(n, n + 2 * POOL_PAGE) });
        }
        if (url.pathname === '/council') return Response.json({ accreditors: node.state.accreditors, ...node.state.council, decisions: node.state.decisions ?? {} });
        if (url.pathname === '/tax') return Response.json(node.state.tax?.rates ?? []);
        if (url.pathname === '/revocations') return Response.json(Object.fromEntries((url.searchParams.get('tags') ?? '').split(',').filter(Boolean).slice(0, 100).map(t => [t, node.state.doc_revoked?.[t] ?? null])));
        // hidden review tickets about a participant (spec 07 §Hidden review): the leaves of their tree and the root
        if (url.pathname === '/tickets') {
          const s = node.state, subject = url.searchParams.get('subject') ?? '';
          const t = s.ticket_trees?.[subject], m = s.ticket_leaves?.[subject] ?? {};
          return Response.json({ size: t?.size ?? 0, root: t?.root ?? null, leaves: Array.from({ length: t?.size ?? 0 }, (_, i) => m[String(i)] ?? null) });
        }
        // hidden move: by the hashes of one's own lines — leaves, deadlines, destinations (for whoever missed the event)
        if (url.pathname === '/hidden') return Response.json(Object.fromEntries((url.searchParams.get('cm') ?? '').split(',').filter(Boolean).slice(0, 100).map(c => [c, node.state.hidden_lines?.[c] ?? null])));
        if (url.pathname === '/holding') return Response.json(node.state.holdings?.[`${url.searchParams.get('issuer') ?? ''}#${url.searchParams.get('tag') ?? ''}`] ?? null);
        // the beacon (spec 12 §Beacon): the first decided block with a time not earlier than at and the block before it — randomness that
        // nobody knew before the time; wait=1 — wait for such a block (on the decision event, not by polling)
        if (url.pathname === '/beacon') {
          const at = Number(url.searchParams.get('at'));
          if (!Number.isSafeInteger(at)) return Response.json({ error: 'at: ms' }, { status: 400 });
          const find = () => node.beacon(at);
          let r = find();
          if (!r && url.searchParams.get('wait') === '1') {
            if (node.beaconWaiters.size >= BEACON_WAITERS) return Response.json({ error: 'too many are waiting' }, { status: 503 });
            // only the time is compared with each new block; the block is read once, when it has come
            r = await new Promise(res => { const fn = () => { if (node.state.time >= at) { node.beaconWaiters.delete(fn); res(find()); } }; node.beaconWaiters.add(fn); req.signal.addEventListener('abort', () => { node.beaconWaiters.delete(fn); res(null); }); });
          }
          return r ? Response.json(r) : Response.json({ error: 'there is no such block yet' }, { status: 404 });
        }
        if (url.pathname === '/status') return Response.json({ chain: node.state.chain, ledger: node.state.ledger, height: node.state.height, time: node.state.time, last: node.state.last, validators: validatorsOf(node.state), node: node.did });
        return new Response('not found', { status: 404 });
      },
      websocket: {
        idleTimeout: WS_IDLE_S, maxPayloadLength: 64 * 1024 * 1024,
        open(ws) { if (ws.data.kind === 'p2p') node.link(ws as unknown as Sock); else ws.send(JSON.stringify({ t: 'challenge', c: ws.data.c })); },
        message(ws, msg) {
          if (ws.data.kind === 'p2p') { node.onPeer(ws as unknown as Sock, String(msg)); return; }
          const known = node.watchers.get(ws as unknown as Sock);
          if (known) {
            // a light wallet follows other groups from now on: their open deals come at once, then the events
            let f: { t?: string; n?: number; groups?: unknown };
            try { f = JSON.parse(String(msg)); } catch { return; }
            const l = known.light && f?.t === 'follow' ? lightOf({ bits: known.light.bits, groups: f.groups }) : null;
            if (!l) { ws.close(); return; }
            const fresh = new Set([...l.groups].filter(g => !known.light!.groups.has(g)));
            known.light = l;
            ws.send(JSON.stringify({ t: 'following', n: f.n, height: node.state.height, pescrows: fresh.size ? node.openDeals({ bits: l.bits, groups: fresh }) : [] }));
            return;
          }
          // a participant's subscription to their own account: a signed answer to the challenge of this connection
          let w: { chain: string; did: Did; c: string; sig: string };
          if (msg.length > MAX_WATCH_HELLO || node.watchers.size >= MAX_WATCHERS) { ws.close(); return; }
          try { w = JSON.parse(String(msg)); } catch { ws.close(); return; }
          let ok = false;
          try { ok = w.chain === node.state.chain && isDid(w.did) && w.c === ws.data.c && verifyBytes(w.did, fromB64u(w.sig), watchBytes(w), { live: true, history: keyHistoryOf(node.state, w.did) }); } catch { ok = false; }
          if (!ok) { ws.close(); return; }
          const raw = (w as { light?: unknown }).light, light = raw === undefined ? undefined : lightOf(raw);
          if (light === null) { ws.close(); return; }
          const watcher: Watcher = { did: w.did, ...(light ? { light } : {}) };
          node.watchers.set(ws as unknown as Sock, watcher);
          const since = (w as { since?: unknown }).since, have = (w as { have?: { outputs?: unknown; nullifiers?: unknown } }).have;
          // whoever keeps the history between starts is given only what has come after it
          const from = (n: unknown, all: unknown[]) => (Number.isSafeInteger(n) && (n as number) >= 0 ? Math.min(n as number, all.length) : 0), o = from(have?.outputs, node.outputs), nf = from(have?.nullifiers, node.nullifiers);
          const first = node.recent[0]?.height ?? node.state.height + 1, wills = Object.entries(node.state.wills ?? {}).filter(([, x]) => x.state === 'open'), after = Number((raw as { after?: unknown } | undefined)?.after ?? 0);
          if (light) ws.send(JSON.stringify({ t: 'snapshot', height: node.state.height, time: node.state.time, first, account: accountView(node.state, w.did), wills: wills.filter(([, x]) => (x.at ?? 0) >= after).map(([id]) => id), keys: node.state.key_rotations ?? {}, pescrows: node.openDeals(light) }));
          else ws.send(JSON.stringify({ t: 'snapshot', height: node.state.height, time: node.state.time, first, account: accountView(node.state, w.did), pool: { outputs: o ? node.outputs.slice(o) : node.outputs, nullifiers: nf ? node.nullifiers.slice(nf) : node.nullifiers }, members: node.members, wills: wills.map(([id]) => id), keys: node.state.key_rotations ?? {},
            // open shielded deals also go to everyone: who a party is, they learn by their own keys and openings
            pescrows: node.openDeals() }));
          if (Number.isSafeInteger(since)) node.replay(ws as unknown as Sock, watcher, since as number);
        },
        close(ws) {
          node.watchers.delete(ws as unknown as Sock);
          node.links.delete(ws as unknown as Sock);
        },
      },
    });
  }
}

/** How many recent blocks a node remembers in order to resend events after a broken connection. */
const RECENT_BLOCKS = 1000;

export const signWatch = (keys: KeyPair, chain: string, c: string) => {
  const w = { chain, did: keys.did, c };
  return { ...w, sig: toB64u(signBytes(keys, watchBytes(w))) } as unknown as Json;
};
