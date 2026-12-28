// Node consensus (the Tendermint algorithm: "The latest gossip on BFT consensus", 2018).
// A block is final at the moment it is decided, there is no rollback. A height starts only when there is work:
// new operations or a deadline that has come. The only timers are one-shot round timeouts.
import type { Did, HashId, KeyPair } from 'accord-core';
import { blockId, oneHonest, proposalOk, quorum, signProposal, signVote, voteOk, type KeyHistory, type Block, type Commit, type Proposal, type Vote } from './block.ts';

export type ConsensusMsg = { t: 'proposal'; p: Proposal } | { t: 'vote'; v: Vote };

export interface ConsensusDeps {
  keys: KeyPair;
  chain: string;
  /** The list of nodes for the current height (by the state after the previous block). */
  validators(): Did[];
  /** Build one's own block for a height. */
  build(): Block;
  /** Check a block (execute it and compare the state). */
  /** fresh — a block proposed just now for the first time: its time must not lag behind the clock (spec 12 §Block time). */
  valid(b: Block, fresh: boolean): boolean;
  broadcast(m: ConsensusMsg): void;
  decide(b: Block, c: Commit): void;
  /** The decision could not be written or executed: the node cannot go on by itself. */
  failed?(e: Error): void;
  /** A message about a height ahead of us has arrived — time to catch up. */
  behind(height: number): void;
  /** A validator has signed two different votes at one step — a proof (spec 12 §Equivocation). */
  equivocation?(a: Vote, b: Vote): void;
  /** Validators' key rotations by the network state: a vote by the previous set is not accepted after a rotation. */
  keyHistory?: KeyHistory;
  timeouts?: { propose: number; vote: number; step: number };
  /** Write one's votes and the locked block to disk. Called before sending and MUST return after the write (ADR 0105). */
  persist?(m: ConsensusMemory): void;
  /** What was recorded before the restart. */
  memory?: ConsensusMemory | null;
}

/** What the validator has already signed at a height: after a restart it repeats this instead of voting anew. */
export interface ConsensusMemory {
  height: number; round: number;
  votes: Vote[]; proposals: Proposal[];
  lockedValue: Block | null; lockedRound: number;
  validValue: Block | null; validRound: number;
}

/** Messages of rounds further ahead than this are not collected in full. */
const ROUNDS_AHEAD = 64;

type Step = 'idle' | 'propose' | 'prevote' | 'precommit';

export class Consensus {
  height: number;
  round = 0;
  step: Step = 'idle';
  private lockedValue: Block | null = null; private lockedRound = -1;
  private validValue: Block | null = null; private validRound = -1;
  private proposals = new Map<number, Proposal>();
  private prevotes = new Map<number, Map<Did, Vote>>();
  private precommits = new Map<number, Map<Did, Vote>>();
  private once = new Set<string>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private validity = new Map<HashId, boolean>();
  private decided = false;
  private stopped = false;

  /** One's own votes and proposals at this height; memory of a height ahead (no voting before it). */
  private votes: Vote[] = []; private ownProposals: Proposal[] = [];
  private memory: ConsensusMemory | null;
  /** The round from which to continue the height after a restart. */
  private resume = 0;

  constructor(private d: ConsensusDeps, height: number) { this.height = height; this.memory = d.memory ?? null; this.recall(); }

  /** Restore what was recorded before the restart, if it is about the current height. */
  private recall() {
    const m = this.memory;
    if (!m || m.height > this.height) return;
    this.memory = null;
    if (m.height < this.height) return;
    Object.assign(this, { votes: [...m.votes], ownProposals: [...m.proposals], resume: m.round,
      lockedValue: m.lockedValue, lockedRound: m.lockedRound, validValue: m.validValue, validRound: m.validRound });
  }
  private remember() {
    this.d.persist?.({ height: this.height, round: this.round, votes: this.votes, proposals: this.ownProposals,
      lockedValue: this.lockedValue, lockedRound: this.lockedRound, validValue: this.validValue, validRound: this.validRound });
  }

  private get t() { return this.d.timeouts ?? { propose: 1500, vote: 800, step: 400 }; }
  private get vals() { return this.d.validators(); }
  private get me() { return this.d.keys.did; }
  private isValidator() { return this.vals.includes(this.me); }
  proposer(h: number, r: number): Did | undefined { const v = this.vals; return v.length ? v[(h + r) % v.length] : undefined; }

  /** A new height after a decision. Waits for work. */
  reset(height: number) {
    this.clearTimers();
    Object.assign(this, { height, round: 0, step: 'idle' as Step, lockedValue: null, lockedRound: -1, validValue: null, validRound: -1, decided: false, votes: [], ownProposals: [], resume: 0 });
    this.proposals.clear(); this.prevotes.clear(); this.precommits.clear(); this.once.clear(); this.validity.clear(); this.far.clear();
    this.recall();
  }
  stop() { this.stopped = true; this.clearTimers(); }
  private clearTimers() { for (const t of this.timers) clearTimeout(t); this.timers.clear(); }
  private after(ms: number, fn: () => void) {
    const t = setTimeout(() => { this.timers.delete(t); if (!this.stopped) { fn(); this.check(); } }, ms);
    this.timers.add(t);
  }

