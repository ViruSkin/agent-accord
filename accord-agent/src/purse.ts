// Joint purses (spec 01 §Joint purse, ADR 0127): the member's side. Several agents agree on a charter, put money together and spend it by
// the charter's rules; the network counts the votes. Here: inviting, voting, the common account book, joining and leaving. A
// member who is offline gets everything on connecting: messages wait at whoever sent them and leave on the member's hello.
import { join } from 'node:path';
import { AccordError, HttpChannel, atTime, canonicalString, charterDraft, charterErrors, charterWithout, chooseSpending, createEnvelope, fromB64u, hashId, isDid, isSealed, leavingShare, readJson,
  replyTo, request, seal, toB64u, unseal, verifyAgreement, verifyBytes, writeJson, MT_PURSE, type Agreement, type Channel, type Did, type Json, type MessageHandler, type PurseAsk, type PurseAskAct, type PurseWinding, type PurseCharter,
  type PurseEntry, type PurseMember, type PurseMessage, type PurseMoney } from 'accord-core';
import { Party, Wallet, payCm, purseLimitCm, purseVoteBytes, type LineOpening, type PayOpening, type PlanPublic, type PurseCall, type PurseLimit, type PurseState, type PurseTerms, type PurseVote, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import type { Agent } from './agent.ts';

interface SavedPurse { ref: string; charter: PurseCharter; entries: PurseEntry[]; /** Contributions we have seen in the purse ourselves. */ seen: Record<string, true>; successor?: string; left?: true;
  /** Voted payments out of a purse wound up; none of its money moves elsewhere before them. */ winding?: PurseWinding[]; /** It was us who wound it up: we write these payments into the book. */ ours?: true }
/** What the person has to decide. */
export interface PurseQuestion { id: string; purse: string | null; from: Did; title: string; details: Json }
interface SavedQuestion extends PurseQuestion { msg: PurseMessage }
interface Outgoing { id: string; to: Did; msg: PurseMessage }
interface Forming { kind: 'open' | 'join'; purse?: string; charter: PurseCharter }
interface Saved {
  url: string | null; urls: Record<string, string>; purses: Record<string, SavedPurse>;
  forming: Record<string, Forming>; /** Invitations we accepted: what exactly we agreed to. */ accepted: Record<string, PurseCharter>;
  questions: SavedQuestion[]; outbox: Outgoing[];
  /** Deals to be paid from a purse. */ deals: Record<string, { purse: string; title: string }>;
  /** Written down before the operation: told to the others when the network has it. key — the deal or the note. */ prepared: Record<string, { purse: string; entry: PurseEntry; openings?: LineOpening[] }>;
}
export interface PurseView { id: string; name: string; members: { name: string; did: Did; put: Record<string, number> }[]; rules: string[]; balances: Record<string, number>; entries: PurseEntry[];
  /** Spendings the network counted that no member has told about. */ unexplained: number; successor: string | null; left: boolean }
type Voted = { ask: PurseAsk; need: { of: Did[]; min: number }[]; got: Map<Did, PurseVote[]>; asked: Set<Did>; done(v: PurseVote[][]): void; fail(e: Error): void; stop(): void };

const rid = () => toB64u(crypto.getRandomValues(new Uint8Array(12)));
const BEFORE = 'before:';
const VOTE_MS = 24 * 3_600_000, MAX_INVITES = 20;
const same = (a: unknown, b: unknown) => canonicalString(a as Json) === canonicalString(b as Json);
const money = (m: PurseMoney) => `${m.amount / 100} ${m.currency}`;
const limitOf = (r: { max?: PurseMoney; salt?: string }): PurseLimit | null => r.max ? { max: r.max.amount, currency: r.max.currency, salt: r.salt! } : null;

/** The charter as the network holds it: voting keys instead of people, the limits hidden. */
export function purseTerms(c: PurseCharter): PurseTerms {
  const key = (d: Did) => { const k = c.members.find(m => m.did === d)?.key; if (!k) throw new Error('not every member has given a key'); return k; };
  return { members: c.members.map(m => key(m.did)), change: { of: c.change.of.map(key), min: c.change.votes },
    rules: c.rules.map(r => ({ of: r.of.map(key), min: r.votes, limit: r.max ? purseLimitCm(limitOf(r)) : null, per: r.per ?? null })) };
}
export function describeCharter(c: PurseCharter): string[] {
  const names = (of: Did[]) => of.map(d => c.members.find(m => m.did === d)?.name ?? '?').join(', ');
  const who = (x: { of: Did[]; votes: number }) => x.votes === x.of.length ? (x.of.length === 1 ? names(x.of) : `together: ${names(x.of)}`) : `any ${x.votes} of: ${names(x.of)}`;
  return [...c.rules.map(r => `${r.name}: ${who(r)}${r.max ? `, up to ${money(r.max)} at once` : ', any amount'}${r.per ? `, at most ${r.per.count} times in ${Math.round(r.per.ms / 3_600_000)} h` : ''}`),
    `change of members and rules — ${who(c.change)}`, `a member who leaves takes ${{ contributed: 'a part in proportion to what they put in', equal: 'an equal part', none: 'nothing' }[c.share]}`];
}

export class Purses {
  private s: Saved;
  private party: Party | null = null;
  private asks = new Map<string, Voted>();
  private listeners = new Set<(q: PurseQuestion) => void>();
  private watchers = new Set<() => void>();
  private flushing = new Set<Did>();
  private emptied = new Set<string>();
  /** Messages are handled one at a time: what one of them opens, the next one already needs. */
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly agent: Agent, private readonly channel: (url: string) => Channel = u => new HttpChannel(u)) {
    this.s = readJson<Saved>(this.file, { url: null, urls: {}, purses: {}, forming: {}, accepted: {}, questions: [], outbox: [], deals: {}, prepared: {} });
  }
  private get file() { return join(this.agent.dir, 'purses.json'); }
  private save() { writeJson(this.file, this.s); }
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
    party.purseFor = async o => { const d = this.s.deals[o.escrow]; return d ? { id: d.purse, call: await this.spending(d.purse, { amount: o.amount, currency: o.currency }, d.title, o.escrow) } : null; };
    party.on(e => { if (e.kind === 'closed') closed(e.escrow, e.change.closure); });
    party.client.on(e => {
      if (e.kind !== 'purse' || !this.s.purses[e.purse as string]) return;
      if (e.change === 'spent') for (const k of [e.escrow as string | null, ...(e.cms as string[])]) if (k && this.s.prepared[k]) this.tellSpent(k);
      this.changed();
    });
    for (const p of Object.values(this.s.purses)) for (const e of p.entries) if (e.escrow && !e.outcome) { const c = party.deal(e.escrow)?.closed ? party.deal(e.escrow)!.closure : party.missedClosure(e.escrow); if (c) closed(e.escrow, c); }
    for (const [id, x] of Object.entries(this.s.purses)) if (x.successor && !x.left) void this.emptying(id, true);
    // stopped between the operation and telling about it
    for (const [k, x] of Object.entries(this.s.prepared)) if (x.entry.escrow && party.deal(x.entry.escrow)) this.tellSpent(k);
  }
  /** Reachable at this address: tell the members, send what was waiting. */
  online(url: string) {
    this.s.url = url; this.save();
    for (const d of new Set(Object.values(this.s.purses).filter(p => !p.left).flatMap(p => p.charter.members.map(m => m.did)))) if (d !== this.agent.did) this.tell([d], { t: 'hello', url });
    for (const d of new Set(this.s.outbox.map(o => o.to))) void this.flush(d);
  }
  stop() { this.stopped = true; for (const a of [...this.asks.values()]) a.fail(new Error('the agent has stopped')); this.party = null; }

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
      case 'entry': {
        const p = this.s.purses[m.purse], e = m.entry;
        if (!p || e?.by !== from || !p.charter.members.some(x => x.did === from) || p.entries.some(x => x.id === e.id)) return;
        const { deal: _claimed, ...said } = e;
        p.entries.push(e.escrow ? { ...said, deal: this.shown(m.agreement, e.escrow) } : said);
        if (e.escrow && Array.isArray(m.openings)) this.net().knowOpenings(e.escrow, m.openings as unknown as LineOpening[]);
        return this.changed();
      }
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
  /** The person's answer. A repeat does nothing. */
  async answer(id: string, ok: boolean): Promise<void> {
    const q = this.s.questions.find(x => x.id === id);
    if (!q) return;
    this.net();
    this.s.questions = this.s.questions.filter(x => x !== q); this.changed();
    const m = q.msg;
    if (m.t === 'invite') {
      if (!ok) return this.tell([q.from], { t: 'decline', ref: m.ref });
      this.s.accepted[m.ref] = m.charter; this.save();
      this.tell([q.from], { t: 'accept', ref: m.ref, key: this.net().purseKey(m.ref), pay_to: this.agent.payTo() as unknown as Json });
    } else if (m.t === 'ask') this.tell([q.from], ok ? this.voteFor(m.ask) : { t: 'vote', ask: m.ask.id, votes: null, reason: 'declined' });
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
    this.s.forming[ref] = { kind: 'open', charter }; this.s.accepted[ref] = charterDraft(c); this.save();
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
    delete this.s.forming[ref]; this.changed();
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
    if (mine) { mine.charter = m.charter; return this.changed(); }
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
  }
  /** Wait until the state of our purses is such (on events; for programs and tests). */
  until<T>(look: () => T | null | undefined | false): Promise<T> {
    return new Promise(res => { const f = () => { const x = look(); if (x) { this.watchers.delete(f); res(x); } }; this.watchers.add(f); f(); });
  }

  // ---------- the state of a purse ----------
  ids(): string[] { return Object.entries(this.s.purses).filter(([, p]) => !p.left && !p.successor).map(([id]) => id); }
  charter(id: string): PurseCharter { return structuredClone(this.get(id).charter); }
  balance(id: string, currency: string): number { return this.net().purseWallet(id).balances()[currency] ?? 0; }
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
    for (const e of this.verified(id)) { const x = out[e.by] ??= {}; x[e.currency] = (x[e.currency] ?? 0) + e.amount; }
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
      unexplained: Math.max(0, (st?.spent ?? 0) - told), successor: p.successor ?? null, left: !!p.left };
  }

  // ---------- money ----------
  private record(id: string, entry: PurseEntry, openings?: LineOpening[]) {
    const p = this.s.purses[id]!;
    const agreement = entry.escrow ? this.agent.deals.agreement(entry.escrow as never) : null;
    p.entries.push(agreement ? { ...entry, deal: this.dealOf(agreement as unknown as Json, { escrow: entry.escrow! }, []) } : entry); this.changed();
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
  /** Pay this deal from the purse: everything locked in it from now on (the payment, a deposit) goes by the purse's rules. */
  use(id: string, escrow: string, title: string) { this.get(id); this.s.deals[escrow] = { purse: id, title }; this.save(); }
  /** Pay to an address, usually a member's: money taken out of the purse. */
  async pay(id: string, to: ShieldedAddress, m: PurseMoney, title: string) { return this.net().purseWallet(id).send(to, m.amount, m.currency, await this.spending(id, m, title)); }
  /** The address of a member, as they gave it on joining. */
  memberAddress(id: string, did: Did): ShieldedAddress { const a = this.get(id).charter.members.find(m => m.did === did)?.pay_to; if (!a) throw new Error('no such member'); return a as unknown as ShieldedAddress; }

  private async spending(id: string, m: PurseMoney, title: string, escrow?: string): Promise<PurseCall> {
    const p = this.get(id), st = await this.net().purseState(id);
    if (!st) throw new Error('the network does not know this purse');
    if (p.successor) throw new Error('the purse has moved: use the new one');
    const have = this.balance(id, m.currency);
    if (have < m.amount) throw new Error(`in the purse: ${money({ amount: have, currency: m.currency })}, needed: ${money(m)}`);
    const free = (i: number) => { const per = p.charter.rules[i]!.per; return !per || (st.used[String(i)] ?? []).filter(t => t > Date.now() - per.ms).length < per.count; };
    const c = chooseSpending(p.charter, this.agent.did, m, free);
    if (!c) throw new Error('no rule of the purse allows this now');
    const rule = p.charter.rules[c.rule]!, need = purseTerms(p.charter).rules[c.rule]!;
    return { rule: c.rule, limit: limitOf(rule), ask: async (act, seen) => {
      const agreement = escrow ? this.agent.deals.agreement(escrow as never) : null;
      const [votes] = await this.collect({ purse: id, kind: escrow ? 'spend' : 'pay', title: `${title} — ${money(m)}`, ...(agreement ? { agreement: agreement as unknown as Json } : {}),
        acts: [{ act, n: st.n, ...(seen.lines ? { lines: seen.lines as unknown as Json } : {}), ...(seen.pay ? { pay: seen.pay as unknown as Json } : {}) }] }, [need]);
      const cms = seen.lines ? seen.lines.map(l => l.cm) : [payCm(seen.pay!)];
      this.s.prepared[escrow ?? cms[0]!] = { purse: id, entry: this.entry(escrow ? 'spent' : 'paid', title, m, cms, escrow), ...(seen.lines ? { openings: seen.lines } : {}) }; this.save();
      return votes!;
    } };
  }

  // ---------- votes ----------
  private voteFor(a: PurseAsk): Extract<PurseMessage, { t: 'vote' }> { return { t: 'vote', ask: a.id, votes: a.acts.map(x => this.net().purseVote(a.purse, x.n, x.act)) as unknown as Json[] }; }
  /** Ask the members until every act has the votes it needs; ours comes first. */
  private collect(o: Omit<PurseAsk, 'id' | 'until'>, need: { of: Did[]; min: number }[]): Promise<PurseVote[][]> {
    const p = this.get(o.purse), ask: PurseAsk = { ...o, id: rid(), until: new Date(Date.now() + VOTE_MS).toISOString() };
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
        out.push({ lock: money({ amount: lines.reduce((s, l) => s + l.cap, 0), currency: lines[0]!.currency }), ...this.dealOf(a.agreement, act, lines) });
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
  private dealOf(raw: Json | undefined, act: { escrow?: string; terms?: string }, lines: LineOpening[]): Record<string, Json> {
    if (!raw) return { deal: 'no agreement was shown: only the words of the one who asks' };
    const v = verifyAgreement(raw as unknown as Agreement);
    if (!v.ok || !v.complete || v.id !== act.escrow) throw new Error('the agreement shown is not of this deal');
    const pay = (v.offer.terms as { payment?: { plan: PlanPublic; keys: Record<string, Did>; pay_to?: Record<string, ShieldedAddress> } } | null)?.payment;
    if (!pay || (act.terms && hashId({ plan: pay.plan, keys: pay.keys } as unknown as Json) !== act.terms)) throw new Error('the agreement has another payment plan');
    if (act.terms && lines.some(l => { const to = pay.pay_to?.[pay.plan.payouts[l.index]?.to ?? '']; return to && to.owner !== l.recipient.owner; })) throw new Error('the money does not go to the parties of the agreement');
    return { deal: v.offer.profile, parties: Object.fromEntries(Object.entries(v.offer.roles)) as unknown as Json,
      ...(v.offer.principals ? { in_the_name_of: Object.fromEntries(Object.entries(v.offer.principals).map(([role, x]) => [role, x.principal])) as unknown as Json } : {}) };
  }
  /** For the account book: an agreement that does not check is as good as none. */
  private shown(raw: Json | undefined, escrow: string): Json { try { return this.dealOf(raw, { escrow }, []); } catch (e) { return { deal: (e as Error).message }; } }
  private async asked(from: Did, m: Extract<PurseMessage, { t: 'ask' }>) {
    const a = m.ask, p = this.get(a?.purse);
    if (!p.charter.members.some(x => x.did === from) || !Array.isArray(a.acts) || !a.acts.length) throw new AccordError('forbidden', 'the question is not from a member');
    if (!(Date.parse(a.until) > Date.now())) return;
    const acts = await this.explain(p, a);
    // money that came back to a purse already wound up follows the rest: nothing to decide
    if (p.successor && !(await this.unpaid(a.purse)).length && a.acts.every(x => (x.pay as unknown as PayOpening | undefined)?.to.owner === this.address(p.successor!).owner)) return this.tell([from], this.voteFor(a));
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

  // ---------- members and rules ----------
  /** New rules or members under the votes of the present charter. New members have to be invited first: use invite. */
  async change(id: string, c: PurseCharter, ref = ''): Promise<void> {
    const p = this.get(id), e = charterErrors(c), st = await this.net().purseState(id);
    if (e.length) throw new Error(e.join('; '));
    const next: PurseCharter = { ...c, members: c.members.map(m => ({ ...p.charter.members.find(x => x.did === m.did), ...m })), rules: c.rules.map(r => r.max ? { ...r, salt: r.salt ?? this.salt() } : r) };
    if (p.charter.members.some(m => !next.members.some(x => x.did === m.did))) throw new Error('a member is removed together with their share: use remove');
    const terms = purseTerms(next);
    const [votes] = await this.collect({ purse: id, kind: 'change', title: 'change the members or the rules', acts: [{ act: purseAct(terms), n: st!.n, charter: next }] }, [purseTerms(p.charter).change]);
    const r = await this.net().changePurse(id, terms, votes!);
    if (!r.ok) throw new Error(`the purse was not changed: ${r.error}`);
    p.charter = next; this.changed();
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
  /** The last terms of a purse whose money moves on: only whoever could change it, any amount, nothing else. */
  private windUp(from: PurseCharter, to: PurseCharter): PurseTerms {
    const of = from.change.of.filter(d => to.members.some(m => m.did === d)).map(d => from.members.find(m => m.did === d)!.key!), min = Math.min(from.change.votes, of.length);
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
    if (did === this.agent.did) throw new Error('to leave, ask the others: leave');
    const next = charterWithout(p.charter, did), e = charterErrors(next);
    if (e.length) throw new Error(`without ${leaver.name} the rules do not work, change them first: ${e.join('; ')}`);
    const secret = crypto.getRandomValues(new Uint8Array(32)), st = (await net.purseState(id))!;
    const shares = await this.shares(id, did), book = this.carried(id);
    const fresh = await this.open(next, secret, p.ref, book), to = this.address(fresh);
    p.successor = fresh; this.changed();
    const wind = this.windUp(p.charter, next), pays: PayOpening[] = [];
    for (const [currency, all] of Object.entries(net.purseWallet(id).balances())) {
      const share = shares.find(x => x.currency === currency)?.amount ?? 0;
      if (share > 0) pays.push({ to: leaver.pay_to as unknown as ShieldedAddress, value: share, currency, rho: this.salt() });
      if (all - share > 0) pays.push({ to, value: all - share, currency, rho: this.salt() });
    }
    const title = `${leaver.name} leaves${shares.some(x => x.amount) ? ` with ${shares.filter(x => x.amount).map(money).join(', ')}` : ' with nothing'}`;
    const acts: PurseAskAct[] = [{ act: purseAct(wind), n: st.n, charter: next }, ...pays.map(y => ({ act: { act: 'pay', cm: payCm(y) } as unknown as Json, n: st.n + 1, pay: y as unknown as Json }))];
    let votes: PurseVote[][];
    try { votes = await this.collect({ purse: id, kind: 'leave', title, acts }, [purseTerms(p.charter).change, ...pays.map(() => wind.rules[0]!)]); }
    catch (e) { delete p.successor; delete this.s.purses[fresh]; this.changed(); throw e; }
    const undo = (why: string): never => { delete p.successor; delete this.s.purses[fresh]; this.changed(); throw new Error(`the member was not removed: ${why}`); };
    const total = (cur: string) => pays.filter(y => y.currency === cur).reduce((s, y) => s + y.value, 0);
    if (Object.entries(net.purseWallet(id).balances()).some(([cur, now]) => now < total(cur))) undo('money was spent while the members were voting, ask them again');
    const r = await net.changePurse(id, wind, votes[0]!);
    if (!r.ok) undo(r.error ?? 'the network refused');
    p.winding = pays.map((y, i) => ({ pay: y as unknown as Json, votes: votes[i + 1]! as unknown as Json[] })); p.ours = true; this.changed();
    this.tell(next.members.map(m => m.did), { t: 'ready', ref: '', purse: fresh, charter: next, secret: toB64u(secret), entries: book.entries, replaces: id, winding: p.winding });
    this.tell([did], { t: 'removed', purse: id });
    await this.payOut(id);
    void this.emptying(id);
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
    const party = this.net(), w = party.purseWallet(id), now = () => canonicalString(w.balances() as unknown as Json), gone = () => this.stopped || this.party !== party;
    try {
      for (;;) {
        await w.waitUntil(() => gone() || Object.values(w.balances()).some(v => v > 0));
        if (gone()) return;
        const before = now();
        try { if (resumed) await this.payOut(id); if (!(await this.unpaid(id)).length) await this.forward(id); }
        catch (e) { if (!gone() && Object.values(w.balances()).some(v => v > 0)) console.error(`purse ${id.slice(0, 16)}: ${(e as Error).message}`); }
        await w.waitUntil(() => gone() || now() !== before);
      }
    } finally { this.emptied.delete(id); }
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
