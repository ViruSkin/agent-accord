// Согласие узлов (по алгоритму Tendermint: «The latest gossip on BFT consensus», 2018).
// Блок окончателен в момент решения, отката нет. Высота начинается только когда есть работа:
// новые операции или наступивший срок. Таймеры — только разовые таймауты раунда.
import type { Did, HashId, KeyPair } from 'accord-core';
import { blockId, oneHonest, proposalOk, quorum, signProposal, signVote, voteOk, type KeyHistory, type Block, type Commit, type Proposal, type Vote } from './block.ts';

export type ConsensusMsg = { t: 'proposal'; p: Proposal } | { t: 'vote'; v: Vote };

export interface ConsensusDeps {
  keys: KeyPair;
  chain: string;
  /** Список узлов для текущей высоты (по состоянию после предыдущего блока). */
  validators(): Did[];
  /** Собрать свой блок для высоты. */
  build(): Block;
  /** Проверить блок (исполнить и сверить состояние). */
  valid(b: Block): boolean;
  broadcast(m: ConsensusMsg): void;
  decide(b: Block, c: Commit): void;
  /** Пришло сообщение о высоте впереди нас — пора догонять. */
  behind(height: number): void;
  /** Валидатор подписал два разных голоса на одном шаге — доказательство (spec 12 §Двойной голос). */
  equivocation?(a: Vote, b: Vote): void;
  /** Смены ключей валидаторов по состоянию сети: голос прежним набором после смены не принимается. */
  keyHistory?: KeyHistory;
  timeouts?: { propose: number; vote: number; step: number };
  /** Записать свои голоса и фиксацию на диск. Вызывается до отправки и ДОЛЖНА вернуться после записи (ADR 0105). */
  persist?(m: ConsensusMemory): void;
  /** Записанное до перезапуска. */
  memory?: ConsensusMemory | null;
}