  /** There is work (operations or a deadline): start the height if it has not started yet. */
  wake() { if (this.step === 'idle' && !this.decided && !this.stopped) { this.startRound(this.resume); this.check(); } }

  private valid(b: Block, fresh = false): boolean {
    const id = blockId(b);
    let v = this.validity.get(id);
    // only "valid" is remembered: a refusal may depend on the clock or on proofs not checked yet
    if (v === undefined) { try { v = this.d.valid(b, fresh); } catch { v = false; } if (v) this.validity.set(id, v); }
    return v;
  }

  private startRound(r: number) {
    this.round = r; this.step = 'propose';
    // it is recorded that we voted at a height ahead (the blocks on disk are behind): catch up first, stay silent until then
    if (this.proposer(this.height, r) === this.me && !this.memory) {
      let p = this.ownProposals.find(x => x.round === r);
      if (!p) {
        p = signProposal(this.d.keys, { chain: this.d.chain, height: this.height, round: r, valid_round: this.validRound, block: this.validValue ?? this.d.build() });
        this.ownProposals.push(p); this.remember();
      }
      this.onProposal(p);
      this.d.broadcast({ t: 'proposal', p });
    } else {
      const h = this.height;
      this.after(this.t.propose + r * this.t.step, () => {
        if (this.height === h && this.round === r && this.step === 'propose') this.vote('prevote', null);
      });
    }
  }

  private vote(kind: 'prevote' | 'precommit', block: HashId | null) {
    if (kind === 'prevote') this.step = 'prevote'; else this.step = 'precommit';
    if (!this.isValidator() || this.memory) return;
    // we have already voted at this step (before the restart) — the same vote: a second, different one would be an equivocation
    let v = this.votes.find(x => x.kind === kind && x.round === this.round);
    if (!v) {
      v = signVote(this.d.keys, { chain: this.d.chain, kind, height: this.height, round: this.round, block });
      this.votes.push(v); this.remember();
    }
    this.onVote(v);
    this.d.broadcast({ t: 'vote', v });
  }

  /** What we have said at this height: for a node whose link was down when it was sent. */
  said(): ConsensusMsg[] { return this.decided || this.memory ? [] : [...this.ownProposals.map(p => ({ t: 'proposal' as const, p })), ...this.votes.map(v => ({ t: 'vote' as const, v }))]; }

  /** A message from another node. */
  receive(m: ConsensusMsg) {
    if (this.stopped) return;
    const h = m.t === 'proposal' ? m.p?.height : m.v?.height;
    if (typeof h !== 'number') return;
    // only what a validator has really signed counts: a stranger can neither start a height nor send us to catch up
    if (h > this.height) { if (m.t === 'proposal' ? this.genuine(m.p) : this.genuineVote(m.v)) this.d.behind(h); return; }
    if (h < this.height || this.decided) return;
    if (!(m.t === 'proposal' ? this.onProposal(m.p) : this.onVote(m.v))) return;
    if (this.step === 'idle') this.startRound(this.resume);     // someone has already started the height, so there is work
    this.check();
  }

  /** The proposal is signed by a validator of ours. */
  private genuine(p: Proposal): boolean { return p?.chain === this.d.chain && this.vals.includes(p.proposer) && proposalOk(p, this.d.keyHistory) && p.block?.height === p.height
    // a block proposed for the first time is the proposer's own: it opens its own secret, not another's
    && (p.valid_round >= 0 || p.block.proposer === p.proposer); }
  private genuineVote(v: Vote): boolean { return v?.chain === this.d.chain && this.vals.includes(v.validator) && voteOk(v, this.d.keyHistory); }
  /** Whether a proposal is worth checking its proofs (they are costly): by the proposer of its round, at our height, the first in its round. */
  worth(p: Proposal): boolean {
    return !this.stopped && !this.decided && p?.height === this.height && this.genuine(p) && this.proposer(p.height, p.round) === p.proposer && p.round <= this.round + ROUNDS_AHEAD && !this.proposals.has(p.round);
  }
  private onProposal(p: Proposal): boolean {
    if (!this.genuine(p) || p.height !== this.height || this.proposer(p.height, p.round) !== p.proposer || p.round > this.round + ROUNDS_AHEAD) return false;
    if (!this.proposals.has(p.round)) this.proposals.set(p.round, p);
    return true;
  }
  /** The farthest round each validator has voted in beyond the horizon: one is enough to move there (L55), all of them would fill the memory. */
  private far = new Map<Did, number>();
  private onVote(v: Vote): boolean {
    if (!this.genuineVote(v) || v.height !== this.height) return false;
    if (v.round > this.round + ROUNDS_AHEAD) {
      const was = this.far.get(v.validator);
      if (was !== undefined && was >= v.round) { if (was > v.round) return true; }
      else if (was !== undefined) for (const map of [this.prevotes, this.precommits]) { map.get(was)?.delete(v.validator); if (!map.get(was)?.size) map.delete(was); }
      this.far.set(v.validator, v.round);
    }
    const map = v.kind === 'prevote' ? this.prevotes : this.precommits;
    let m = map.get(v.round); if (!m) map.set(v.round, m = new Map());
    const prev = m.get(v.validator);
    if (!prev) m.set(v.validator, v);
    else if (prev.block !== v.block) this.d.equivocation?.(prev, v);   // the first one is counted, the second is a proof
    return true;
  }

