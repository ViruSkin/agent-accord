// Узел сети Accord: хранит блоки, проверяет и предлагает их, принимает операции, рассылает события.
// Узлы связаны WebSocket'ами напрямую. При запуске узел сам подключается ко всем известным узлам;
// кто запустится позже — подключится к нам сам. Повторных попыток по таймеру нет.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalBytes, concat, utf8, fromB64u, toB64u, signBytes, verifyBytes, isDid, signChainClosure, closureCertBytes, type ChainClosure, type Did, type HashId, type Json, type KeyPair } from 'accord-core';
import { genesisState, keyHistoryOf, nextDeadline, validatorsOf, type ChainEvent, type Genesis, type State } from './state.ts';
import { stateProof, type StateKey } from './merkle.ts';
import { blockId, blockHeader, buildBlock, commitOk, verifyBlock, type Block, type Commit, type Executed, type Vote } from './block.ts';
import { Consensus, type ConsensusMemory, type ConsensusMsg } from './consensus.ts';
import { proofBinding, txErrors, txId, signTx, type Tx } from './tx.ts';
import { accountView } from './views.ts';
import { verifyWith, transferPublic, lockPublic, claimPublic, ratePublic, groupSumPublic, movePublic, moveOutPublic, type MoveInputs, type MoveOutInputs, type GroupSumInputs, type PublicInputs, type LockInputs, type ClaimInputs, type RateInputs, claimTaxPublic, type ClaimTaxInputs, personPublic, type PersonInputs } from './zk.ts';
import type { NoteCipher } from './notes.ts';

const SHIELDED = new Set(['shield.mint', 'shield.deposit', 'shield.transfer', 'shield.withdraw', 'shield.redeem', 'shield.escrow.open', 'shield.escrow.deposit', 'shield.escrow.claim', 'shield.escrow.move', 'shield.escrow.spend', 'shield.move.out', 'group.sum']);

