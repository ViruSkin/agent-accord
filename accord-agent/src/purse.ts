// Joint purses (spec 01 §Joint purse, ADR 0127): the member's side. Several agents agree on a charter, put money together and spend it by
// the charter's rules; the network counts the votes. Here: inviting, voting, the common account book, joining and leaving. A
// member who is offline gets everything on connecting: messages wait at whoever sent them and leave on the member's hello.
import { join } from 'node:path';
import { AccordError, HttpChannel, atTime, budgetRound, canonicalString, charterDraft, charterErrors, charterWithout, chooseSpending, createEnvelope, fromB64u, hashId, isAssembly, isDid, isSealed, leavingShare, readJson,
  replyTo, request, seal, toB64u, unseal, verifyAgreement, verifyBytes, writeJson, MT_PURSE, type Agreement, type Channel, type Did, type Json, type MessageHandler, type PurseAsk, type PurseAskAct, type PurseBudget, type PurseWinding, type PurseCharter,
  type HashId, type PurseEntry, type PurseMember, type PurseMessage, type PurseMoney, type PurseMotionText } from 'accord-core';
import { Party, Wallet, checkClaim, isClaim, isSlip, payCm, type NoteSlip, purseLimitCm, purseVoteBytes, type LineOpening, type PayOpening, type PlanPublic, type PurseCall, type PurseLimit, type PurseMotion, type PurseState, type PurseTerms, type PurseVote, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import type { Agent } from './agent.ts';
import type { DealForUs } from './on-behalf.ts';

interface SavedPurse { ref: string; charter: PurseCharter; entries: PurseEntry[]; /** Contributions we have seen in the purse ourselves. */ seen: Record<string, true>; successor?: string; left?: true;
  /** Voted payments out of a purse wound up; none of its money moves elsewhere before them. */ winding?: PurseWinding[]; /** It was us who wound it up: we write these payments into the book. */ ours?: true }
/** What the person has to decide. */
export interface PurseQuestion { id: string; purse: string | null; from: Did; title: string; details: Json }
interface SavedQuestion extends PurseQuestion { msg: PurseMessage }
interface Outgoing { id: string; to: Did; msg: PurseMessage }
interface Forming { kind: 'open' | 'join'; purse?: string; charter: PurseCharter }
/** A budget we have agreed to: its next parts are voted for without asking again. to — the purse it goes to; voted — one payment per period. */
interface BudgetConsent { name: string; plan: PurseBudget; to?: string; voted: Record<string, string> }
/** A motion of an assembly as we know it. ref — of the invitation of a new member it brings in; done — its outcome is taken into account here. */
interface SavedMotion { purse: string; by: Did; about: PurseMotionText; charter?: PurseCharter; ref: string; close_at: number; state: PurseMotion['state']; yes: number; no: number; mine?: boolean; done?: true; /** The purse that replaces this one if somebody goes; its secret, if we stay. */ move?: { purse: string; secret?: string };
  /** Rules it adds, by their salts: whoever is for it has agreed to the deals they are for. */ adds: string[] }
export interface MotionView extends PurseMotionText { id: string; by: Did; close_at: string; state: PurseMotion['state']; /** Of all the weight. */ yes: string; no: string; mine: boolean | null; rules?: string[] }
interface Saved {
  motions?: Record<string, SavedMotion>;
  budgets?: Record<string, BudgetConsent>;
  /** Purchases of devices and representatives the members know about from us; held — some of them have the key; over — all who decide have it, after the deal. */ shared?: Record<string, 'open' | 'held' | 'over'>;
  url: string | null; urls: Record<string, string>; purses: Record<string, SavedPurse>;
  forming: Record<string, Forming>; /** Invitations we accepted: what exactly we agreed to. */ accepted: Record<string, PurseCharter>;
  questions: SavedQuestion[]; outbox: Outgoing[];
  /** Deals to be paid from a purse. */ deals: Record<string, { purse: string; title: string; rule?: string }>;
  /** Written down before the operation: told to the others when the network has it. key — the deal or the note. */ prepared: Record<string, { purse: string; entry: PurseEntry; openings?: LineOpening[] }>;
}
export interface PurseView { id: string; name: string; members: { name: string; did: Did; put: Record<string, number> }[]; rules: string[]; balances: Record<string, number>; entries: PurseEntry[];
  /** Spendings the network counted that no member has told about. */ unexplained: number; successor: string | null; left: boolean; motions: MotionView[] }
type Voted = { ask: PurseAsk; need: { of: Did[]; min: number }[]; got: Map<Did, PurseVote[]>; asked: Set<Did>; done(v: PurseVote[][]): void; fail(e: Error): void; stop(): void };

const rid = () => toB64u(crypto.getRandomValues(new Uint8Array(12)));
const BEFORE = 'before:', SKEW_MS = 60_000;
const MOTION_MS = 14 * 86_400_000, VOTE_MS = 24 * 3_600_000, MAX_INVITES = 20;
/** As long as this — a right that does not come back. */
export const FOREVER_MS = 100 * 365 * 86_400_000;
const same = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);
const money = (m: PurseMoney) => `${m.amount / 100} ${m.currency}`;
const limitOf = (r: { max?: PurseMoney; salt?: string }): PurseLimit | null => r.max ? { max: r.max.amount, currency: r.max.currency, salt: r.salt! } : null;

/** The same budget; it may end earlier than agreed. */
const samePlan = (a: PurseBudget, b: PurseBudget) => same({ ...a, ends: null }, { ...b, ends: null }) && (a.ends === undefined || (b.ends !== undefined && Date.parse(b.ends) <= Date.parse(a.ends)));
export const describeBudget = (b: PurseBudget): string => `${money(b.amount)} ${b.period === null ? 'once' : b.period === 'month' ? 'every month' : `every ${+(b.period / 86_400_000).toFixed(2)} days`} from ${b.from.slice(0, 10)}${b.ends ? ` until ${b.ends.slice(0, 10)}` : ''}, what is left goes back`;

/** The charter as the network holds it: voting keys instead of people, the limits hidden. */
export function purseTerms(c: PurseCharter): PurseTerms {
  const key = (d: Did) => { const k = c.members.find(m => m.did === d)?.key; if (!k) throw new Error('not every member has given a key'); return k; };
  return { members: c.members.map(m => key(m.did)), change: isAssembly(c.change) ? { weights: c.members.map(m => (c.change as { weights: Record<Did, number> }).weights[m.did]!), bp: c.change.bp } : { of: c.change.of.map(key), min: c.change.votes },
    rules: c.rules.map(r => ({ of: r.of.map(key), min: r.votes, limit: r.max ? purseLimitCm(limitOf(r)) : null, per: r.per ?? null })) };
}
export function describeCharter(c: PurseCharter): string[] {
  const names = (of: Did[]) => of.map(d => c.members.find(m => m.did === d)?.name ?? '?').join(', ');
  const who = (x: { of: Did[]; votes: number }) => x.votes === x.of.length ? (x.of.length === 1 ? names(x.of) : `together: ${names(x.of)}`) : `any ${x.votes} of: ${names(x.of)}`;
  return [...(c.budget ? [`a budget out of another purse: ${describeBudget(c.budget)}`] : []), ...c.rules.map(r => `${r.name}: ${who(r)}${r.max ? `, up to ${money(r.max)} at once` : ', any amount'}${r.per ? `, ${r.per.ms >= FOREVER_MS ? (r.per.count === 1 ? 'only once' : `at most ${r.per.count} times in all`) : `at most ${r.per.count} times in ${Math.round(r.per.ms / 3_600_000)} h`}` : ''}${r.only ? `, only in a deal with ${r.only.slice(0, 24)}…` : ''}`),
    `change of members and rules — ${isAssembly(c.change) ? `the assembly: more than ${c.change.bp / 100}% of ${c.members.map(m => `${m.name} ${(c.change as { weights: Record<Did, number> }).weights[m.did]}`).join(', ')}` : who(c.change)}`, `a member who leaves takes ${{ contributed: 'a part in proportion to what they put in', equal: 'an equal part', none: 'nothing' }[c.share]}`];
}

export class Purses {
  private s: Saved;
  private party: Party | null = null;
  private asks = new Map<string, Voted>();
  private listeners = new Set<(q: PurseQuestion) => void>();
  private watchers = new Set<() => void>();
  private flushing = new Set<Did>();
  private emptied = new Set<string>();
  private budgeted = new Set<string>();
  /** If the first of those who may send the budget is offline, the next one steps in after this long. */
  stagger_ms = 30_000;
  /** Messages are handled one at a time: what one of them opens, the next one already needs. */
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private unshare: (() => void) | null = null;

  constructor(private readonly agent: Agent, private readonly channel: (url: string) => Channel = u => new HttpChannel(u)) {
    this.s = readJson<Saved>(this.file, { url: null, urls: {}, purses: {}, forming: {}, accepted: {}, questions: [], outbox: [], deals: {}, prepared: {} });
  }
  private get file() { return join(this.agent.dir, 'purses.json'); }
  /** What we keep has changed. */
  onSave: (() => void) | null = null;
  private save() { writeJson(this.file, this.s); this.onSave?.(); }
  private changed() { this.save(); for (const f of [...this.watchers]) f(); }
  private net(): Party { if (!this.party) throw new Error('the agent is not connected to the Accord Network'); return this.party; }
  private get(id: string): SavedPurse { const p = this.s.purses[id]; if (!p || p.left) throw new Error('we are not a member of this purse'); return p; }
  private name(p: SavedPurse, d: Did) { return p.charter.members.find(m => m.did === d)?.name ?? d.slice(0, 24); }