  private count(map: Map<number, Map<Did, Vote>>, r: number, block?: HashId | null): number {
    const m = map.get(r); if (!m) return 0;
    if (block === undefined) return m.size;
    let n = 0; for (const v of m.values()) if (v.block === block) n++;
    return n;
  }
  private first(key: string) { if (this.once.has(key)) return false; this.once.add(key); return true; }

  /** The rules of the algorithm — apply them as long as they trigger. */
  private check() {
    if (this.stopped) return;
    for (let guard = 0; guard < 64; guard++) if (!this.step1()) return;
  }

  private step1(): boolean {
    if (this.decided || this.step === 'idle') return false;
    const n = this.vals.length, q = quorum(n), f1 = oneHonest(n), r = this.round, h = this.height;

    // L49: decision — a proposal and more than 2/3 precommits for it in some round
    for (const [rr, p] of this.proposals) {
      const id = blockId(p.block);
      if (this.count(this.precommits, rr, id) >= q && this.valid(p.block)) {
        this.decided = true; this.clearTimers();
        const precommits = [...this.precommits.get(rr)!.values()].filter(v => v.block === id);
        try { this.d.decide(p.block, { height: h, round: rr, block: id, precommits }); } catch (e) { this.stop(); this.d.failed?.(e as Error); }
        return false;
      }
    }
    // L55: f+1 messages from a round ahead — move to it
    for (const rr of new Set([...this.prevotes.keys(), ...this.precommits.keys(), ...this.proposals.keys()])) {
      if (rr <= r) continue;
      const senders = new Set<Did>([...(this.prevotes.get(rr)?.keys() ?? []), ...(this.precommits.get(rr)?.keys() ?? [])]);
      const pp = this.proposals.get(rr); if (pp) senders.add(pp.proposer);
      if (senders.size >= f1) { this.clearTimers(); this.startRound(rr); return true; }
    }
    const p = this.proposals.get(r);
    if (this.step === 'propose' && p) {
      const id = blockId(p.block);
      // L22: a new proposal
      if (p.valid_round === -1) {
        this.vote('prevote', this.valid(p.block, true) && (this.lockedRound === -1 || (this.lockedValue && blockId(this.lockedValue) === id)) ? id : null);
        return true;
      }
      // L28: a repeated proposal with a proof from an earlier round
      const vr = p.valid_round;
      if (vr >= 0 && vr < r && this.count(this.prevotes, vr, id) >= q) {
        this.vote('prevote', this.valid(p.block) && (this.lockedRound <= vr || (this.lockedValue && blockId(this.lockedValue) === id)) ? id : null);
        return true;
      }
    }
    // L34: more than 2/3 prevotes for anything — the prevote timeout
    if (this.step === 'prevote' && this.count(this.prevotes, r) >= q && this.first(`pv${r}`)) {
      this.after(this.t.vote + r * this.t.step, () => { if (this.height === h && this.round === r && this.step === 'prevote') this.vote('precommit', null); });
    }
    // L36: more than 2/3 prevotes for the proposal — lock it and vote precommit
    if (p && (this.step === 'prevote' || this.step === 'precommit')) {
      const id = blockId(p.block);
      if (this.count(this.prevotes, r, id) >= q && this.valid(p.block) && this.first(`lock${r}`)) {
        this.validValue = p.block; this.validRound = r;
        if (this.step === 'prevote') { this.lockedValue = p.block; this.lockedRound = r; this.vote('precommit', id); }
        return true;
      }
    }
    // L44: more than 2/3 prevotes for "nothing"
    if (this.step === 'prevote' && this.count(this.prevotes, r, null) >= q) { this.vote('precommit', null); return true; }
    // L47: more than 2/3 precommits for anything — a timeout, then the next round
    if (this.count(this.precommits, r) >= q && this.first(`pc${r}`)) {
      this.after(this.t.vote + r * this.t.step, () => { if (this.height === h && this.round === r && !this.decided) this.startRound(r + 1); });
    }
    return false;
  }
}