/** Какая схема и какие открытые значения у закрытой операции. */
function proofOf(tx: Tx): { circuit: 'transfer' | 'lock' | 'claim' | 'groupsum' | 'move' | 'moveout' | 'spend' | 'claimtax'; list: string[]; proof: string } | null {
  const b = tx.body as { proof?: unknown; inputs?: unknown };
  if (typeof b?.proof !== 'string' || !b.inputs || typeof b.inputs !== 'object') return null;
  try {
    const bind = proofBinding(tx);
    if (tx.type === 'shield.move.out') return { circuit: 'moveout', list: moveOutPublic(b.inputs as MoveOutInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.move') return { circuit: 'move', list: movePublic(b.inputs as MoveInputs, bind), proof: b.proof };
    // трата по доверенности (ADR 0097): те же открытые входы, что у переноса, доказывает получатель строки
    if (tx.type === 'shield.escrow.spend') return { circuit: 'spend', list: movePublic(b.inputs as MoveInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.open' || tx.type === 'shield.escrow.deposit') return { circuit: 'lock', list: lockPublic(b.inputs as LockInputs, bind), proof: b.proof };
    // облагаемая выплата (ADR 0099): в открытых входах — хеш таблицы ставок и запись налога
    if (tx.type === 'shield.escrow.claim' && 'tax_cm' in (b.inputs as object)) return { circuit: 'claimtax', list: claimTaxPublic(b.inputs as ClaimTaxInputs, bind), proof: b.proof };
    if (tx.type === 'shield.escrow.claim') return { circuit: 'claim', list: claimPublic(b.inputs as ClaimInputs, bind), proof: b.proof };
    if (tx.type === 'group.sum') return { circuit: 'groupsum', list: groupSumPublic(b.inputs as GroupSumInputs), proof: b.proof };
    return { circuit: 'transfer', list: transferPublic(b.inputs as PublicInputs, bind), proof: b.proof };
  } catch { return null; }
}

/** Нужна ли операции проверка доказательства: закрытая операция или анонимная (с доказательством лимита). */
export const needsProof = (tx: Tx): boolean => SHIELDED.has(tx.type) || tx.type === 'vote.cast' || !!(tx.body as { rl?: unknown } | null)?.rl;

/**
 * Проверить доказательства операции (spec 12 §Закрытые кошельки, §Анонимный отправитель). Проверка асинхронная, поэтому
 * узел делает её до исполнения блока; исполнение получает только итог (proofOk).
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

/** Записать и дождаться диска: без этого сбой питания стёр бы то, что узел уже подписал или решил. */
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
  /** Для тестов: свои часы. */
  clock?: () => number;
}

export class ChainNode {
  state: State;
  private mempool = new Map<HashId, Tx>();
  private consensus: Consensus;
  private peers = new Map<Did, Sock>();
  private watchers = new Map<Sock, Did>();
  /** События последних блоков: дослать подписчику, у которого оборвалась связь (по высоте, до которой он всё получил). */
  private recent: { height: number; time: number; events: Executed['events'] }[] = [];
  private blockListeners = new Set<(b: Block, ev: ChainEvent[], results: Executed['results']) => void>();
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private server: ReturnType<typeof Bun.serve>;
  private blocksPath: string;
  /** Решённые блоки по порядку (для маяка: первый блок с временем не раньше T). */
  private decidedLog: { block: Block; commit: Commit }[] = [];
  private beaconWaiters = new Set<() => void>();
  /** Последний решённый блок и решение по нему: для доказательств листьев состояния (/proof). */
  private lastDecided: { block: Block; commit: Commit } | null = null;
  private now: () => number;
  private syncing = false;
  /** Операции, чьи доказательства проверены. Проверка асинхронная — до исполнения блока. */
  private verified = new Set<HashId>();
  private proofOk = (id: HashId) => this.verified.has(id);
  /** Закрытые записи и метки траты — для снимка кошелькам. */
  private outputs: { index: number; cm: string; note: NoteCipher | null }[] = [];
  private nullifiers: string[] = [];
  private members: { index: number; leaf: string }[] = [];
  /** Подписи валидаторов под справками о закрытии сделок (spec 07). */
  private closureSigs = new Map<string, Map<Did, string>>();
  /** Сообщения узлов обрабатываются по порядку, с проверкой доказательств перед исполнением. */
  private inbox: Promise<void> = Promise.resolve();

  constructor(private o: NodeOptions) {
    this.now = o.clock ?? (() => Date.now());
    mkdirSync(o.dir, { recursive: true });
    this.blocksPath = join(o.dir, 'blocks.jsonl');
    const gPath = join(o.dir, 'genesis.json');
    if (!existsSync(gPath)) writeFileSync(gPath, JSON.stringify(o.genesis, null, 2) + '\n');
    this.state = genesisState(o.genesis);
    // восстановить состояние по своим блокам
    if (existsSync(this.blocksPath)) for (const line of readFileSync(this.blocksPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const { block, commit, bad } = JSON.parse(line) as { block: Block; commit: Commit; bad?: HashId[] };
      this.lastDecided = { block, commit };
      this.decidedLog.push({ block, commit });
      // доказательства проверены при решении; не прошедшие записаны рядом с блоком — тот же итог исполнения
      const failed = new Set(bad ?? []);
      const v = verifyBlock(this.state, block, block.time, id => !failed.has(id));
      if (!v.ok) throw new Error(`блок ${block.height}: ${v.error}`);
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
      // целиком во временный файл и заменой: оборванная запись не портит прежнюю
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

  stop() {
    this.consensus.stop();
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    for (const s of this.peers.values()) try { s.close(); } catch { /* */ }
    this.server.stop(true);
  }

  // ---------- операции ----------
  private notePool(events: ChainEvent[]) {
    for (const e of events) {
      if (e.kind === 'pool') { this.outputs.push(...e.outputs); this.nullifiers.push(...e.nullifiers); }
      if (e.kind === 'member') this.members.push({ index: e.index, leaf: e.leaf });
    }
  }

  /** Проверить доказательства закрытых операций (один раз на операцию). */
  private async checkProofs(txs: Tx[]): Promise<void> {
    await Promise.all(txs.map(async tx => {
      const id = txId(tx);
      if (this.verified.has(id) || !needsProof(tx)) return;
      if (await txProofOk(tx)) this.verified.add(id);
    }));
  }

  /** Двойной голос замечен — сразу операция с доказательством (один раз на шаг валидатора). */
  private reported = new Set<string>();
  private reportEquivocation(a: Vote, b: Vote) {
    const key = `${a.validator}:${a.height}:${a.round}:${a.kind}`;
    if (this.reported.has(key) || this.state.equivocations?.[key]) return;
    this.reported.add(key);
    void this.submit(signTx(this.o.keys, { chain: this.state.chain, type: 'validator.equivocation', body: { votes: [a, b] } as unknown as Json, at: this.now() }));
  }

  /** Принять операцию в очередь и разослать узлам. */
  async submit(tx: Tx, gossip = true): Promise<{ ok: true; id: HashId } | { ok: false; error: string }> {
    const errs = txErrors(tx, this.state.chain, keyHistoryOf(this.state, tx.from));
    if (errs.length) return { ok: false, error: errs.join('; ') };
    const id = txId(tx);
    if (this.state.seen[id] !== undefined) return { ok: false, error: 'операция уже принята' };
    if (needsProof(tx)) { await this.checkProofs([tx]); if (!this.verified.has(id)) return { ok: false, error: 'доказательство не проходит' }; }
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

  /** Разовый триггер на ближайший срок эскроу. */
  private armDeadline() {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    const d = nextDeadline(this.state);
    if (d === null) return;
    this.deadlineTimer = setTimeout(() => { this.deadlineTimer = null; if (this.hasWork()) this.consensus.wake(); else this.armDeadline(); }, Math.min(Math.max(0, d - this.now()), MAX_DELAY));
  }

  // ---------- решение ----------
  private commit(b: Block, c: Commit, announce: boolean) {
    const v = verifyBlock(this.state, b, Math.max(this.now(), b.time), this.proofOk);
    if (!v.ok) throw new Error(`решённый блок не исполняется: ${v.error}`);
    // итог проверки доказательств — вместе с блоком: при перезапуске блок исполняется с тем же итогом (spec 12 §Операция)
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
    for (const fn of this.blockListeners) { try { fn(b, v.exec.events, v.exec.results); } catch { /* подписчик не ломает узел */ } }
    this.armDeadline();
    if (this.hasWork()) queueMicrotask(() => this.consensus.wake());
  }

  /** Блок с решением от другого узла (догоняем или пропустили решение). */
  private accept(b: Block, c: Commit): boolean {
    if (b.height !== this.state.height + 1 || c.block !== blockId(b) || c.height !== b.height) return false;
    if (!commitOk(c, validatorsOf(this.state), this.state.chain, did => keyHistoryOf(this.state, did))) return false;
    try { this.commit(b, c, false); return true; } catch { return false; }
  }

  // ---------- связь узлов ----------
  private broadcast(m: P2P) { const s = JSON.stringify(m); for (const p of this.peers.values()) try { p.send(s); } catch { /* */ } }
  private hello(): P2P { return { t: 'hello', did: this.did, height: this.state.height }; }

  private dial(p: Peer) {
    const u = new URL('/p2p', p.url); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try { ws = new WebSocket(u.toString()); } catch { return; }
    ws.onopen = () => ws.send(JSON.stringify(this.hello()));
    ws.onmessage = ev => this.onPeer(ws as unknown as Sock, String(ev.data));
    ws.onclose = () => { for (const [d, s] of this.peers) if (s === (ws as unknown as Sock)) this.peers.delete(d); };
    ws.onerror = () => { /* узел ещё не запущен — он подключится к нам сам */ };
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
        // ответить своим приветствием по входящему соединению, чтобы и нас знали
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

  // ---------- справки о закрытии ----------
  /** Закрылась сделка: валидатор подписывает справку и рассылает подпись другим валидаторам. */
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
  /** Последний решённый блок с решением (состояние узла — после него). */
  decided() { return this.lastDecided; }
  /** Справка о закрытии: закрытие из состояния сети и собранные подписи валидаторов. */
  closureCert(escrow: string): { closure: ChainClosure; sigs: { validator: Did; sig: string }[] } | null {
    const c = this.state.pescrows[escrow]?.closure as unknown as ChainClosure | undefined;
    if (!c) return null;
    this.ownClosureSig(escrow);
    return { closure: c, sigs: [...(this.closureSigs.get(escrow) ?? new Map<Did, string>()).entries()].map(([validator, sig]) => ({ validator, sig })) };
  }

  // ---------- подписчики ----------
  private deliver(b: Block, exec: Executed) {
    this.recent.push({ height: b.height, time: b.time, events: exec.events });
    if (this.recent.length > RECENT_BLOCKS) this.recent.shift();
    for (const [sock, did] of this.watchers) {
      const mine = exec.events.filter(e => e.to.includes(did) || (e as { all?: true }).all);
      if (!mine.length) continue;
      // счёт заново — если двигались деньги или депозиты-гарантии, где мы сторона или получатель
      const account = mine.some(e => e.kind === 'account' || e.kind === 'stake' || e.kind === 'redemption' || e.kind === 'succession');
      try { sock.send(JSON.stringify({ t: 'events', height: b.height, time: b.time, events: mine.map(({ to: _to, ...e }) => { const { all: _a, ...rest } = e as typeof e & { all?: true }; return rest; }), ...(account ? { account: accountView(this.state, did) } : {}) })); } catch { /* */ }
    }
  }

  /** Дослать события блоков после since: только свои и общие, как при обычной доставке. */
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
      // проверка доказательств может ждать очереди движка: не обрывать запрос по простою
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
            console.error('узел: сбой при приёме операции', (e as Error).stack);
            return Response.json({ ok: false, error: `сбой узла: ${(e as Error).message}` }, { status: 500 });
          }
        }
        // итоги закрытых сделок пачкой: для стороны, которая была выключена, когда сделка закрылась (не опрос — раз при запуске)
        if (url.pathname === '/closed') return Response.json(Object.fromEntries((url.searchParams.get('ids') ?? '').split(',').filter(Boolean).slice(0, 100)
          .map(id => { const e = node.state.pescrows[id]; return [id, e?.state === 'closed' ? e.closure : null]; })));
        if (url.pathname === '/closure') {
          const cert = node.closureCert(url.searchParams.get('id') ?? '');
          return cert ? Response.json(cert) : Response.json({ error: 'сделка не закрыта' }, { status: 404 });
        }
        // погашения документов: по меткам, которые может вычислить только видевший документ (ADR 0014)
        if (url.pathname === '/uses') {
          const tags = (url.searchParams.get('tags') ?? '').split(',').filter(Boolean).slice(0, 100);
          return Response.json(Object.fromEntries(tags.map(t => [t, node.state.uses?.[t] ?? null])));
        }
        // кто держит передаваемый документ сейчас (одноразовый ключ) и сколько передач было
        // органы аудита и копии операций (spec 11): копии зашифрованы долями органов, читать их может любой — открыть нет
        // метки копий за период — для поиска по человеку: кто искомый, видно только тому, у кого ключи k органов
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
        // доказательство листа состояния (spec 12 §Корень состояния): ключ — JSON-массив, например ["balance","did:accord:…","RUB"]
        if (url.pathname === '/proof') {
          let key: StateKey;
          try { key = JSON.parse(url.searchParams.get('key') ?? ''); if (!Array.isArray(key) || !key.every(x => typeof x === 'string' || Number.isSafeInteger(x))) throw 0; } catch { return Response.json({ error: 'key: JSON-массив строк и чисел' }, { status: 400 }); }
          const d = node.decided();
          if (!d) return Response.json({ error: 'блоков ещё нет' }, { status: 404 });
          return Response.json({ block: blockHeader(d.block), commit: d.commit, proof: stateProof(node.state, key) });
        }
        if (url.pathname === '/ballot') { const bl = node.state.ballots?.[url.searchParams.get('id') ?? '']; return Response.json(bl ? { organizer: bl.organizer, title: bl.title, options: bl.options, opened_at: bl.opened_at, close_at: bl.close_at, tally: bl.tally, closed: bl.closed, voted: Object.keys(bl.nfs).length } : null); }
        if (url.pathname === '/tax') return Response.json(node.state.tax?.rates ?? []);
        if (url.pathname === '/revocations') return Response.json(Object.fromEntries((url.searchParams.get('tags') ?? '').split(',').filter(Boolean).slice(0, 100).map(t => [t, node.state.doc_revoked?.[t] ?? null])));
        // билеты скрытого отзыва об участнике (spec 07 §Скрытый отзыв): листы его дерева и корень
        if (url.pathname === '/tickets') {
          const s = node.state, subject = url.searchParams.get('subject') ?? '';
          const t = s.ticket_trees?.[subject], m = s.ticket_leaves?.[subject] ?? {};
          return Response.json({ size: t?.size ?? 0, root: t?.root ?? null, leaves: Array.from({ length: t?.size ?? 0 }, (_, i) => m[String(i)] ?? null) });
        }
        // скрытый перенос: по хешам своих строк — листы, сроки, назначения (для того, кто пропустил событие)
        if (url.pathname === '/hidden') return Response.json(Object.fromEntries((url.searchParams.get('cm') ?? '').split(',').filter(Boolean).slice(0, 100).map(c => [c, node.state.hidden_lines?.[c] ?? null])));
        if (url.pathname === '/holding') return Response.json(node.state.holdings?.[`${url.searchParams.get('issuer') ?? ''}#${url.searchParams.get('tag') ?? ''}`] ?? null);
        // маяк (spec 12 §Маяк): первый решённый блок со временем не раньше at и блок перед ним — случайность, которую
        // никто не знал до срока; wait=1 — дождаться такого блока (по событию решения, не опросом)
        if (url.pathname === '/beacon') {
          const at = Number(url.searchParams.get('at'));
          if (!Number.isSafeInteger(at)) return Response.json({ error: 'at: мс' }, { status: 400 });
          const find = () => { const i = node.decidedLog.findIndex(x => x.block.time >= at); return i < 0 ? null : { prev: i > 0 ? node.decidedLog[i - 1]!.block : null, ...node.decidedLog[i]! }; };
          let r = find();
          if (!r && url.searchParams.get('wait') === '1') r = await new Promise(res => { const fn = () => { const x = find(); if (x) { node.beaconWaiters.delete(fn); res(x); } }; node.beaconWaiters.add(fn); req.signal.addEventListener('abort', () => node.beaconWaiters.delete(fn)); });
          return r ? Response.json(r) : Response.json({ error: 'такого блока ещё нет' }, { status: 404 });
        }
        if (url.pathname === '/status') return Response.json({ chain: node.state.chain, ledger: node.state.ledger, height: node.state.height, time: node.state.time, last: node.state.last, validators: validatorsOf(node.state), node: node.did });
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open(ws) { if (ws.data.kind === 'p2p') ws.send(JSON.stringify(node.hello())); },
        message(ws, msg) {
          if (ws.data.kind === 'p2p') { node.onPeer(ws as unknown as Sock, String(msg)); return; }
          // подписка участника на свой счёт: подписанное приветствие
          let w: { chain: string; did: Did; at: number; sig: string };
          try { w = JSON.parse(String(msg)); } catch { ws.close(); return; }
          let ok = false;
          try { ok = w.chain === node.state.chain && isDid(w.did) && Math.abs(node.now() - w.at) < 120_000 && verifyBytes(w.did, fromB64u(w.sig), watchBytes(w)); } catch { ok = false; }
          if (!ok) { ws.close(); return; }
          node.watchers.set(ws as unknown as Sock, w.did);
          const since = (w as { since?: unknown }).since;
          ws.send(JSON.stringify({ t: 'snapshot', height: node.state.height, time: node.state.time, account: accountView(node.state, w.did), pool: { outputs: node.outputs, nullifiers: node.nullifiers }, members: node.members,
            // открытые закрытые сделки — тоже всем: кто сторона, узнаёт по своим ключам и открытиям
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

/** Сколько последних блоков узел помнит для досылки событий после обрыва связи. */
const RECENT_BLOCKS = 1000;

export const signWatch = (keys: KeyPair, chain: string, at = Date.now()) => {
  const w = { chain, did: keys.did, at };
  return { ...w, sig: toB64u(signBytes(keys, watchBytes(w))) } as unknown as Json;
};