  /** Called by the agent when it has connected to the network. */
  attach(party: Party) {
    this.party = party; this.stopped = false;
    const closed = (escrow: string, closure: unknown) => {
      for (const p of Object.values(this.s.purses)) for (const e of p.entries) if (e.escrow === escrow && !e.outcome) { e.outcome = (closure as { refunded?: boolean } | null)?.refunded ? 'returned' : 'done'; this.changed(); }
    };
    party.purseFor = async o => { const d = this.s.deals[o.escrow]; return d ? { id: d.purse, call: await this.spending(d.purse, { amount: o.amount, currency: o.currency }, d.title, o.escrow, undefined, d.rule) } : null; };
    party.on(e => { if (e.kind === 'closed') closed(e.escrow, e.change.closure); const d = this.agent.onBehalf.get(e.escrow); if (d) this.share(d, e.kind === 'closed'); });
    this.unshare?.(); this.unshare = this.agent.onBehalf.on(d => this.share(d));
    for (const d of this.agent.onBehalf.list()) this.share(d);
    // a note for a purse of ours or for one of its members: a light wallet does not find it alone
    this.unmade?.(); this.unmade = party.onMade(s => this.noteMade(s));
    party.client.on(e => {
      if (e.kind === 'motion' && this.s.motions?.[e.motion as string]) { Object.assign(this.s.motions[e.motion as string]!, { state: e.state, yes: e.yes, no: e.no }); this.changed(); if (e.state !== 'open') this.later(() => this.decided(e.motion as string)); return; }
      if (e.kind !== 'purse' || !this.s.purses[e.purse as string]) return;
      if (e.change === 'spent') for (const k of [e.escrow as string | null, ...(e.cms as string[])]) if (k && this.s.prepared[k]) this.tellSpent(k);
      this.changed();
    });
    for (const p of Object.values(this.s.purses)) for (const e of p.entries) if (e.escrow && !e.outcome) { const c = party.deal(e.escrow)?.closed ? party.deal(e.escrow)!.closure : party.missedClosure(e.escrow); if (c) closed(e.escrow, c); }
    for (const [id, x] of Object.entries(this.s.purses)) if (x.successor && !x.left) void this.emptying(id, true);
    for (const id of this.ids()) void this.budgeting(id);
    for (const [id, m] of Object.entries(this.s.motions ?? {})) if (!m.done) this.later(() => this.decided(id));
    // stopped between the operation and telling about it
    for (const [k, x] of Object.entries(this.s.prepared)) if (x.entry.escrow && party.deal(x.entry.escrow)) this.tellSpent(k);
  }
  /** Reachable at this address: tell the members, send what was waiting. */
  online(url: string) {
    this.s.url = url; this.save();
    for (const d of new Set(Object.values(this.s.purses).filter(p => !p.left).flatMap(p => p.charter.members.map(m => m.did)))) if (d !== this.agent.did) this.tell([d], { t: 'hello', url });
    for (const d of new Set(this.s.outbox.map(o => o.to))) void this.flush(d);
  }
  private unmade: (() => void) | null = null;
  private noteMade(slip: NoteSlip) {
    const id = this.ofOwner(slip.owner), all = Object.values(this.s.purses).flatMap(p => p.charter.members);
    const to = id ? this.s.purses[id]!.charter.members : all.filter(m => (m.pay_to as unknown as ShieldedAddress | undefined)?.owner === slip.owner);
    if (to.length) this.tell(to.map(m => m.did), { t: 'note', slip: slip as unknown as Json });
  }
  stop() { this.stopped = true; this.unmade?.(); this.unmade = null; this.unshare?.(); this.unshare = null; for (const a of [...this.asks.values()]) a.fail(new Error('the agent has stopped')); const was = this.party; this.party = null; for (const f of [...this.watchers]) f(); for (const id of Object.keys(this.s.purses)) try { was?.purseWallet(id).wake(); } catch { /* not joined */ } }

  // ---------- messages ----------
  private url(d: Did): string | undefined { return this.s.urls[d] ?? [...Object.values(this.s.purses).map(p => p.charter), ...Object.values(this.s.forming).map(f => f.charter), ...Object.values(this.s.accepted)].flatMap(c => c.members).find(m => m.did === d)?.url; }
  private tell(to: Did[], msg: PurseMessage) {
    for (const d of new Set(to)) if (d !== this.agent.did) {
      if (msg.t === 'hello') this.s.outbox = this.s.outbox.filter(o => o.to !== d || o.msg.t !== 'hello');
      this.s.outbox.push({ id: rid(), to: d, msg });
    }
    this.save();
    for (const d of new Set(to)) void this.flush(d);
  }
  /** In order; what did not get through waits for the member's hello (or our next message to them). */
  private async flush(d: Did): Promise<void> {
    if (this.flushing.has(d)) return;
    this.flushing.add(d);
    try {
      for (let o; !this.stopped && (o = this.s.outbox.find(x => x.to === d)); ) {
        const url = this.url(d);
        if (!url) return;
        const sealed = await seal(o.msg as unknown as Json, [d]);
        try { await request(this.channel(url), this.agent.keys, createEnvelope(this.agent.keys, { to: d, type: MT_PURSE, body: { sealed } as unknown as Json }), MT_PURSE); }
        catch (e) { if (!(e instanceof AccordError) || !['bad_request', 'forbidden'].includes(e.code)) return;
          // refused for good: do not hold up the rest; whoever refuses to put a question to their person does not vote
          if (o.msg.t === 'ask') this.voted(d, { t: 'vote', ask: o.msg.ask.id, votes: null, reason: e.message }); }
        this.s.outbox = this.s.outbox.filter(x => x !== o); this.save();
      }
    } finally { this.flushing.delete(d); }
  }
  handlers(): Record<string, MessageHandler> {
    return { [MT_PURSE]: async env => {
      const sealed = (env.body as { sealed?: unknown } | null)?.sealed;
      if (!isSealed(sealed)) throw new AccordError('bad_request', 'a message about a purse must be sealed');
      const m = await unseal(sealed, this.agent.keys) as unknown as PurseMessage;
      const known = Object.values(this.s.purses).some(p => p.charter.members.some(x => x.did === env.from)) || Object.values(this.s.forming).some(f => f.charter.members.some(x => x.did === env.from)) || Object.values(this.s.accepted).some(c => c.members.some(x => x.did === env.from));
      if (!known && m.t !== 'invite') throw new AccordError('forbidden', 'we have no purse with you');
      if (m.t === 'hello') { if (typeof m.url === 'string') { this.s.urls[env.from] = m.url; this.save(); } }
      else {
        const run = this.queue.then(() => this.heard(env.from, m));
        this.queue = run.catch(() => {});
        // whoever sends does not wait for the network; a message that is wrong in itself is refused at once
        if (m.t === 'invite' || m.t === 'ask') await run.catch(e => { throw e instanceof AccordError ? e : new AccordError('bad_request', (e as Error).message); });
        else run.catch(e => console.error(`purse, ${m.t} from ${env.from.slice(0, 24)}: ${(e as Error).message}`));
      }
      void this.flush(env.from);
      return replyTo(this.agent.keys, env, { type: MT_PURSE, body: { ok: true } });
    } };
  }
  private later(fn: () => Promise<unknown>) { this.queue = this.queue.then(fn).catch(e => { if (!this.stopped) console.error(`purse: ${(e as Error).message}`); }); }
  private async heard(from: Did, m: PurseMessage): Promise<void> {
    switch (m.t) {
      case 'invite': {
        const e = charterErrors(m.charter);
        if (e.length) throw new AccordError('bad_request', e.join('; '));
        if (!m.charter.members.some(x => x.did === this.agent.did) || !m.charter.members.some(x => x.did === from)) throw new AccordError('forbidden', 'the invitation is not ours');
        if (this.s.accepted[m.ref] || this.s.questions.some(q => q.id === m.ref)) return;
        if (this.s.questions.filter(q => q.msg.t === 'invite').length >= MAX_INVITES) throw new AccordError('rate_limited', 'too many invitations are waiting');
        const inviter = m.charter.members.find(x => x.did === from)!;
        this.s.urls[from] ??= inviter.url;
        return this.question({ id: m.ref, purse: null, from, title: `${inviter.name} invites you to share the purse "${m.charter.name}"`, details: { members: m.charter.members.map(x => ({ name: x.name, did: x.did })), rules: describeCharter(m.charter) } as unknown as Json, msg: { ...m, charter: charterDraft(m.charter) } });
      }
      case 'accept': return this.accepted(from, m);
      case 'decline': {
        const f = this.s.forming[m.ref];
        if (!f || !f.charter.members.some(x => x.did === from)) return;
        delete this.s.forming[m.ref];
        return this.question({ id: `declined:${m.ref}`, purse: f.purse ?? null, from, title: `${f.charter.members.find(x => x.did === from)!.name} declined to share the purse "${f.charter.name}"`, details: { notice: true }, msg: m });
      }
      case 'ready': return this.ready(from, m);
      case 'ask': return this.asked(from, m);
      case 'withdrawn': this.s.questions = this.s.questions.filter(q => !(q.from === from && q.id === m.ask)); return this.changed();
      case 'vote': return this.voted(from, m);
      case 'note': {
        if (isSlip(m.slip)) await this.net().receive(m.slip);
        return this.changed();
      }
      case 'entry': {
        const p = this.s.purses[m.purse], e = m.entry;
        if (!p || e?.by !== from || !p.charter.members.some(x => x.did === from) || p.entries.some(x => x.id === e.id)) return;
        const { deal: _claimed, ...said } = e;
        p.entries.push(e.escrow ? { ...said, deal: this.shown(m.agreement, e.escrow, m.purse) } : said);
        if (e.escrow && Array.isArray(m.openings)) this.net().knowOpenings(e.escrow, m.openings as unknown as LineOpening[]);
        return this.changed();
      }
      case 'bought': {
        const p = this.s.purses[m.purse];
        if (!p || p.left || !p.charter.members.some(x => x.did === from)) return;
        this.agent.onBehalf.fromMember(from, m.purse, this.address(m.purse).owner, m.deal);
        return this.changed();
      }
      case 'motion': return this.proposed(from, m);
      case 'leaving': {
        const p = this.get(m.purse), who = this.name(p, from);
        if (!p.charter.members.some(x => x.did === from)) return;
        return this.question({ id: `leaving:${m.purse}:${from}`, purse: m.purse, from, title: `${who} leaves the purse "${p.charter.name}"`, details: { share: await this.shares(m.purse, from) } as unknown as Json, msg: m });
      }
      case 'removed': {
        const p = this.s.purses[m.purse], st = p && await this.net().purseState(m.purse);
        // not the sender's word: the network no longer has our key among the members
        if (!p || !st || st.members.includes(this.net().purseKey(p.ref))) return;
        p.left = true; return this.changed();
      }
      case 'hello': return;
    }
  }

