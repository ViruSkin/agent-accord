// A node of the Accord network: stores blocks, checks and proposes them, accepts operations, sends out events.
// Nodes are connected directly by WebSockets. On startup a node connects to all known nodes itself;
// whoever starts later will connect to us. There are no timer-based retries.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalBytes, concat, utf8, fromB64u, toB64u, signBytes, verifyBytes, isDid, signChainClosure, closureCertBytes, type ChainClosure, type Did, type HashId, type Json, type KeyPair, closeOnSilence, reconnectPause, WS_IDLE_S } from 'accord-core';
import { genesisState, keyHistoryOf, nextDeadline, validatorsOf, type ChainEvent, type Genesis, type State } from './state.ts';
import { stateProof, type StateKey } from './merkle.ts';
import { blockId, blockHeader, buildBlock, commitOk, verifyBlock, type Block, type Commit, type Executed, type Vote } from './block.ts';
import { Consensus, type ConsensusMemory, type ConsensusMsg } from './consensus.ts';
import { proofBinding, txErrors, txId, signTx, type Tx } from './tx.ts';
import { accountView } from './views.ts';
import { verifyWith, transferPublic, lockPublic, claimPublic, ratePublic, groupSumPublic, movePublic, moveOutPublic, type MoveInputs, type MoveOutInputs, type GroupSumInputs, type PublicInputs, type LockInputs, type ClaimInputs, type RateInputs, claimTaxPublic, type ClaimTaxInputs, personPublic, type PersonInputs } from './zk.ts';
import type { NoteCipher } from './notes.ts';

const SHIELDED = new Set(['shield.mint', 'shield.deposit', 'shield.transfer', 'shield.withdraw', 'shield.redeem', 'shield.escrow.open', 'shield.escrow.deposit', 'shield.escrow.claim', 'shield.escrow.move', 'shield.escrow.spend', 'shield.move.out', 'group.sum']);