/** Что валидатор уже подписал на высоте: после перезапуска он повторяет это, а не голосует заново. */
export interface ConsensusMemory {
  height: number; round: number;
  votes: Vote[]; proposals: Proposal[];
  lockedValue: Block | null; lockedRound: number;
  validValue: Block | null; validRound: number;
}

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

  /** Свои голоса и предложения этой высоты; память о высоте впереди (до неё голосовать нельзя). */
  private votes: Vote[] = []; private ownProposals: Proposal[] = [];
  private memory: ConsensusMemory | null;
  /** Раунд, с которого продолжать высоту после перезапуска. */
  private resume = 0;

  constructor(private d: ConsensusDeps, height: number) { this.height = height; this.memory = d.memory ?? null; this.recall(); }

  /** Вернуть записанное до перезапуска, если оно о нынешней высоте. */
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

  /** Новая высота после решения. Ждёт работы. */
  reset(height: number) {
    this.clearTimers();
    Object.assign(this, { height, round: 0, step: 'idle' as Step, lockedValue: null, lockedRound: -1, validValue: null, validRound: -1, decided: false, votes: [], ownProposals: [], resume: 0 });
    this.proposals.clear(); this.prevotes.clear(); this.precommits.clear(); this.once.clear(); this.validity.clear();
    this.recall();
  }
  stop() { this.stopped = true; this.clearTimers(); }
  private clearTimers() { for (const t of this.timers) clearTimeout(t); this.timers.clear(); }
  private after(ms: number, fn: () => void) {
    const t = setTimeout(() => { this.timers.delete(t); if (!this.stopped) { fn(); this.check(); } }, ms);
    this.timers.add(t);
  }

  /** Есть работа (операции или срок): начать высоту, если ещё не начата. */
  wake() { if (this.step === 'idle' && !this.decided && !this.stopped) { this.startRound(this.resume); this.check(); } }

  private valid(b: Block): boolean {
    const id = blockId(b);
    let v = this.validity.get(id);
    if (v === undefined) { try { v = this.d.valid(b); } catch { v = false; } this.validity.set(id, v); }
    return v;
  }

  private startRound(r: number) {
    this.round = r; this.step = 'propose';
    // записано, что мы голосовали на высоте впереди (блоки на диске отстали): сначала догнать, до неё — молчать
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
    // на этом шаге уже голосовали (до перезапуска) — тот же голос: второй, другой, был бы двойным
    let v = this.votes.find(x => x.kind === kind && x.round === this.round);
    if (!v) {
      v = signVote(this.d.keys, { chain: this.d.chain, kind, height: this.height, round: this.round, block });
      this.votes.push(v); this.remember();
    }
    this.onVote(v);
    this.d.broadcast({ t: 'vote', v });
  }

  /** Сообщение от другого узла. */
  receive(m: ConsensusMsg) {
    if (this.stopped) return;
    const h = m.t === 'proposal' ? m.p?.height : m.v?.height;
    if (typeof h !== 'number') return;
    if (h > this.height) { this.d.behind(h); return; }
    if (h < this.height || this.decided) return;
    if (m.t === 'proposal') this.onProposal(m.p); else this.onVote(m.v);
    if (this.step === 'idle') this.startRound(this.resume);     // кто-то уже начал высоту — значит, работа есть
    this.check();
  }

  private onProposal(p: Proposal) {
    if (p.chain !== this.d.chain || !proposalOk(p, this.d.keyHistory) || p.block?.height !== this.height) return;
    if (this.proposer(p.height, p.round) !== p.proposer) return;
    if (!this.proposals.has(p.round)) this.proposals.set(p.round, p);
  }
  private onVote(v: Vote) {
    if (v.chain !== this.d.chain || !this.vals.includes(v.validator) || !voteOk(v, this.d.keyHistory)) return;
    const map = v.kind === 'prevote' ? this.prevotes : this.precommits;
    let m = map.get(v.round); if (!m) map.set(v.round, m = new Map());
    const prev = m.get(v.validator);
    if (!prev) m.set(v.validator, v);
    else if (prev.block !== v.block) this.d.equivocation?.(prev, v);   // учитываем первый, второй — доказательство
  }

  private count(map: Map<number, Map<Did, Vote>>, r: number, block?: HashId | null): number {
    const m = map.get(r); if (!m) return 0;
    if (block === undefined) return m.size;
    let n = 0; for (const v of m.values()) if (v.block === block) n++;
    return n;
  }
  private first(key: string) { if (this.once.has(key)) return false; this.once.add(key); return true; }

  /** Правила алгоритма — применять, пока срабатывают. */
  private check() {
    if (this.stopped) return;
    for (let guard = 0; guard < 64; guard++) if (!this.step1()) return;
  }

  private step1(): boolean {
    if (this.decided || this.step === 'idle') return false;
    const n = this.vals.length, q = quorum(n), f1 = oneHonest(n), r = this.round, h = this.height;

    // L49: решение — предложение и больше 2/3 precommit за него в каком-либо раунде
    for (const [rr, p] of this.proposals) {
      const id = blockId(p.block);
      if (this.count(this.precommits, rr, id) >= q && this.valid(p.block)) {
        this.decided = true; this.clearTimers();
        const precommits = [...this.precommits.get(rr)!.values()].filter(v => v.block === id);
        this.d.decide(p.block, { height: h, round: rr, block: id, precommits });
        return false;
      }
    }
    // L55: f+1 сообщений из раунда впереди — перейти в него
    for (const rr of new Set([...this.prevotes.keys(), ...this.precommits.keys(), ...this.proposals.keys()])) {
      if (rr <= r) continue;
      const senders = new Set<Did>([...(this.prevotes.get(rr)?.keys() ?? []), ...(this.precommits.get(rr)?.keys() ?? [])]);
      const pp = this.proposals.get(rr); if (pp) senders.add(pp.proposer);
      if (senders.size >= f1) { this.clearTimers(); this.startRound(rr); return true; }
    }
    const p = this.proposals.get(r);
    if (this.step === 'propose' && p) {
      const id = blockId(p.block);
      // L22: новое предложение
      if (p.valid_round === -1) {
        this.vote('prevote', this.valid(p.block) && (this.lockedRound === -1 || (this.lockedValue && blockId(this.lockedValue) === id)) ? id : null);
        return true;
      }
      // L28: повторное предложение с доказательством из прошлого раунда
      const vr = p.valid_round;
      if (vr >= 0 && vr < r && this.count(this.prevotes, vr, id) >= q) {
        this.vote('prevote', this.valid(p.block) && (this.lockedRound <= vr || (this.lockedValue && blockId(this.lockedValue) === id)) ? id : null);
        return true;
      }
    }
    // L34: больше 2/3 prevote за что угодно — таймаут на prevote
    if (this.step === 'prevote' && this.count(this.prevotes, r) >= q && this.first(`pv${r}`)) {
      this.after(this.t.vote + r * this.t.step, () => { if (this.height === h && this.round === r && this.step === 'prevote') this.vote('precommit', null); });
    }
    // L36: больше 2/3 prevote за предложение — зафиксировать и голосовать precommit
    if (p && (this.step === 'prevote' || this.step === 'precommit')) {
      const id = blockId(p.block);
      if (this.count(this.prevotes, r, id) >= q && this.valid(p.block) && this.first(`lock${r}`)) {
        this.validValue = p.block; this.validRound = r;
        if (this.step === 'prevote') { this.lockedValue = p.block; this.lockedRound = r; this.vote('precommit', id); }
        return true;
      }
    }
    // L44: больше 2/3 prevote за «ничего»
    if (this.step === 'prevote' && this.count(this.prevotes, r, null) >= q) { this.vote('precommit', null); return true; }
    // L47: больше 2/3 precommit за что угодно — таймаут, потом следующий раунд
    if (this.count(this.precommits, r) >= q && this.first(`pc${r}`)) {
      this.after(this.t.vote + r * this.t.step, () => { if (this.height === h && this.round === r && !this.decided) this.startRound(r + 1); });
    }
    return false;
  }
}