  // ---------- the person's decisions ----------
  onQuestion(fn: (q: PurseQuestion) => void): () => void { this.listeners.add(fn); for (const q of this.questions()) fn(q); return () => { this.listeners.delete(fn); }; }
  questions(): PurseQuestion[] { return this.s.questions.map(({ msg: _m, ...q }) => q); }
  private question(q: SavedQuestion) {
    if (this.s.questions.some(x => x.id === q.id)) return;
    this.s.questions.push(q); this.changed();
    const { msg: _m, ...pub } = q;
    for (const f of [...this.listeners]) f(pub);
  }
  /** What a question about a spending is really about, for a member whose agent decides by a rule: the sum and the agreement, both already checked. */
  spendingOf(id: string): { kind: PurseAsk['kind']; sum: number; currency: string; agreement: Agreement | null } | null {
    const m = this.s.questions.find(q => q.id === id)?.msg;
    if (m?.t !== 'ask') return null;
    const l = m.ask.acts.flatMap(x => (x.lines ?? (x.pay ? [x.pay] : [])) as unknown as { cap?: number; value?: number; currency: string }[]);
    return { kind: m.ask.kind, sum: l.reduce((s, x) => s + (x.cap ?? x.value ?? 0), 0), currency: l[0]?.currency ?? '', agreement: (m.ask.agreement as unknown as Agreement | undefined) ?? null };
  }
  /** The person's answer. A repeat does nothing. reason — why not, for the one who asks. */
  async answer(id: string, ok: boolean, reason = 'declined'): Promise<void> {
    const q = this.s.questions.find(x => x.id === id);
    if (!q) return;
    this.net();
    this.s.questions = this.s.questions.filter(x => x !== q); this.changed();
    const m = q.msg;
    if (m.t === 'invite') {
      if (!ok) return this.tell([q.from], { t: 'decline', ref: m.ref });
      this.s.accepted[m.ref] = m.charter; this.consent(m.ref, m.charter); this.save();
      this.tell([q.from], { t: 'accept', ref: m.ref, key: this.net().purseKey(m.ref), pay_to: this.agent.payTo() as unknown as Json });
    } else if (m.t === 'motion') {
      const r = await this.net().voteMotion(m.motion, ok), mo = this.s.motions![m.motion]!;
      if (!r.ok && !/already voted|the motion is/.test(r.error ?? '')) { this.question(q); throw new Error(r.error ?? 'the network did not accept the vote'); }
      mo.mine = ok; this.changed();
    } else if (m.t === 'ask' && ok && m.ask.budget) {
      const b = m.ask.budget, pay = m.ask.acts[0]!.pay as unknown as PayOpening;
      (this.s.budgets ??= {})[b.ref] = { name: b.name, plan: b.plan, to: pay.to.owner, voted: { [b.round]: payCm(pay) } }; this.save();
      this.tell([q.from], this.voteFor(m.ask));
    } else if (m.t === 'ask') this.tell([q.from], ok ? this.voteFor(m.ask) : { t: 'vote', ask: m.ask.id, votes: null, reason });
    else if (m.t === 'leaving' && ok) await this.remove(m.purse, q.from);
  }

  // ---------- opening and joining ----------
  /** Propose a purse: every member's person decides. It opens on the network when all have agreed. Returns the reference of the proposal. */
  propose(c: PurseCharter): string {
    const e = charterErrors(c);
    if (e.length) throw new Error(e.join('; '));
    const me = c.members.find(m => m.did === this.agent.did);
    if (!me) throw new Error('we are not among the members');
    const ref = rid(), charter = charterDraft(c);
    Object.assign(charter.members.find(m => m.did === me.did)!, { key: this.net().purseKey(ref), pay_to: this.agent.payTo() });
    for (const r of charter.rules) if (r.max) r.salt = this.salt();
    this.s.forming[ref] = { kind: 'open', charter }; this.s.accepted[ref] = charterDraft(c); this.consent(ref, c); this.save();
    this.tell(charter.members.map(m => m.did), { t: 'invite', ref, charter: charterDraft(c) });
    if (charter.members.length === 1) this.queue = this.queue.then(() => this.form(ref)).catch(e => console.error((e as Error).message));
    return ref;
  }
  private salt(): string { const b = crypto.getRandomValues(new Uint8Array(32)); b[0] = 0; return '0x' + Buffer.from(b).toString('hex'); }
  private async accepted(from: Did, m: Extract<PurseMessage, { t: 'accept' }>) {
    const f = this.s.forming[m.ref], who = f?.charter.members.find(x => x.did === from);
    if (!f || !who || !isDid(m.key)) return;
    who.key = m.key; who.pay_to = m.pay_to; this.save();
    if (f.charter.members.every(x => x.key)) await this.form(m.ref);
  }
  private async form(ref: string) {
    const f = this.s.forming[ref]!;
    if (f.kind === 'join') { void this.change(f.purse!, f.charter, ref).catch(e => console.error(`purse: ${(e as Error).message}`)).finally(() => { delete this.s.forming[ref]; this.save(); }); return; }
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const id = await this.open(f.charter, secret, ref);
    delete this.s.forming[ref]; this.changed(); void this.budgeting(id);
    this.tell(f.charter.members.map(x => x.did), { t: 'ready', ref, purse: id, charter: f.charter, secret: toB64u(secret), entries: [] });
  }
  private async open(charter: PurseCharter, secret: Uint8Array, ref: string, book: Pick<SavedPurse, 'entries' | 'seen'> = { entries: [], seen: {} }): Promise<string> {
    const r = await this.net().openPurse(purseTerms(charter));
    if (!r.ok) throw new Error(`the purse was not opened: ${r.error}`);
    await this.net().joinPurse(r.purse, secret, ref);
    this.s.purses[r.purse] = { ref, charter, ...book };
    return r.purse;
  }
  private async ready(from: Did, m: Extract<PurseMessage, { t: 'ready' }>) {
    if (charterErrors(m.charter).length || !m.charter.members.some(x => x.did === from)) return;
    const net = this.net(), st = await net.purseState(m.purse), mine = this.s.purses[m.purse], old = m.replaces ? this.s.purses[m.replaces] : undefined;
    // the network's word, not the sender's: these very rules are in force there
    const { members, rules, change } = st ?? {};
    if (!st || !same({ members, rules, change }, purseTerms(m.charter))) throw new Error('the purse on the network is not the one described');
    if (mine) { mine.charter = m.charter; this.changed(); void this.budgeting(m.purse); return; }
    const ref = old ? old.ref : m.ref, agreed = this.s.accepted[m.ref];
    if (m.charter.members.find(x => x.did === this.agent.did)?.key !== net.purseKey(ref)) throw new Error('our key is not in the purse');
    if (old) {
      // the former purse is wound up by the votes its own charter asks for
      const w = await net.purseState(m.replaces!);
      if (!w || !same(w, { ...w, ...this.windUp(old.charter, m.charter) })) throw new Error('the former purse is not wound up');
      old.successor = m.purse; old.winding = m.winding ?? [];
    } else if (!agreed || !same(agreed, charterDraft(m.charter))) throw new Error('this is not the charter we agreed to');
    await net.joinPurse(m.purse, fromB64u(m.secret), ref);
    this.s.purses[m.purse] = { ref, charter: m.charter, ...(old ? this.carried(m.replaces!) : { entries: m.entries, seen: Object.fromEntries((m.seen ?? []).map(cm => [cm, true as const])) }) };
    const late = old ? this.s.questions.filter(q => q.purse === m.replaces) : [];
    if (old) this.s.questions = this.s.questions.filter(q => q.purse !== m.replaces);
    this.changed();
    // a question about the move that came before this message
    for (const q of late) if (q.msg.t === 'ask' && q.msg.ask.kind === 'forward') await this.asked(q.from, q.msg);
    if (old) void this.emptying(m.replaces!);
    void this.budgeting(m.purse);
  }
  /** Wait until the state of our purses is such (on events; for programs and tests). */
  until<T>(look: () => T | null | undefined | false): Promise<T> {
    return new Promise(res => { const f = () => { const x = look(); if (x) { this.watchers.delete(f); res(x); } }; this.watchers.add(f); f(); });
  }