/** Which circuit and which public values a shielded operation has. */
function proofOf(tx: Tx): { circuit: 'transfer' | 'lock' | 'claim' | 'groupsum' | 'move' | 'moveout' | 'spend' | 'claimtax'; list: string[]; proof: string } | null {
  const b = tx.body as { proof?: unknown; inputs?: unknown };
  if (typeof b?.proof !== 'string' || !b.inputs || typeof b.inputs !== 'object') return null;
  try {
    const bind = proofBinding(tx);
    if (tx.type === 'shield.move.out') return { circuit: 'moveout', list: moveOutPublic(b.inputs as MoveOutInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.move') return { circuit: 'move', list: movePublic(b.inputs as MoveInputs, bind), proof: b.proof };
    // spending by power of attorney (ADR 0097): the same public inputs as for a move, proven by the line's recipient
    if (tx.type === 'shield.escrow.spend') return { circuit: 'spend', list: movePublic(b.inputs as MoveInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.open' || tx.type === 'shield.escrow.deposit') return { circuit: 'lock', list: lockPublic(b.inputs as LockInputs, bind), proof: b.proof };
    // a taxable payout (ADR 0099): the public inputs include the hash of the rate table and the tax note
    if (tx.type === 'shield.escrow.claim' && 'tax_cm' in (b.inputs as object)) return { circuit: 'claimtax', list: claimTaxPublic(b.inputs as ClaimTaxInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.claim') return { circuit: 'claim', list: claimPublic(b.inputs as ClaimInputs, bind), proof: b.proof };
    if (tx.type === 'group.sum') return { circuit: 'groupsum', list: groupSumPublic(b.inputs as GroupSumInputs), proof: b.proof };
    return { circuit: 'transfer', list: transferPublic(b.inputs as PublicInputs, bind), proof: b.proof };
  } catch { return null; }
}

/** Whether an operation needs a proof check: a shielded operation or an anonymous one (with a limit proof). */
export const needsProof = (tx: Tx): boolean => SHIELDED.has(tx.type) || tx.type === 'vote.cast' || !!(tx.body as { rl?: unknown } | null)?.rl;

/**
 * Check an operation's proofs (spec 12 §Shielded wallets, §Anonymous sender). The check is asynchronous, so
 * the node does it before executing the block; the execution gets only the result (proofOk).
 */
export async function txProofOk(tx: Tx): Promise<boolean> {
  const rl = (tx.body as { rl?: { proof?: unknown; inputs?: RateInputs } } | null)?.rl;
  const hexOk = (l: string[]) => l.every(x => typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x));
  const checks: Promise<boolean>[] = [];
  if (SHIELDED.has(tx.type)) { const p = proofOf(tx); checks.push(p && hexOk(p.list) ? verifyWith(p.circuit, p.proof, p.list) : Promise.resolve(false)); }
  if (tx.type === 'vote.cast') { const b = tx.body as { proof?: unknown; inputs?: PersonInputs }; let l: string[] = []; try { l = personPublic(b.inputs as PersonInputs); } catch { l = []; } checks.push(typeof b.proof === 'string' && l.length && hexOk(l) ? verifyWith('person', b.proof, l) : Promise.resolve(false)); }
  if (rl) { let l: string[] = []; try { l = ratePublic(rl.inputs as RateInputs); } catch { l = []; } checks.push(typeof rl.proof === 'string' && l.length && hexOk(l) ? verifyWith('ratelimit', rl.proof, l) : Promise.resolve(false)); }
  return checks.length > 0 && (await Promise.all(checks)).every(Boolean);
}

export interface Peer { did: Did; url: string }
type P2P = ConsensusMsg
  | { t: 'hello'; did: Did; height: number }
  | { t: 'tx'; tx: Tx }
  | { t: 'get_blocks'; from: number }
  | { t: 'blocks'; items: { block: Block; commit: Commit }[] }
  | { t: 'decided'; block: Block; commit: Commit }
  | { t: 'closure_sig'; escrow: string; validator: Did; sig: string };

export const WATCH_DOMAIN = 'accord/watch/v0\n';
export const watchBytes = (w: { chain: string; did: Did; at: number }) => concat(utf8(WATCH_DOMAIN), canonicalBytes({ chain: w.chain, did: w.did, at: w.at }));

/** Write and wait for the disk: otherwise a power failure would erase what the node has already signed or decided. */
function durable(path: string, flag: 'a' | 'w', text: string) {
  const fd = openSync(path, flag);
  try { const b = Buffer.from(text); for (let off = 0; off < b.length;) off += writeSync(fd, b, off); fsyncSync(fd); } finally { closeSync(fd); }
}

const MAX_DELAY = 2 ** 31 - 1;
const SYNC_BATCH = 200;
type Sock = { send(s: string): unknown; close(): unknown };

export interface NodeOptions {
  dir: string;
  genesis: Genesis;
  keys: KeyPair;
  port: number;
  hostname?: string;
  peers?: Peer[];
  timeouts?: { propose: number; vote: number; step: number };
  /** For tests: one's own clock. */
  clock?: () => number;
}

export class ChainNode {
  state: State;
  private mempool = new Map<HashId, Tx>();
  private consensus: Consensus;
  private peers = new Map<Did, Sock>();
  private watchers = new Map<Sock, Did>();
  /** The events of recent blocks: to resend to a subscriber whose connection broke (from the height up to which it received everything). */
  private recent: { height: number; time: number; events: Executed['events'] }[] = [];
  private blockListeners = new Set<(b: Block, ev: ChainEvent[], results: Executed['results']) => void>();
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private server: ReturnType<typeof Bun.serve>;
  private blocksPath: string;
  /** Decided blocks in order (for the beacon: the first block with a time not earlier than T). */
  private decidedLog: { block: Block; commit: Commit }[] = [];
  private beaconWaiters = new Set<() => void>();
  /** The last decided block and the decision on it: for proofs of state leaves (/proof). */
  private lastDecided: { block: Block; commit: Commit } | null = null;
  private now: () => number;
  private syncing = false;
  /** Operations whose proofs have been checked. The check is asynchronous — before the block is executed. */
  private verified = new Set<HashId>();
  private proofOk = (id: HashId) => this.verified.has(id);
  /** Notes and nullifiers — for snapshots to wallets. */
  private outputs: { index: number; cm: string; note: NoteCipher | null }[] = [];
  private nullifiers: string[] = [];
  private members: { index: number; leaf: string }[] = [];
  /** Validators' signatures under deal closure certificates (spec 07). */
  private closureSigs = new Map<string, Map<Did, string>>();
  /** Messages from nodes are processed in order, with proofs checked before execution. */
  private inbox: Promise<void> = Promise.resolve();

  constructor(private o: NodeOptions) {
    this.now = o.clock ?? (() => Date.now());
    mkdirSync(o.dir, { recursive: true });
    this.blocksPath = join(o.dir, 'blocks.jsonl');
    const gPath = join(o.dir, 'genesis.json');
    if (!existsSync(gPath)) writeFileSync(gPath, JSON.stringify(o.genesis, null, 2) + '\n');
    this.state = genesisState(o.genesis);
    // restore the state from our own blocks
    if (existsSync(this.blocksPath)) for (const line of readFileSync(this.blocksPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const { block, commit, bad } = JSON.parse(line) as { block: Block; commit: Commit; bad?: HashId[] };
      this.lastDecided = { block, commit };
      this.decidedLog.push({ block, commit });
      // proofs were checked when the block was decided; those that failed are recorded next to the block — the same execution result
      const failed = new Set(bad ?? []);
      const v = verifyBlock(this.state, block, block.time, id => !failed.has(id));
      if (!v.ok) throw new Error(`block ${block.height}: ${v.error}`);
      this.state = v.exec.state;
      this.notePool(v.exec.events);
    }
    const votesPath = join(o.dir, 'consensus.json');
    this.consensus = new Consensus({
      keys: o.keys, chain: o.genesis.chain,
      validators: () => validatorsOf(this.state),
      build: () => this.build(),
      valid: b => verifyBlock(this.state, b, this.now(), this.proofOk).ok,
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
  stop() {
    this.stopped = true;
    this.consensus.stop();
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    for (const s of this.peers.values()) try { s.close(); } catch { /* */ }
    this.server.stop(true);
  }

  // ---------- operations ----------
  private notePool(events: ChainEvent[]) {
    for (const e of events) {
      if (e.kind === 'pool') { this.outputs.push(...e.outputs); this.nullifiers.push(...e.nullifiers); }
      if (e.kind === 'member') this.members.push({ index: e.index, leaf: e.leaf });
    }
  }

  /** Check the proofs of shielded operations (once per operation). */
  private async checkProofs(txs: Tx[]): Promise<void> {
    await Promise.all(txs.map(async tx => {
      const id = txId(tx);
      if (this.verified.has(id) || !needsProof(tx)) return;
      if (await txProofOk(tx)) this.verified.add(id);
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

  /** Accept an operation into the queue and send it to the nodes. */
  async submit(tx: Tx, gossip = true): Promise<{ ok: true; id: HashId } | { ok: false; error: string }> {
    const errs = txErrors(tx, this.state.chain, keyHistoryOf(this.state, tx.from));
    if (errs.length) return { ok: false, error: errs.join('; ') };
    const id = txId(tx);
    if (this.state.seen[id] !== undefined) return { ok: false, error: 'the operation has already been accepted' };
    if (needsProof(tx)) { await this.checkProofs([tx]); if (!this.verified.has(id)) return { ok: false, error: 'the proof does not verify' }; }
    if (!this.mempool.has(id)) {
      this.mempool.set(id, tx);
      if (gossip) this.broadcast({ t: 'tx', tx });
    }
    this.consensus.wake();
    return { ok: true, id };
  }

  private build(): Block {
    const txs = [...this.mempool.values()].sort((a, b) => a.at - b.at || (a.sig < b.sig ? -1 : 1)).slice(0, 2000);
    const time = Math.max(this.now(), this.state.time + 1);
    return buildBlock(this.state, txs, time, this.did, this.proofOk).block;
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
    durable(this.blocksPath, 'a', JSON.stringify({ block: b, commit: c, ...(bad.length ? { bad } : {}) }) + '\n');
    this.state = v.exec.state;
    this.lastDecided = { block: b, commit: c };
    this.decidedLog.push({ block: b, commit: c });
    for (const fn of [...this.beaconWaiters]) fn();
    this.notePool(v.exec.events);
    for (const tx of b.txs) { const id = txId(tx); this.mempool.delete(id); this.verified.delete(id); }
    for (const [id, tx] of this.mempool) if (this.state.seen[id] !== undefined || this.state.time - tx.at >= this.state.params.tx_ttl_ms) this.mempool.delete(id);
    if (announce) this.broadcast({ t: 'decided', block: b, commit: c });
    this.consensus.reset(this.state.height + 1);
    this.deliver(b, v.exec);
    this.signClosures(v.exec.events);
    for (const fn of this.blockListeners) { try { fn(b, v.exec.events, v.exec.results); } catch { /* a subscriber does not break the node */ } }
    this.armDeadline();
    if (this.hasWork()) queueMicrotask(() => this.consensus.wake());
  }

  /** A block with its decision from another node (we are catching up or missed the decision). */
  private accept(b: Block, c: Commit): boolean {
    if (b.height !== this.state.height + 1 || c.block !== blockId(b) || c.height !== b.height) return false;
    if (!commitOk(c, validatorsOf(this.state), this.state.chain, did => keyHistoryOf(this.state, did))) return false;
    try { this.commit(b, c, false); return true; } catch { return false; }
  }

  // ---------- links between nodes ----------
  private broadcast(m: P2P) { const s = JSON.stringify(m); for (const p of this.peers.values()) try { p.send(s); } catch { /* */ } }
  private hello(): P2P { return { t: 'hello', did: this.did, height: this.state.height }; }

  /** A link that broke is dialled again at once, then with a growing pause; missed blocks come after the hello. */
  private dial(p: Peer, attempt = 0, again = false) {
    if (this.stopped) return;
    const u = new URL('/p2p', p.url); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try { ws = new WebSocket(u.toString()); } catch { return; }
    let up = false;
    closeOnSilence(ws);
    ws.onopen = () => { up = true; ws.send(JSON.stringify(this.hello())); };
    ws.onmessage = ev => this.onPeer(ws as unknown as Sock, String(ev.data));
    ws.onclose = () => { for (const [d, s] of this.peers) if (s === (ws as unknown as Sock)) this.peers.delete(d);
      if (up || again) setTimeout(() => this.dial(p, up ? 0 : attempt + 1, true), reconnectPause(up ? 0 : attempt + 1)); };
    ws.onerror = () => { /* the node is not running yet — it will connect to us itself */ };
  }

  private requestSync(h: number) {
    if (this.syncing || h <= this.state.height) return;
    this.syncing = true;
    this.broadcast({ t: 'get_blocks', from: this.state.height + 1 });
    queueMicrotask(() => { this.syncing = false; });
  }

  private onPeer(sock: Sock, raw: string) {
    let m: P2P;
    try { m = JSON.parse(raw) as P2P; } catch { return; }
    this.inbox = this.inbox.then(() => this.handlePeer(sock, m)).catch(() => {});
  }

  private async handlePeer(sock: Sock, m: P2P) {
    switch (m.t) {
      case 'hello':
        if (!isDid(m.did)) return;
        this.peers.set(m.did, sock);
        if (m.height > this.state.height) sock.send(JSON.stringify({ t: 'get_blocks', from: this.state.height + 1 }));
        // answer an incoming connection with our own hello, so that they know us too
        return;
      case 'tx': await this.submit(m.tx, false); return;
      case 'get_blocks': {
        if (!Number.isSafeInteger(m.from) || m.from < 1) return;
        const lines = existsSync(this.blocksPath) ? readFileSync(this.blocksPath, 'utf8').split('\n').filter(Boolean) : [];
        const items = lines.slice(m.from - 1, m.from - 1 + SYNC_BATCH).map(l => JSON.parse(l) as { block: Block; commit: Commit });
        if (items.length) sock.send(JSON.stringify({ t: 'blocks', items }));
        return;
      }
      case 'blocks': {
        let n = 0;
        await this.checkProofs((m.items ?? []).flatMap(it => it.block?.txs ?? []));
        for (const it of m.items ?? []) { if (it.block.height <= this.state.height) continue; if (!this.accept(it.block, it.commit)) break; n++; }
        if (n === SYNC_BATCH) sock.send(JSON.stringify({ t: 'get_blocks', from: this.state.height + 1 }));
        return;
      }
      case 'decided': await this.checkProofs(m.block?.txs ?? []); this.accept(m.block, m.commit); return;
      case 'closure_sig': this.addClosureSig(m.escrow, m.validator, m.sig); return;
      case 'proposal': await this.checkProofs(m.p?.block?.txs ?? []); this.consensus.receive(m); return;
      case 'vote': this.consensus.receive(m); return;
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
    try { if (!verifyBytes(validator, fromB64u(sig), closureCertBytes(c))) return; } catch { return; }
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
    this.recent.push({ height: b.height, time: b.time, events: exec.events });
    if (this.recent.length > RECENT_BLOCKS) this.recent.shift();
    for (const [sock, did] of this.watchers) {
      const mine = exec.events.filter(e => e.to.includes(did) || (e as { all?: true }).all);
      if (!mine.length) continue;
      // the account anew — if money or stakes moved where we are a party or the beneficiary
      const account = mine.some(e => e.kind === 'account' || e.kind === 'stake' || e.kind === 'redemption' || e.kind === 'succession');
      try { sock.send(JSON.stringify({ t: 'events', height: b.height, time: b.time, events: mine.map(({ to: _to, ...e }) => { const { all: _a, ...rest } = e as typeof e & { all?: true }; return rest; }), ...(account ? { account: accountView(this.state, did) } : {}) })); } catch { /* */ }
    }
  }

  /** Resend the events of the blocks after since: only one's own and the common ones, as in ordinary delivery. */
  private replay(sock: Sock, did: Did, since: number) {
    for (const r of this.recent) {
      if (r.height <= since) continue;
      const mine = r.events.filter(e => e.to.includes(did) || (e as { all?: true }).all);
      if (!mine.length) continue;
      const account = mine.some(e => e.kind === 'account' || e.kind === 'stake' || e.kind === 'redemption' || e.kind === 'succession');
      try { sock.send(JSON.stringify({ t: 'events', height: r.height, time: r.time, events: mine.map(({ to: _to, ...e }) => { const { all: _a, ...rest } = e as typeof e & { all?: true }; return rest; }), ...(account ? { account: accountView(this.state, did) } : {}) })); } catch { /* */ }
    }
  }

  private serve() {
    const node = this;
    return Bun.serve<{ kind: 'p2p' | 'watch' }, never>({
      port: this.o.port, hostname: this.o.hostname ?? '127.0.0.1',
      // a proof check may wait in the engine's queue: do not cut off the request for being idle
      idleTimeout: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/p2p' || url.pathname === '/watch') return srv.upgrade(req, { data: { kind: url.pathname === '/p2p' ? 'p2p' : 'watch' } }) ? undefined : new Response('upgrade', { status: 400 });
        if (url.pathname === '/tx' && req.method === 'POST') {
          let tx: Tx; try { tx = await req.json() as Tx; } catch { return Response.json({ ok: false, error: 'json' }, { status: 400 }); }
          try {
            const r = await node.submit(tx);
            return Response.json(r, { status: r.ok ? 202 : 400 });
          } catch (e) {
            console.error('node: failure while accepting an operation', (e as Error).stack);
            return Response.json({ ok: false, error: `node failure: ${(e as Error).message}` }, { status: 500 });
          }
        }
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
          return Response.json({ block: blockHeader(d.block), commit: d.commit, proof: stateProof(node.state, key) });
        }
        if (url.pathname === '/ballot') { const bl = node.state.ballots?.[url.searchParams.get('id') ?? '']; return Response.json(bl ? { organizer: bl.organizer, title: bl.title, options: bl.options, opened_at: bl.opened_at, close_at: bl.close_at, tally: bl.tally, closed: bl.closed, voted: Object.keys(bl.nfs).length } : null); }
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
          const find = () => { const i = node.decidedLog.findIndex(x => x.block.time >= at); return i < 0 ? null : { prev: i > 0 ? node.decidedLog[i - 1]!.block : null, ...node.decidedLog[i]! }; };
          let r = find();
          if (!r && url.searchParams.get('wait') === '1') r = await new Promise(res => { const fn = () => { const x = find(); if (x) { node.beaconWaiters.delete(fn); res(x); } }; node.beaconWaiters.add(fn); req.signal.addEventListener('abort', () => node.beaconWaiters.delete(fn)); });
          return r ? Response.json(r) : Response.json({ error: 'there is no such block yet' }, { status: 404 });
        }
        if (url.pathname === '/status') return Response.json({ chain: node.state.chain, ledger: node.state.ledger, height: node.state.height, time: node.state.time, last: node.state.last, validators: validatorsOf(node.state), node: node.did });
        return new Response('not found', { status: 404 });
      },
      websocket: {
        idleTimeout: WS_IDLE_S,
        open(ws) { if (ws.data.kind === 'p2p') ws.send(JSON.stringify(node.hello())); },
        message(ws, msg) {
          if (ws.data.kind === 'p2p') { node.onPeer(ws as unknown as Sock, String(msg)); return; }
          // a participant's subscription to their own account: a signed hello
          let w: { chain: string; did: Did; at: number; sig: string };
          try { w = JSON.parse(String(msg)); } catch { ws.close(); return; }
          let ok = false;
          try { ok = w.chain === node.state.chain && isDid(w.did) && Math.abs(node.now() - w.at) < 120_000 && verifyBytes(w.did, fromB64u(w.sig), watchBytes(w)); } catch { ok = false; }
          if (!ok) { ws.close(); return; }
          node.watchers.set(ws as unknown as Sock, w.did);
          const since = (w as { since?: unknown }).since;
          ws.send(JSON.stringify({ t: 'snapshot', height: node.state.height, time: node.state.time, account: accountView(node.state, w.did), pool: { outputs: node.outputs, nullifiers: node.nullifiers }, members: node.members,
            // open shielded deals also go to everyone: who a party is, they learn by their own keys and openings
            pescrows: Object.values(node.state.pescrows).filter(e => e.state === 'locked') }));
          if (Number.isSafeInteger(since)) node.replay(ws as unknown as Sock, w.did, since as number);
        },
        close(ws) {
          node.watchers.delete(ws as unknown as Sock);
          for (const [d, s] of node.peers) if (s === (ws as unknown as Sock)) node.peers.delete(d);
        },
      },
    });
  }
}

/** How many recent blocks a node remembers in order to resend events after a broken connection. */
const RECENT_BLOCKS = 1000;

export const signWatch = (keys: KeyPair, chain: string, at = Date.now()) => {
  const w = { chain, did: keys.did, at };
  return { ...w, sig: toB64u(signBytes(keys, watchBytes(w))) } as unknown as Json;
};