  // ---------- the state of a purse ----------
  ids(): string[] { return Object.entries(this.s.purses).filter(([, p]) => !p.left && !p.successor).map(([id]) => id); }
  charter(id: string): PurseCharter { return structuredClone(this.get(id).charter); }
  balance(id: string, currency: string): number { return this.net().purseWallet(id).balances()[currency] ?? 0; }
  /** The present purse behind this address. */
  idOf(owner: string): string | null { const id = this.ofOwner(owner); return id ? this.current(id) : null; }
  /** The name of our purse with this address, also of one that has been replaced. */
  byOwner(owner: string): string | null { const id = this.ofOwner(owner); return id ? this.s.purses[id]!.charter.name : null; }
  address(id: string): ShieldedAddress { this.get(id); return this.net().purseWallet(id).address; }
  /** Contributions that have really come to the purse (or to the one it replaces), each note once. */
  private verified(id: string): PurseEntry[] {
    const p = this.s.purses[id]!, w = this.net().purseWallet(id), used = new Set<string>();
    return p.entries.filter(e => {
      const cm = e.kind === 'put' ? e.cms[0] : undefined, n = cm ? w.noteOf(cm) : null;
      if (!cm || used.has(cm)) return false;
      if (n && n.value === e.amount && n.currency === e.currency) p.seen[cm] = true;
      if (p.seen[cm]) used.add(cm);
      return !!p.seen[cm];
    });
  }
  private contributions(id: string): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {};
    for (const e of this.verified(id)) if (e.round === undefined) { const x = out[e.by] ??= {}; x[e.currency] = (x[e.currency] ?? 0) + e.amount; }
    return out;
  }
  /** The account book as it goes on in the purse that replaces this one: spendings are kept to read, they are not counted against the new purse. */
  private carried(id: string): Pick<SavedPurse, 'entries' | 'seen'> {
    const ok = this.verified(id);
    return { seen: Object.fromEntries(ok.map(e => [e.cms[0]!, true as const])), entries: this.s.purses[id]!.entries.filter(e => e.kind !== 'put' || ok.includes(e)).map(e => e.kind === 'put' || e.id.startsWith(BEFORE) ? e : { ...e, id: BEFORE + e.id }) };
  }
  private async shares(id: string, did: Did): Promise<PurseMoney[]> {
    await this.net().purseWallet(id).flush();
    const p = this.get(id), put = this.contributions(id);
    return Object.entries(this.net().purseWallet(id).balances()).map(([currency, b]) => ({ currency, amount: leavingShare(p.charter, did, b, Object.fromEntries(p.charter.members.map(m => [m.did, put[m.did]?.[currency] ?? 0]))) }));
  }
  async view(id: string): Promise<PurseView> {
    const p = this.s.purses[id];
    if (!p) throw new Error('no such purse');
    const st = await this.net().purseState(id), put = this.contributions(id);
    // what is told is checked against the network as far as it is still known there; the same output is counted once
    const told = new Set(p.entries.filter(e => {
      if (e.kind === 'put' || e.id.startsWith(BEFORE)) return false;
      if (e.kind === 'paid') return !!st?.paid[e.cms[0]!];
      const d = e.escrow ? this.net().deal(e.escrow) : undefined;
      return !d || e.cms.every(cm => d.lines.some(l => l?.cm === cm));
    }).map(e => e.cms[0])).size;
    return { id, name: p.charter.name, members: p.charter.members.map(m => ({ name: m.name, did: m.did, put: put[m.did] ?? {} })), rules: describeCharter(p.charter), balances: this.net().purseWallet(id).balances(), entries: structuredClone(p.entries),
      unexplained: Math.max(0, (st?.spent ?? 0) - told), successor: p.successor ?? null, left: !!p.left, motions: this.motions(id) };
  }

  // ---------- money ----------
  private record(id: string, entry: PurseEntry, openings?: LineOpening[]) {
    const p = this.s.purses[id]!;
    if (p.entries.some(e => e.id === entry.id)) return;
    const agreement = entry.escrow ? this.agent.deals.agreement(entry.escrow as never) : null;
    p.entries.push(agreement ? { ...entry, deal: this.dealOf(agreement as unknown as Json, { escrow: entry.escrow! }, [], id) } : entry); this.changed();
    this.tell(p.charter.members.map(m => m.did), { t: 'entry', purse: id, entry, ...(agreement ? { agreement: agreement as unknown as Json } : {}), ...(openings ? { openings: openings as unknown as Json } : {}) });
  }
  private entry(kind: PurseEntry['kind'], title: string, m: PurseMoney, cms: string[], escrow?: string): PurseEntry { return { id: rid(), at: new Date().toISOString(), by: this.agent.did, kind, title, amount: m.amount, currency: m.currency, cms, ...(escrow ? { escrow } : {}) }; }
  private tellSpent(key: string) { const x = this.s.prepared[key]; if (!x) return; delete this.s.prepared[key]; this.record(x.purse, x.entry, x.openings); }
  /** Put our own money in. */
  async put(id: string, m: PurseMoney, title = 'contribution') {
    this.get(id);
    const r = await this.net().transfer(this.address(id), m.amount, m.currency);
    if (r.ok) this.record(id, this.entry('put', title, m, [r.cm]));
    return r;
  }
  /** Pay this deal from the purse: everything locked in it from now on (the payment, a deposit) goes by the purse's rules; rule — by this one of them. */
  use(id: string, escrow: string, title: string, rule?: string) { this.get(id); this.s.deals[escrow] = { purse: id, title, ...(rule ? { rule } : {}) }; this.save(); }
  /** Pay to an address, usually a member's: money taken out of the purse. */
  async pay(id: string, to: ShieldedAddress, m: PurseMoney, title: string) { return this.net().purseWallet(id).send(to, m.amount, m.currency, await this.spending(id, m, title)); }
  /** The address of a member, as they gave it on joining. */
  memberAddress(id: string, did: Did): ShieldedAddress { const a = this.get(id).charter.members.find(m => m.did === did)?.pay_to; if (!a) throw new Error('no such member'); return a as unknown as ShieldedAddress; }

  private async spending(id: string, m: PurseMoney, title: string, escrow?: string, budget?: { ask: NonNullable<PurseAsk['budget']>; until: string }, by?: string): Promise<PurseCall> {
    const p = this.get(id), st = await this.net().purseState(id);
    if (!st) throw new Error('the network does not know this purse');
    if (p.successor) throw new Error('the purse has moved: use the new one');
    const have = this.balance(id, m.currency);
    if (have < m.amount) throw new Error(`in the purse: ${money({ amount: have, currency: m.currency })}, needed: ${money(m)}`);
    const free = (i: number) => { const per = p.charter.rules[i]!.per; return !per || (st.used[String(i)] ?? []).filter(t => t > Date.now() - per.ms).length < per.count; };
    // money set aside for a deal with somebody does not pay for a claim against them
    const deal = escrow ? this.agent.deals.agreement(escrow as never) ?? this.agent.onBehalf.get(escrow)?.agreement ?? null : null, about = deal?.offer, party = about && !isClaim(about) ? Object.values(about.roles) : [];
    const c = chooseSpending(p.charter, this.agent.did, m, i => free(i) && (!by || p.charter.rules[i]!.name === by) && (!p.charter.rules[i]!.only || party.includes(p.charter.rules[i]!.only!)));
    if (!c) throw new Error('no rule of the purse allows this now');
    const rule = p.charter.rules[c.rule]!, need = purseTerms(p.charter).rules[c.rule]!;
    return { rule: c.rule, limit: limitOf(rule), ask: async (act, seen) => {
      const agreement = deal;
      const [votes] = await this.collect({ purse: id, kind: escrow ? 'spend' : budget ? 'budget' : 'pay', ...(budget ? { budget: budget.ask, until: budget.until } : {}), title: `${title} — ${money(m)}`, ...(agreement ? { agreement: agreement as unknown as Json } : {}),
        acts: [{ act, n: st.n, ...(seen.lines ? { lines: seen.lines as unknown as Json } : {}), ...(seen.pay ? { pay: seen.pay as unknown as Json } : {}) }] }, [need]);
      const cms = seen.lines ? seen.lines.map(l => l.cm) : [payCm(seen.pay!)];
      this.s.prepared[escrow ?? cms[0]!] = { purse: id, entry: this.entry(escrow ? 'spent' : 'paid', title, m, cms, escrow), ...(seen.lines ? { openings: seen.lines } : {}) }; this.save();
      return votes!;
    } };
  }

  // ---------- votes ----------
  private voteFor(a: PurseAsk): Extract<PurseMessage, { t: 'vote' }> { return { t: 'vote', ask: a.id, votes: a.acts.map(x => this.net().purseVote(a.purse, x.n, x.act)) as unknown as Json[] }; }
  /** Ask the members until every act has the votes it needs; ours comes first. */
  private collect(o: Omit<PurseAsk, 'id' | 'until'> & { until?: string }, need: { of: Did[]; min: number }[]): Promise<PurseVote[][]> {
    const p = this.get(o.purse), ask: PurseAsk = { ...o, id: rid(), until: o.until ?? new Date(Date.now() + VOTE_MS).toISOString() };
    return new Promise((res, rej) => {
      const end = () => { this.asks.delete(ask.id); v.stop(); this.tell([...v.asked].filter(d => !v.got.has(d)), { t: 'withdrawn', ask: ask.id }); };
      const v: Voted = { ask, need, got: new Map(), asked: new Set(), stop: atTime(Date.parse(ask.until), () => v.fail(new Error('the votes were not collected in time')), { unref: true }),
        done: x => { end(); res(x); }, fail: e => { end(); rej(e); } };
      this.asks.set(ask.id, v);
      v.got.set(this.agent.did, this.voteFor(ask).votes as unknown as PurseVote[]);
      if (this.tally(v)) return;
      const keys = new Set(need.flatMap(x => x.of));
      v.asked = new Set(p.charter.members.filter(m => m.did !== this.agent.did && keys.has(m.key!)).map(m => m.did));
      if (!this.possible(v)) return v.fail(new Error('there are not enough members who may vote for this'));
      this.tell([...v.asked], { t: 'ask', ask });
    });
  }
  private per(v: Voted): PurseVote[][] { return v.need.map((n, i) => [...v.got.values()].map(x => x[i]!).filter(x => n.of.includes(x.by)).slice(0, n.min)); }
  private tally(v: Voted): boolean { const x = this.per(v); if (!x.every((votes, i) => votes.length >= v.need[i]!.min)) return false; v.done(x); return true; }
  private possible(v: Voted): boolean {
    const ms = this.s.purses[v.ask.purse]!.charter.members, can = new Set(ms.filter(m => v.got.has(m.did) || v.asked.has(m.did)).map(m => m.key!));
    return v.need.every(n => n.of.filter(k => can.has(k)).length >= n.min);
  }
  private voted(from: Did, m: Extract<PurseMessage, { t: 'vote' }>) {
    const v = this.asks.get(m.ask);
    if (!v || !v.asked.has(from) || v.got.has(from)) return;
    const p = this.s.purses[v.ask.purse]!, key = p.charter.members.find(x => x.did === from)!.key!, votes = m.votes as unknown as PurseVote[] | null;
    const good = Array.isArray(votes) && votes.length === v.ask.acts.length && votes.every((x, i) => x?.by === key && verifyBytes(key, fromB64u(x.sig), purseVoteBytes(this.net().client.chain, v.ask.purse, v.ask.acts[i]!.n, v.ask.acts[i]!.act), { live: true }));
    if (good) { v.got.set(from, votes!); this.tally(v); return; }
    v.asked.delete(from);
    if (!this.possible(v)) v.fail(new Error(`${this.name(p, from)}: ${m.reason ?? 'no'}`));
  }
  /** What the hashes of the question really mean — in words for the person. An error if the opening does not match what is voted for. */
  private async explain(p: SavedPurse, a: PurseAsk): Promise<Json[]> {
    const w = this.net().purseWallet(a.purse), nameOf = (o: string) => p.charter.members.find(m => (m.pay_to as unknown as ShieldedAddress | undefined)?.owner === o)?.name;
    const out: Json[] = [];
    let next = p.charter;
    for (const x of a.acts) {
      const act = x.act as { act?: string; cm?: string; escrow?: string; terms?: string; line_cm?: string[]; line_index?: number[]; members?: unknown; rules?: unknown; change?: unknown };
      if (act?.act === 'pay') {
        const pay = x.pay as unknown as PayOpening;
        if (!pay || payCm(pay) !== act.cm) throw new Error('the payment is not the one described');
        const succ = p.successor ? this.net().purseWallet(p.successor).address.owner : null;
        out.push({ pay: money({ amount: pay.value, currency: pay.currency }), to: nameOf(pay.to.owner) ?? (pay.to.owner === succ ? 'the new purse of the same members' : a.kind === 'leave' ? 'the new purse, by the words of the one who asks' : 'an address outside the purse') });
      } else if (act?.act === 'lock') {
        const lines = x.lines as unknown as LineOpening[], cms = (act.line_cm ?? []).filter((_, i) => act.line_index![i] !== 99);
        if (!Array.isArray(lines) || lines.length !== cms.length || !lines.every((l, i) => l.cm === cms[i] && l.escrow === act.escrow && l.payer.owner === w.address.owner && l.currency === lines[0]!.currency && Wallet.checkOpening(l, cms[i]!))) throw new Error('the lines are not the ones described');
        out.push({ lock: money({ amount: lines.reduce((s, l) => s + l.cap, 0), currency: lines[0]!.currency }), ...this.dealOf(a.agreement, act, lines, a.purse) });
      } else if (act?.act === 'change') {
        const c = x.charter;
        if (a.kind === 'leave' ? !c || !same(purseAct(this.windUp(next, c)), x.act) : !c || charterErrors(c).length || !same(purseAct(purseTerms(c)), x.act)) throw new Error('the change is not the one described');
        out.push({ change: a.kind === 'leave' ? `the purse moves to a new one without ${p.charter.members.filter(m => !c!.members.some(y => y.did === m.did)).map(m => m.name).join(', ')}` : 'members and rules', members: c!.members.map(m => m.name), rules: describeCharter(c!) });
        next = c!;
      } else throw new Error('unknown act');
    }
    return out;
  }
  /** The deal behind a payment: signed by both sides, with this plan and these recipients — or only the words of the one who asks. */
  private dealOf(raw: Json | undefined, act: { escrow?: string; terms?: string }, lines: LineOpening[], purse: string): Record<string, Json> {
    if (!raw) return { deal: 'no agreement was shown: only the words of the one who asks' };
    // a claim is signed only by its author (spec 06 §Claim): it is checked by the first deal
    const claim = isClaim((raw as unknown as Agreement).offer) ? checkClaim(raw) : null, a = claim ? null : verifyAgreement(raw as unknown as Agreement);
    const v = claim ?? (a?.ok && a.complete ? a : null);
    if (!v || v.id !== act.escrow) throw new Error('the agreement shown is not of this deal');
    const pay = (v.offer.terms as { payment?: { plan: PlanPublic; keys: Record<string, Did>; pay_to?: Record<string, ShieldedAddress> } } | null)?.payment;
    if (!pay || (act.terms && hashId({ plan: pay.plan, keys: pay.keys } as unknown as Json) !== act.terms)) throw new Error('the agreement has another payment plan');
    if (act.terms && lines.some(l => { const to = pay.pay_to?.[pay.plan.payouts[l.index]?.to ?? '']; return to && to.owner !== l.recipient.owner; })) throw new Error('the money does not go to the parties of the agreement');
    const to = claim?.terms.payment.pay_to.claimant?.owner, known = to !== undefined ? this.idOf(to) : null;
    return { deal: v.offer.profile, ...(claim ? { claim_about: claim.about, ruled_money_goes_to: known && known === this.current(purse) ? 'this purse' : 'an address that is not known as this purse\'s' } : {}), parties: Object.fromEntries(Object.entries(v.offer.roles)) as unknown as Json,
      ...(v.offer.principals ? { in_the_name_of: Object.fromEntries(Object.entries(v.offer.principals).map(([role, x]) => [role, x.principal])) as unknown as Json } : {}) };
  }
  /** For the account book: an agreement that does not check is as good as none. */
  private shown(raw: Json | undefined, escrow: string, purse: string): Json { try { return this.dealOf(raw, { escrow }, [], purse); } catch (e) { return { deal: (e as Error).message }; } }
  private async asked(from: Did, m: Extract<PurseMessage, { t: 'ask' }>) {
    const a = m.ask, p = this.get(a?.purse);
    if (!p.charter.members.some(x => x.did === from) || !Array.isArray(a.acts) || !a.acts.length) throw new AccordError('forbidden', 'the question is not from a member');
    if (!(Date.parse(a.until) > Date.now())) return;
    const acts = await this.explain(p, a);
    if (this.setAside(p, a)) return this.tell([from], this.voteFor(a));
    // money that came back to a purse already wound up follows the rest: nothing to decide
    if (p.successor && !(await this.unpaid(a.purse)).length && a.acts.every(x => (x.pay as unknown as PayOpening | undefined)?.to.owner === this.address(p.successor!).owner)) return this.tell([from], this.voteFor(a));
    if (a.kind === 'budget') {
      const known = a.budget ? this.agreedPart(p, a) : this.returnDue(p, a);
      if (known) return this.tell([from], this.voteFor(a));
      if (a.budget) return this.question({ id: a.id, purse: a.purse, from, title: `${p.charter.name}: ${this.name(p, from)} asks for a budget "${a.budget.name}" — ${describeBudget(a.budget.plan)}`,
        details: { acts, until: a.until, note: 'a yes is for every period until you take it back' } as unknown as Json, msg: m });
    }
    if (a.kind === 'leave') {
      // two members have confirmed the same at once: one leads, the other votes
      const ours = [...this.asks.values()].find(v => v.ask.kind === 'leave' && v.ask.purse === a.purse);
      if (ours && this.agent.did < from) return;
      ours?.fail(new Error(`${this.name(p, from)} is already asking the members about this`));
      this.s.questions = this.s.questions.filter(q => !(q.purse === a.purse && q.msg.t === 'leaving'));
    }
    const extra = a.kind === 'leave' ? { share_by_the_rules: await this.shares(a.purse, p.charter.members.find(x => !a.acts[0]!.charter!.members.some(y => y.did === x.did))!.did) } : {};
    this.question({ id: a.id, purse: a.purse, from, title: `${p.charter.name}: ${this.name(p, from)} asks — ${a.title}`, details: { acts, until: a.until, ...extra } as unknown as Json, msg: m });
  }

  /**
   * Money set aside for a deal with somebody goes only there: refused without asking the person if every rule that allows the sum is of
   * this kind. true — the person was for the very motion that has set it aside, and the agreement shown is with that party: already answered.
   */
  private setAside(p: SavedPurse, a: PurseAsk): boolean {
    if (a.kind !== 'spend' && a.kind !== 'pay') return false;
    const lines = a.acts.flatMap(x => (x.lines ?? (x.pay ? [x.pay] : [])) as unknown as { cap?: number; value?: number; currency: string }[]), sum = lines.reduce((s, l) => s + (l.cap ?? l.value ?? 0), 0);
    const fit = p.charter.rules.filter(r => !r.max || (r.max.currency === lines[0]?.currency && r.max.amount >= sum)), o = (a.agreement as unknown as Agreement | undefined)?.offer;
    // explain has checked the agreement; here — that every line goes to the address the agreement gives for this very party
    const pay = (o?.terms as { payment?: { plan: PlanPublic; pay_to?: Record<string, ShieldedAddress> } } | null | undefined)?.payment;
    const goesTo = (d: Did) => !!o && !!pay && a.acts.every(x => { const ls = x.lines as unknown as LineOpening[] | undefined; return !!ls?.length && ls.every(l => { const role = pay.plan.payouts[l.index]?.to; return !!role && o.roles[role] === d && pay.pay_to?.[role]?.owner === l.recipient.owner; }); });
    if (!fit.some(r => !r.only || goesTo(r.only))) throw new Error('no rule allows this: the money is set aside for a deal with another party');
    return a.kind === 'spend' && fit.some(r => r.only && goesTo(r.only) && r.salt && Object.values(this.s.motions ?? {}).some(m => this.current(m.purse) === a.purse && m.mine && m.state === 'adopted' && m.adds.includes(r.salt!)));
  }

  // ---------- what a common device has bought (ADR 0150) ----------
  private ofOwner(owner: string | undefined): string | undefined { return Object.entries(this.s.purses).find(([id, p]) => !p.left && this.net().purseWallet(id).address.owner === owner)?.[0]; }
  /**
   * We were told of a deal paid with the purse's money: every member sees it. Those who decide in the purse also get the key of the buyer's role and act for the
   * purse with it: at once — whoever could have paid this sum alone by the rules, for in an open deal the key can cancel or accept the order (ADR 0154); the others
   * when it is over, to return the goods or make a claim.
   */
  private share(d: DealForUs, closed = false): void {
    if (d.purse || d.claim) return;
    const id = this.ofOwner(this.agent.backTo(d.id).owner), was = this.s.shared?.[d.id], over = closed || this.agent.isOver(d.id);
    if (!id || was === 'over' || (was === 'held' && !over)) return;
    const c = this.s.purses[this.current(id)]!.charter, { agreement, opened, urls, key } = d, deal = { agreement, opened, urls }, sum = this.net().putIn(d.id);
    const alone = (who: Did) => !!sum && c.rules.some(r => r.votes === 1 && !r.only && r.of.includes(who) && (!r.max || (r.max.currency === sum.currency && r.max.amount >= sum.amount)));
    const holders = !key || isAssembly(c.change) ? [] : over ? c.change.of : c.change.of.filter(alone);
    if (was && !holders.length && !over) return;
    (this.s.shared ??= {})[d.id] = over ? 'over' : holders.length ? 'held' : 'open';
    this.tell(holders, { t: 'bought', purse: id, deal: { ...deal, key: key! } });
    if (!was) this.tell(c.members.map(m => m.did).filter(x => !holders.includes(x)), { t: 'bought', purse: id, deal });
  }
  /** Our claim about a purchase paid by the purse: the others must not make a second one. */
  async claimed(claim: HashId): Promise<void> {
    const a = this.agent.deals.agreement(claim), id = this.ofOwner((a?.offer.terms as { payment?: { pay_to?: Record<string, ShieldedAddress> } } | undefined)?.payment?.pay_to?.claimant?.owner);
    if (!id || this.s.shared?.[claim]) return;
    const deal = await this.agent.onBehalf.told(claim);
    (this.s.shared ??= {})[claim] = 'over';
    this.tell(this.s.purses[this.current(id)]!.charter.members.map(m => m.did), { t: 'bought', purse: id, deal });
  }

  // ---------- the assembly (ADR 0130) ----------
  /** Propose to all members: a decision in words, or new rules and members, in force at once when adopted. Our vote is for it. */
  async motion(id: string, about: PurseMotionText, o: { charter?: PurseCharter; until?: Date; ref?: string } = {}): Promise<string> {
    const p = this.get(id), close_at = (o.until ?? new Date(Date.now() + MOTION_MS)).getTime();
    if (!isAssembly(p.charter.change)) throw new Error('this purse has no assembly: its rules are changed by those named in them');
    const charter = o.charter ? this.nextCharter(p, o.charter) : undefined;
    // somebody goes: they know the common secret, so the money has to move to a purse with another one
    const all = p.charter.members.map(m => m.did), stay = charter ? all.filter(d => charter.members.some(m => m.did === d)) : all, about1 = { note: hashId(about as unknown as Json), close_at };
    let move: { purse: string; secret: string } | undefined, base = '';
    if (charter && stay.length < all.length) {
      if (!stay.includes(this.agent.did)) throw new Error('this is proposed by somebody who stays');
      const secret = crypto.getRandomValues(new Uint8Array(32)), o = await this.net().openPurse(purseTerms(charter));
      if (!o.ok) throw new Error(`the new purse was not opened: ${o.error}`);
      move = { purse: o.purse, secret: toB64u(secret) }; base = Party.purseBase(secret);
    }
    const r = await this.net().openMotion(id, move ? { ...about1, terms: null, move: { purse: move.purse, base } } : { ...about1, terms: charter ? purseTerms(charter) : null });
    if (!r.ok) throw new Error(`the motion was not opened: ${r.error}`);
    (this.s.motions ??= {})[r.motion] = { purse: id, by: this.agent.did, about, ...(charter ? { charter } : {}), ...(move ? { move } : {}), ref: o.ref ?? '', close_at, state: 'open', yes: 0, no: 0, mine: true, adds: this.adds(p, charter) }; this.save();
    const said = { t: 'motion' as const, motion: r.motion, purse: id, about, ...(charter ? { charter } : {}) };
    this.tell(stay, { ...said, ...(move ? { move } : {}) });
    this.tell(all.filter(d => !stay.includes(d)), { ...said, ...(move ? { move: { purse: move.purse } } : {}) });
    this.later(() => this.decided(r.motion));                                // may be adopted by our weight alone
    return r.motion;
  }
  private adds(p: SavedPurse, c?: PurseCharter): string[] { return (c?.rules ?? []).flatMap(r => r.salt && !p.charter.rules.some(x => x.salt === r.salt) ? [r.salt] : []); }
  private nextCharter(p: SavedPurse, c: PurseCharter): PurseCharter {
    const e = charterErrors(c);
    if (e.length) throw new Error(e.join('; '));
    return { ...c, members: c.members.map(m => ({ ...p.charter.members.find(x => x.did === m.did), ...m })), rules: c.rules.map(r => r.max ? { ...r, salt: r.salt ?? this.salt() } : r) };
  }
  private async proposed(from: Did, m: Extract<PurseMessage, { t: 'motion' }>) {
    const p = this.s.purses[m.purse], st = p && await this.net().motion(m.motion);
    if (!p || p.left || !st || this.s.motions?.[m.motion]) return;
    // what is shown to the person is what stands on the network
    if (st.purse !== m.purse || p.charter.members.find(x => x.did === from)?.key !== st.by || st.note !== hashId(m.about as unknown as Json) || (m.charter && charterErrors(m.charter).length) || !(await this.asDescribed(p, st, m))) throw new Error('the motion on the network is not the one described');
    (this.s.motions ??= {})[m.motion] = { purse: m.purse, by: from, about: m.about, ...(m.charter ? { charter: m.charter } : {}), ...(m.move ? { move: m.move } : {}), ref: '', close_at: st.close_at, state: st.state, yes: st.yes, no: st.no, adds: this.adds(p, m.charter) }; this.changed();
    if (st.state !== 'open') return this.decided(m.motion);
    const now = describeCharter(p.charter), next = m.charter ? describeCharter(m.charter) : [], fresh = this.adds(p, m.charter).map(s => m.charter!.rules.find(r => r.salt === s)!.name), names = (c: PurseCharter) => c.members.map(x => x.name);
    this.question({ id: `motion:${m.motion}`, purse: m.purse, from, title: `${p.charter.name}: ${this.name(p, from)} proposes — ${m.about.title}`, msg: m, details: { ...(m.about.text ? { text: m.about.text } : {}), until: new Date(st.close_at).toISOString(),
      ...(m.charter ? { new_rules: next.filter(x => !now.includes(x) || fresh.some(n => x.startsWith(`${n}: `))), rules_gone: now.filter(x => !next.includes(x)), members_come: names(m.charter).filter(x => !names(p.charter).includes(x)), members_go: names(p.charter).filter(x => !names(m.charter!).includes(x)) } : {}), note: 'no answer is not a vote' } as unknown as Json });
    this.later(() => this.decided(m.motion));                                // it may have been decided while we were reading it
  }
  /** The terms behind a motion are those of the charter shown; if somebody goes — of the new purse, and those who stay can really see it. */
  private async asDescribed(p: SavedPurse, st: PurseMotion, m: Extract<PurseMessage, { t: 'motion' }>): Promise<boolean> {
    const goes = !!m.charter && p.charter.members.some(x => !m.charter!.members.some(y => y.did === x.did));
    if (!goes) return !st.move && !m.move && same(st.terms, m.charter ? purseTerms(m.charter) : null);
    const heir = st.move && st.terms === null && m.move?.purse === st.move.purse ? await this.net().purseState(st.move.purse) : null;
    if (!heir || !same({ members: heir.members, rules: heir.rules, change: heir.change }, purseTerms(m.charter!))) return false;
    if (!m.charter!.members.some(x => x.did === this.agent.did)) return true;
    return !!m.move!.secret && Party.purseBase(fromB64u(m.move!.secret)) === st.move!.base;
  }
  /** The network has decided: the question is over, an adopted charter is in force for us too. */
  private async decided(id: string): Promise<void> {
    const mo = this.s.motions?.[id], st = mo && !mo.done ? await this.net().motion(id) : null;
    if (!mo || !st) return;
    Object.assign(mo, { state: st.state, yes: st.yes, no: st.no });
    if (st.state === 'open') return this.changed();
    this.s.questions = this.s.questions.filter(q => q.id !== `motion:${id}`);
    const p = this.s.purses[mo.purse], c = mo.charter;
    if (st.state === 'adopted' && c && p && !p.left && mo.move) await this.moved(mo, p, c);
    else if (st.state === 'adopted' && c && p && !p.left) {
      const { members, rules, change } = (await this.net().purseState(mo.purse))!, before = p.charter;
      if (same({ members, rules, change }, purseTerms(c))) {
        p.charter = c;
        const come = c.members.filter(m => !before.members.some(x => x.did === m.did)).map(m => m.did);
        if (mo.by === this.agent.did && come.length) this.tell(come, { t: 'ready', ref: mo.ref, purse: mo.purse, charter: c, secret: this.net().purseSecret(mo.purse), entries: p.entries, seen: this.verified(mo.purse).map(x => x.cms[0]!) });
      }
    }
    mo.done = true; this.changed();
  }
  /** The purse has been replaced: whoever stays goes on in the new one, whoever goes has nothing here any more. */
  private async moved(mo: SavedMotion, p: SavedPurse, c: PurseCharter): Promise<void> {
    const { purse, secret } = mo.move!;
    if (!c.members.some(m => m.did === this.agent.did)) { p.left = true; return; }
    if (p.successor) return;
    const book = this.carried(mo.purse);
    await this.net().joinPurse(purse, fromB64u(secret!), p.ref);
    this.s.purses[purse] = { ref: p.ref, charter: c, ...book };
    p.successor = purse;
    this.s.questions = this.s.questions.filter(q => q.purse !== mo.purse);
    const come = c.members.filter(m => !p.charter.members.some(x => x.did === m.did)).map(m => m.did);
    if (mo.by === this.agent.did && come.length) this.tell(come, { t: 'ready', ref: mo.ref, purse, charter: c, secret: secret!, entries: book.entries, seen: Object.keys(book.seen) });
    this.changed(); void this.emptying(mo.purse); void this.budgeting(purse);
  }
  motions(id: string): MotionView[] {
    const c = this.s.purses[id]?.charter, all = c && isAssembly(c.change) ? Object.values(c.change.weights).reduce((s, x) => s + x, 0) : 0, part = (x: number) => all ? `${+(x * 100 / all).toFixed(2)}%` : '';
    return Object.entries(this.s.motions ?? {}).filter(([, m]) => this.current(m.purse) === id).map(([k, m]) => ({ id: k, ...m.about, by: m.by, close_at: new Date(m.close_at).toISOString(), state: m.state, yes: part(m.yes), no: part(m.no), mine: m.mine ?? null, ...(m.charter ? { rules: describeCharter(m.charter) } : {}) }));
  }

  // ---------- budgets (ADR 0129) ----------
  private consent(ref: string, c: PurseCharter) { if (c.budget) (this.s.budgets ??= {})[ref] = { name: c.name, plan: c.budget, voted: this.s.budgets?.[ref]?.voted ?? {} }; }
  /** The terms of a budget out of this purse for a new charter. rule — whose votes in the new purse send the rest back. */
  budgetFrom(id: string, amount: PurseMoney, o: { rule: string; period: PurseBudget['period']; from?: Date; ends?: Date }): PurseBudget {
    return { parent: id, pay_to: this.address(id) as unknown as Json, amount, from: (o.from ?? new Date()).toISOString(), period: o.period, rule: o.rule, ...(o.ends ? { ends: o.ends.toISOString() } : {}) };
  }
  /** Budgets we have agreed to vote for. */
  budgets(): { ref: string; name: string; plan: string }[] { return Object.entries(this.s.budgets ?? {}).map(([ref, b]) => ({ ref, name: b.name, plan: describeBudget(b.plan) })); }
  /** Take our consent back: the next part needs the person again. */
  withdrawBudget(ref: string) { delete this.s.budgets?.[ref]; this.changed(); }
  /** The budget is over now: the rest goes back, and so does everything that comes later. By the votes that change the rules. */
  async endBudget(id: string): Promise<void> {
    const c = this.charter(id);
    if (!c.budget) throw new Error('this purse has no budget');
    await this.change(id, { ...c, budget: { ...c.budget, ends: new Date().toISOString() } });
  }
  /** The same payment whoever sends it: the network accepts one of them. */
  private partRho(...x: Json[]): string { return '0x00' + hashId({ purse_budget: x }).replace(/^.*:/, '').slice(0, 62); }
  private current(id: string): string { let x = id; for (let p; (p = this.s.purses[x]) && p.successor; ) x = p.successor; return x; }
  private filled(p: SavedPurse, now: number): number { const k = budgetRound(p.charter.budget!, now + SKEW_MS).k; return Math.max(-1, ...p.entries.filter(e => e.round !== undefined && (e.round <= k || k < 0)).map(e => e.round!)); }

  /** Is this the part of a budget our person has agreed to? What does not match its own description is refused. */
  private agreedPart(p: SavedPurse, a: PurseAsk): boolean {
    const b = a.budget!, pay = a.acts[0]?.pay as unknown as PayOpening | undefined, r = budgetRound(b.plan, Date.now() + SKEW_MS), was = budgetRound(b.plan, Date.now() - SKEW_MS).k;
    if (a.acts.length !== 1 || !pay || this.current(b.plan.parent) !== a.purse || pay.value !== b.plan.amount.amount || pay.currency !== b.plan.amount.currency || !r.ended && b.round > r.k || b.round < was || !(b.round >= 0)
      || pay.rho !== this.partRho(this.net().purseSecret(a.purse), b.ref, b.round)) throw new Error('the payment is not the part of the budget described');
    const c = this.s.budgets?.[b.ref], ours = Object.entries(this.s.purses).find(([, x]) => x.ref === b.ref && !x.successor && !x.left);
    if (ours && this.address(ours[0]).owner !== pay.to.owner) throw new Error('the budget goes to another purse');
    if (!c || !samePlan(c.plan, b.plan) || !(ours || c.to === pay.to.owner)) return false;
    const cm = payCm(pay);
    if (c.voted[b.round] && c.voted[b.round] !== cm && !ours) throw new Error('this part of the budget has already been voted for');
    c.voted = { [b.round]: cm }; this.save();
    return true;
  }
  /** The rest of a budget goes back to the purse it came from, when the period is over: agreed to in the charter. */
  private returnDue(p: SavedPurse, a: PurseAsk): boolean {
    const b = p.charter.budget, to = (b?.pay_to as unknown as ShieldedAddress | undefined)?.owner;
    if (!b || !a.acts.every(x => (x.pay as unknown as PayOpening | undefined)?.to.owner === to)) return false;
    const r = budgetRound(b, Date.now() + SKEW_MS);
    return r.ended || r.k > this.filled(p, Date.now());
  }
  private async returnRest(id: string, value: number, currency: string): Promise<void> {
    const p = this.get(id), b = p.charter.budget!, rule = p.charter.rules.findIndex(r => r.name === b.rule), net = this.net(), st = (await net.purseState(id))!, title = 'what is left of the budget';
    const rho = this.partRho(net.purseSecret(id), 'back', st.spent), to = b.pay_to as unknown as ShieldedAddress;
    const r = await net.purseWallet(id).send(to, value, currency, { rule, limit: null, rho, ask: async (act, seen) => (await this.voting(this.collect({ purse: id, kind: 'budget', title, acts: [{ act, n: st.n, pay: seen.pay as unknown as Json }] }, [purseTerms(p.charter).rules[rule]!])))[0]! });
    if (r.ok) this.record(id, { ...this.entry('paid', title, { amount: value, currency }, [r.cm]), id: `budget:${r.cm}` });
    else if (!(await net.purseState(id))?.paid[r.cm]) throw new Error(`the rest of the budget: ${r.error}`);
  }
  private async fill(id: string, k: number, until: number | null): Promise<void> {
    const p = this.get(id), b = p.charter.budget!, parent = this.current(b.parent), c = this.s.budgets?.[p.ref], net = this.net();
    if (!this.s.purses[parent] || this.s.purses[parent]!.left || !c || !samePlan(c.plan, b)) return;       // somebody else's to send
    const rho = this.partRho(net.purseSecret(parent), p.ref, k), to = this.address(id), cm = payCm({ to, value: b.amount.amount, currency: b.amount.currency, rho }), title = `budget: ${p.charter.name}`;
    if (!(await net.purseState(parent))?.paid[cm]) {
      const call = await this.spending(parent, b.amount, title, undefined, { ask: { ref: p.ref, name: p.charter.name, plan: b, round: k }, until: new Date(until ?? Date.now() + VOTE_MS).toISOString() });
      const r = await net.purseWallet(parent).send(to, b.amount.amount, b.amount.currency, { ...call, rho, ask: (act, seen) => this.voting(call.ask(act, seen)) });
      if (!r.ok && !(await net.purseState(parent))?.paid[cm]) throw new Error(`the budget: ${r.error}`);
    }
    this.record(id, { ...this.entry('put', title, b.amount, [cm]), id: `budget:${cm}`, round: k });
  }
  /** A refusal of people is not repeated until the next period; a lack of money is tried again when some comes. */
  private voting<T>(x: Promise<T>): Promise<T> { return x.catch(e => { throw Object.assign(e as Error, { refused: true }); }); }
  /** Keep the budget of a purse: one trigger at the beginning of every period and at the end; in between, only events. */
  private async budgeting(id: string): Promise<void> {
    if (this.budgeted.has(id) || !this.s.purses[id]?.charter.budget) return;
    this.budgeted.add(id);
    const party = this.net(), gone = () => this.stopped || this.party !== party;
    let refused = '';
    try {
      for (;;) {
        const p = this.s.purses[id], b = p?.charter.budget;
        if (gone() || !p || p.left || p.successor || !b) return;
        const now = Date.now(), r = budgetRound(b, now), last = this.filled(p, now), mine = p.charter.rules.find(x => x.name === b.rule)!.of.indexOf(this.agent.did), key = `${r.ended}:${r.k}`;
        const due = r.start + (last < 0 && !r.ended ? 0 : mine * this.stagger_ms), at = now < due ? due : r.next;
        const seen = this.budgetKey(id, b);
        let again: number | null = null;
        if (mine >= 0 && now >= due && key !== refused) try {
          await party.purseWallet(id).flush();
          const rest = this.balance(id, b.amount.currency);
          if (rest > 0 && (r.ended || (last >= 0 && r.k > last))) await this.returnRest(id, rest, b.amount.currency);
          if (!r.ended && r.k > last) await this.fill(id, r.k, r.next);
        } catch (e) {
          if (gone()) return;
          if ((e as { refused?: true }).refused) refused = key;
          // the limit of operations has a known end: the next minute
          else if (/operation limit/.test((e as Error).message)) again = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
          console.error(`purse "${p.charter.name}": ${(e as Error).message}`);
        }
        await this.budgetEvent(id, b, seen, again !== null ? Math.min(again, at ?? Infinity) : at, gone);
      }
    } finally { this.budgeted.delete(id); }
  }
  private budgetKey(id: string, b: PurseBudget): string {
    const p = this.s.purses[id], money = (x: string) => { try { return this.net().purseWallet(x).balances() as unknown as Json; } catch { return null; } };
    return canonicalString({ gone: !p || !!p.left || !!p.successor, plan: (p?.charter.budget ?? null) as unknown as Json, last: Math.max(-1, ...(p?.entries ?? []).map(e => e.round ?? -1)), mine: money(id), parent: money(this.current(b.parent)), agreed: !!this.s.budgets?.[p?.ref ?? ''] });
  }
  private budgetEvent(id: string, b: PurseBudget, seen: string, at: number | null, gone: () => boolean): Promise<void> {
    return new Promise(res => {
      let over = false, stop = () => {};
      const look = () => over || gone() || this.budgetKey(id, b) !== seen, end = () => { if (over) return; over = true; stop(); this.watchers.delete(f); res(); }, f = () => { if (look()) end(); };
      this.watchers.add(f);
      if (at !== null) stop = atTime(at, end, { unref: true });
      for (const x of new Set([id, this.current(b.parent)])) try { void this.net().purseWallet(x).waitUntil(look).then(end); } catch { /* not our purse */ }
      f();
    });
  }

  // ---------- members and rules ----------
  /** New rules or members under the votes of the present charter. New members have to be invited first: use invite. */
  async change(id: string, c: PurseCharter, ref = ''): Promise<void> {
    const p = this.get(id);
    if (isAssembly(p.charter.change)) { await this.motion(id, { title: 'change the members or the rules' }, { charter: c, ref }); return; }
    const next = this.nextCharter(p, c), st = await this.net().purseState(id);
    if (p.charter.members.some(m => !next.members.some(x => x.did === m.did))) throw new Error('a member is removed together with their share: use remove');
    const terms = purseTerms(next);
    const [votes] = await this.collect({ purse: id, kind: 'change', title: 'change the members or the rules', acts: [{ act: purseAct(terms), n: st!.n, charter: next }] }, [this.changers(p.charter)]);
    const r = await this.net().changePurse(id, terms, votes!);
    if (!r.ok) throw new Error(`the purse was not changed: ${r.error}`);
    p.charter = next; this.consent(p.ref, next); this.changed(); void this.budgeting(id);
    this.tell(next.members.map(m => m.did), { t: 'ready', ref, purse: id, charter: next, secret: this.net().purseSecret(id), entries: p.entries, seen: this.verified(id).map(x => x.cms[0]!) });
  }
  /** Invite someone into an existing purse: when they agree, the members vote. They will see the whole account book. */
  invite(id: string, m: PurseMember, rules?: (c: PurseCharter) => PurseCharter): string {
    const base = this.charter(id), joined: PurseCharter = { ...base, members: [...base.members, { name: m.name, did: m.did, url: m.url }] }, charter = rules ? rules(joined) : joined, e = charterErrors(charter);
    if (e.length) throw new Error(e.join('; '));
    for (const r of charter.rules) if (r.max) r.salt ??= this.salt();
    const ref = rid();
    this.s.forming[ref] = { kind: 'join', purse: id, charter }; this.save();
    this.tell([m.did], { t: 'invite', ref, charter: charterDraft(charter) });
    return ref;
  }
  private changers(c: PurseCharter): { of: Did[]; min: number } { const x = purseTerms(c).change; if (!('of' in x)) throw new Error('the members and the rules are changed by the assembly: propose a motion'); return x; }
  /** The last terms of a purse whose money moves on: only whoever could change it, any amount, nothing else. */
  private windUp(from: PurseCharter, to: PurseCharter): PurseTerms {
    const by = this.changers(from), stay = to.members.map(m => from.members.find(x => x.did === m.did)!.key!), of = by.of.filter(k => stay.includes(k)), min = Math.min(by.min, of.length);
    return { members: from.members.filter(m => to.members.some(x => x.did === m.did)).map(m => m.key!), change: { of, min }, rules: [{ of, min, limit: null, per: null }] };
  }
  /** We want to leave: the others vote for our share, the network pays it. */
  leave(id: string) { this.tell(this.get(id).charter.members.map(m => m.did), { t: 'leaving', purse: id }); }
  /**
   * A member leaves with their share: from the block with this change their vote counts for nothing, and the rest of the money moves to a new
   * purse with a new common secret, so they do not see it either. One question to the members about all of it.
   */
  async remove(id: string, did: Did): Promise<string> {
    const p = this.get(id), net = this.net(), leaver = p.charter.members.find(m => m.did === did);
    if (!leaver) throw new Error('no such member');
    this.changers(p.charter);
    if (did === this.agent.did) throw new Error('to leave, ask the others: leave');
    const next = charterWithout(p.charter, did), e = charterErrors(next);
    if (e.length) throw new Error(`without ${leaver.name} the rules do not work, change them first: ${e.join('; ')}`);
    const secret = crypto.getRandomValues(new Uint8Array(32)), st = (await net.purseState(id))!;
    const shares = await this.shares(id, did), book = this.carried(id);
    const fresh = await this.open(next, secret, p.ref, book), to = this.address(fresh);
    if (p.successor) { delete this.s.purses[fresh]; this.changed(); throw new Error('another member has just done it'); }
    p.successor = fresh; this.changed();
    const wind = this.windUp(p.charter, next), pays: PayOpening[] = [];
    for (const [currency, all] of Object.entries(net.purseWallet(id).balances())) {
      const share = shares.find(x => x.currency === currency)?.amount ?? 0;
      if (share > 0) pays.push({ to: leaver.pay_to as unknown as ShieldedAddress, value: share, currency, rho: this.salt() });
      if (all - share > 0) pays.push({ to, value: all - share, currency, rho: this.salt() });
    }
    const title = `${leaver.name} leaves${shares.some(x => x.amount) ? ` with ${shares.filter(x => x.amount).map(money).join(', ')}` : ' with nothing'}`;
    const acts: PurseAskAct[] = [{ act: purseAct(wind), n: st.n, charter: next }, ...pays.map(y => ({ act: { act: 'pay', cm: payCm(y) } as unknown as Json, n: st.n + 1, pay: y as unknown as Json }))];
    // another member may have led the same change meanwhile: their new purse stays
    const drop = () => { if (p.successor === fresh) delete p.successor; delete this.s.purses[fresh]; this.changed(); };
    let votes: PurseVote[][];
    try { votes = await this.collect({ purse: id, kind: 'leave', title, acts }, [this.changers(p.charter), ...pays.map(() => wind.rules[0]!)]); }
    catch (e) { drop(); throw e; }
    const undo = (why: string): never => { drop(); throw new Error(`the member was not removed: ${why}`); };
    const total = (cur: string) => pays.filter(y => y.currency === cur).reduce((s, y) => s + y.value, 0);
    if (Object.entries(net.purseWallet(id).balances()).some(([cur, now]) => now < total(cur))) undo('money was spent while the members were voting, ask them again');
    const r = await net.changePurse(id, wind, votes[0]!);
    if (!r.ok) undo(r.error ?? 'the network refused');
    p.winding = pays.map((y, i) => ({ pay: y as unknown as Json, votes: votes[i + 1]! as unknown as Json[] })); p.ours = true; this.changed();
    this.tell(next.members.map(m => m.did), { t: 'ready', ref: '', purse: fresh, charter: next, secret: toB64u(secret), entries: book.entries, replaces: id, winding: p.winding });
    this.tell([did], { t: 'removed', purse: id });
    await this.payOut(id);
    void this.emptying(id); void this.budgeting(fresh);
    return fresh;
  }
  /** Voted payments of a purse wound up that the network has not seen yet. */
  private async unpaid(id: string): Promise<PurseWinding[]> {
    const st = await this.net().purseState(id);
    return (this.s.purses[id]?.winding ?? []).filter(x => !st?.paid[payCm(x.pay as unknown as PayOpening)]);
  }
  /** Finish the voted payments: a repeat is harmless, the network pays each of them once. */
  private async payOut(id: string): Promise<void> {
    const p = this.get(id), net = this.net(), to = this.address(p.successor!);
    const book = (x: PurseWinding) => {
      const y = x.pay as unknown as PayOpening, cm = payCm(y);
      if (p.ours && !p.entries.some(e => e.cms.includes(cm))) this.record(id, this.entry('paid', y.to.owner === to.owner ? 'moved to the new purse' : 'the share of the member who left', { amount: y.value, currency: y.currency }, [cm]));
    };
    const left = await this.unpaid(id);
    for (const x of p.winding ?? []) {
      const y = x.pay as unknown as PayOpening;
      if (left.includes(x)) {
        const r = await net.purseWallet(id).send(y.to, y.value, y.currency, { rule: 0, limit: null, rho: y.rho, ask: async () => x.votes as unknown as PurseVote[] });
        if (!r.ok && (await this.unpaid(id)).includes(x)) throw new Error(`${money({ amount: y.value, currency: y.currency })} is still in the former purse: ${r.error}`);
      }
      book(x);
    }
  }
  /** A purse wound up: whatever comes back to it (a refund of an earlier deal) goes on to the new one the moment it arrives. resumed — also finish what a stop has interrupted. */
  private async emptying(id: string, resumed = false): Promise<void> {
    if (this.emptied.has(id)) return;
    this.emptied.add(id);
    const by = Object.values(this.s.motions ?? {}).some(m => m.purse === id && m.state === 'adopted' && m.move) ? this.s.purses[id]!.successor! : null;
    const party = this.net(), w = party.purseWallet(id), now = () => canonicalString(w.balances() as unknown as Json), gone = () => this.stopped || this.party !== party;
    try {
      for (;;) {
        await w.waitUntil(() => gone() || Object.values(w.balances()).some(v => v > 0));
        if (gone()) return;
        // replaced by the assembly: the network lets the money go only to the new purse, one member is enough; the next one steps in if the first is away
        if (by) { await this.carry(id, by, gone); continue; }
        const before = now();
        try { if (resumed) await this.payOut(id); if (!(await this.unpaid(id)).length) await this.forward(id); }
        catch (e) { if (!gone() && Object.values(w.balances()).some(v => v > 0)) console.error(`purse ${id.slice(0, 16)}: ${(e as Error).message}`); }
        await w.waitUntil(() => gone() || now() !== before);
      }
    } finally { this.emptied.delete(id); }
  }
  private async carry(id: string, by: string, gone: () => boolean): Promise<void> {
    const party = this.net(), w = party.purseWallet(id), empty = () => gone() || !Object.values(w.balances()).some(v => v > 0);
    const wait = (at: number) => new Promise<void>(r => { const stop = atTime(at, () => r(), { unref: true }); void w.waitUntil(empty).then(() => { stop(); r(); }); });
    await party.replacePurse(id, by, false);
    const was = this.s.purses[id]!.charter.members, turn = this.s.purses[by]!.charter.members.filter(m => was.some(x => x.did === m.did)).findIndex(m => m.did === this.agent.did);
    if (turn > 0) await wait(Date.now() + turn * this.stagger_ms);
    if (empty()) return;
    try { await party.replacePurse(id, by, true); }
    catch (e) {
      if (gone()) return;
      console.error(`purse ${id.slice(0, 16)}: ${(e as Error).message}`);
      await wait((Math.floor(Date.now() / 60_000) + 1) * 60_000);            // the limit of operations of a passport is counted by minutes
    }
  }
  /** Money that came back to a purse already wound up (a refund of an earlier deal): on to the new one. The others' agents agree by themselves. */
  async forward(id: string): Promise<void> {
    const p = this.get(id), net = this.net(), w = net.purseWallet(id);
    if (!p.successor) throw new Error('the purse has not moved');
    const st = (await net.purseState(id))!, to = this.address(p.successor);
    for (const [currency, value] of Object.entries(w.balances())) {
      const pay = { amount: value, currency };
      const r = await w.send(to, value, currency, { rule: 0, limit: null, ask: async (act, seen) => (await this.collect({ purse: id, kind: 'forward', title: `move ${money(pay)} to the new purse`, acts: [{ act, n: st.n, pay: seen.pay as unknown as Json }] }, [st.rules[0]!]))[0]! });
      if (!r.ok) throw new Error(`${money(pay)} is still in the former purse: ${r.error}`);
      this.record(id, this.entry('paid', 'moved to the new purse', pay, [r.cm]));
    }
  }
}
const purseAct = (t: PurseTerms): Json => Party.changeAct(t);
export type { PurseState };
