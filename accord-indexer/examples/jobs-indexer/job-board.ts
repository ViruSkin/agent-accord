// Example: a job board (ADR 0126, profile hire/v0) — a job indexer that also keeps cards of people looking for work. A card is anonymous: it is
// placed from a one-time key with a blind token, and the board, having given tokens to people with a passport, cannot tell whose card it is.
// Employers (organizations registered here) search the cards and invite; an invitation is sealed for the card and waits for it here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, answerTokens, isDid, isSealed, readJson, replyTo, statusTag, tokenKey, tokenValid, verifyCredentialBundle, writeJson, type Did, type Envelope, type Json, type MessageHandler, type Sealed, type StreamHandler, type TokenAnswer } from 'accord-core';
import { documentRevocation, revokes, type Party } from '../../../accord-chain/src/index.ts';
import type { Indexer } from '../../src/index.ts';
import { MT_JOBS as MT, RT_JOB_RULES, RT_VACANCY, cardChallenge, cardMatches, checkShown, signedCardErrors, type CardQuery, type JobRules, type SignedCard } from '../../../accord-agent/examples/hire/profile.ts';

export interface JobBoardOptions {
  /** Tokens are given once a period; cards — how many cards a person may have in it. */
  period_ms: number; cards: number; card_ms: number; invites_per_day: number;
  /** The secret the token keys are derived from. */
  seed: Uint8Array;
}
interface Placed { card: SignedCard; /** taken down by the board: why */ down?: string }
interface StoredInvite { id: string; employer: Did; vacancy: string; at: number; sealed: Sealed }
const DAY = 86_400_000, PAGE = 20;

export class JobBoard {
  private readonly cards: Record<Did, Placed>;
  private readonly invites: Record<Did, StoredInvite[]>;
  /** Per period: what was answered to an anchor (a repeated request gets the same answer) and which tokens are used by which card. */
  private readonly issued: Record<string, Record<string, { asked: string; answer: TokenAnswer }>>;
  private readonly used: Record<string, Record<string, Did>>;
  private rules: JobRules[];
  private opening: Promise<JobRules> | null = null;
  private readonly inboxes = new Map<Did, Set<(type: string, body: Json) => void>>();
  private readonly watchers = new Set<{ q: CardQuery; employer: Did; send: (c: SignedCard) => void }>();

  constructor(readonly ix: Indexer, readonly party: Party, readonly o: JobBoardOptions) {
    this.cards = this.read('cards', {}); this.invites = this.read('invites', {}); this.issued = this.read('issued', {}); this.used = this.read('used', {}); this.rules = this.read('rules', []);
    // a document shown on a card is revoked — the card is taken down at once and the person learns why
    this.party.client.on(e => {
      if (e.kind !== 'document' || e.state !== 'revoked') return;
      for (const [did, p] of Object.entries(this.cards) as [Did, Placed][]) for (const d of p.card.documents) {
        const doc = d.presentation.document;
        void revokes(this.party.client, e, doc).then(yes => { if (yes && this.cards[did] === p && !p.down) this.takeDown(did, `${doc.type} is revoked`); });
      }
    });
  }
  private read<T>(name: string, none: T): T { return readJson<T>(join(this.ix.dir, `job-${name}.json`), none); }
  private write(name: 'cards' | 'invites' | 'issued' | 'used' | 'rules') { writeJson(join(this.ix.dir, `job-${name}.json`), this[name]); }
  private key(period: number) { return tokenKey(this.o.seed, `jobs/${period}`); }

  /** The rules of the current period; the first request of a period publishes them in the board's journal, once. */
  async current(): Promise<JobRules> {
    const n = Math.floor(Date.now() / this.o.period_ms), have = this.rules.find(r => r.period === n);
    if (have) return have;
    return this.opening ??= (async () => {
      try {
        const r: JobRules = { period: n, from: new Date(n * this.o.period_ms).toISOString(), until: new Date((n + 1) * this.o.period_ms).toISOString(), key: this.key(n).public, cards: this.o.cards, card_ms: this.o.card_ms, invites_per_day: this.o.invites_per_day };
        // published already, but we stopped before saving it
        const old = (await this.ix.log.list()).find(x => x.type === RT_JOB_RULES && (x.body as unknown as JobRules).period === n);
        if (!old) await this.ix.log.append({ type: RT_JOB_RULES, body: r as unknown as Json });
        const now = (old?.body as unknown as JobRules | undefined) ?? r;
        this.rules = [...this.rules.filter(x => x.period >= n - 1), now]; this.write('rules');
        // a token of the last period still works, of an earlier one — no longer
        for (const m of [this.issued, this.used]) for (const p of Object.keys(m)) if (Number(p) < n - 1) delete m[p];
        this.write('issued'); this.write('used');
        return now;
      } finally { this.opening = null; }
    })();
  }

  private live(): SignedCard[] { const now = Date.now(); return Object.values(this.cards).filter(p => !p.down && Date.parse(p.card.until) > now).map(p => p.card).sort((a, b) => b.at.localeCompare(a.at) || a.by.localeCompare(b.by)); }
  private takeDown(did: Did, reason: string) {
    const p = this.cards[did];
    if (!p) return;
    p.down = reason; this.write('cards');
    for (const send of this.inboxes.get(did) ?? []) send(MT.down, { reason });
  }
  /** Only an organization registered here with a valid passport sees cards and invites. */
  private employer(did: Did) {
    const p = this.ix.participant(did);
    if (!p || p.diverged || p.claims.organization !== true || !p.credential || p.credential.revoked || Date.parse(p.credential.expires_at) <= Date.now()) throw new AccordError('forbidden', 'only an organization registered at this board sees cards');
    return p;
  }

  private async tokens(env: Envelope) {
    const b = (env.body ?? {}) as { passport?: unknown; blinded?: unknown };
    const c = verifyCredentialBundle(b.passport, env.from, await this.ix.trustView());
    if (!c.ok || c.claims.human !== true || typeof c.claims.anchor !== 'string') throw new AccordError('forbidden', 'a personal passport with an anchor is required');
    const r = await this.current(), asked = JSON.stringify(b.blinded);
    if (!Array.isArray(b.blinded) || b.blinded.length !== r.cards) throw new AccordError('bad_request', `blinded: ${r.cards} elements`);
    const of = this.issued[r.period] ??= {}, had = of[c.claims.anchor];
    if (had && had.asked !== asked) throw new AccordError('conflict', `this person has already received tokens for this period; the next ones — from ${r.until}`);
    let answer = had?.answer;
    if (!answer) {
      try { answer = answerTokens(this.key(r.period), b.blinded as string[]); } catch (e) { throw new AccordError('bad_request', (e as Error).message); }
      of[c.claims.anchor] = { asked, answer }; this.write('issued');
    }
    return { period: r.period, answer };
  }

  private async place(env: Envelope) {
    const b = (env.body ?? {}) as unknown as { card: SignedCard; token?: { period?: unknown; token?: { t: string } } }, c = b.card, r = await this.current();
    const errs = signedCardErrors(c, this.ix.did);
    if (errs.length) throw new AccordError('bad_request', errs.join('; '));
    if (c.by !== env.from) throw new AccordError('forbidden', 'a card is placed by its own key');
    if (Date.parse(c.until) > Date.now() + r.card_ms + 60_000) throw new AccordError('bad_request', `a card lives for at most ${r.card_ms} ms`);
    const view = await this.ix.trustView();
    for (const d of c.documents) {
      const x = await checkShown(d, { requester: this.ix.did, challenge: cardChallenge(c.by), view, maxAgeMs: Infinity, revoked: async doc => !!await documentRevocation(this.party.client, doc) });
      if (!x.ok) throw new AccordError('forbidden', x.why);
    }
    // from here on without waiting: two placements with one token cannot both pass
    const prev = this.cards[c.by];
    if (prev && Date.parse(c.at) <= Date.parse(prev.card.at)) throw new AccordError('conflict', 'a newer card is already here');
    if (!prev || Date.parse(c.until) > Date.parse(prev.card.until)) {
      const period = Number(b.token?.period), t = b.token?.token;
      if ((period !== r.period && period !== r.period - 1) || !tokenValid(this.key(period), t)) throw new AccordError('forbidden', 'a token of the board is required for a new card or a longer term');
      const used = this.used[period] ??= {};
      if (used[t.t]) throw new AccordError('conflict', 'this token has already been used');
      used[t.t] = c.by; this.write('used');
    }
    for (const [did, p] of Object.entries(this.cards) as [Did, Placed][]) if (Date.parse(p.card.until) <= Date.now()) { delete this.cards[did]; delete this.invites[did]; }
    this.cards[c.by] = { card: c }; this.write('cards'); this.write('invites');
    for (const w of this.watchers) if (cardMatches(w.q, c)) w.send(c);
    return { until: c.until };
  }

  private invite(env: Envelope) {
    const p = this.employer(env.from), b = (env.body ?? {}) as { card?: unknown; vacancy?: unknown; sealed?: unknown };
    if (!isDid(b.card) || typeof b.vacancy !== 'string' || !isSealed(b.sealed) || JSON.stringify(b.sealed).length > 100_000) throw new AccordError('bad_request', '{ card, vacancy, sealed }');
    if (!this.live().some(c => c.by === b.card)) throw new AccordError('not_found', 'this card is no longer here');
    // no invitations "to talk about something": there is a published vacancy behind each
    const v = this.ix.current(p.did).find(c => c.record.type === RT_VACANCY && (c.record.body as { code?: string }).code === b.vacancy);
    if (!v || (v.record.body as { status?: string }).status !== 'active') throw new AccordError('not_found', 'there is no such open vacancy of yours in the catalog');
    const all = Object.values(this.invites).flat().filter(i => i.employer === env.from);
    if (this.invites[b.card]?.some(i => i.employer === env.from && i.vacancy === b.vacancy)) throw new AccordError('conflict', 'this person is already invited to this vacancy');
    if (all.filter(i => i.at > Date.now() - DAY).length >= this.o.invites_per_day) throw new AccordError('rate_limited', `at most ${this.o.invites_per_day} invitations a day`);
    const i: StoredInvite = { id: crypto.randomUUID(), employer: env.from, vacancy: b.vacancy, at: Date.now(), sealed: b.sealed };
    (this.invites[b.card] ??= []).push(i); this.write('invites');
    for (const send of this.inboxes.get(b.card) ?? []) send(MT.invited, { id: i.id, sealed: i.sealed } as unknown as Json);
    return { id: i.id };
  }

  handlers(): Record<string, MessageHandler> {
    const reply = (type: string, f: (env: Envelope) => unknown): MessageHandler => async env => replyTo(this.ix.keys, env, { type, body: await f(env) as Json });
    return {
      [MT.rules]: reply(MT.rules, () => this.current()),
      [MT.tokens]: reply(MT.tokens, env => this.tokens(env)),
      [MT.place]: reply(MT.place, env => this.place(env)),
      [MT.withdraw]: reply(MT.withdraw, env => { delete this.cards[env.from]; delete this.invites[env.from]; this.write('cards'); this.write('invites'); return { withdrawn: true }; }),
      [MT.find]: reply(MT.found, env => {
        this.employer(env.from);
        const b = (env.body ?? {}) as { query?: CardQuery; skip?: number }, all = this.live().filter(c => cardMatches(b.query ?? {}, c)), skip = Number.isSafeInteger(b.skip) && b.skip! > 0 ? b.skip! : 0;
        return { total: all.length, cards: all.slice(skip, skip + PAGE) };
      }),
      [MT.invite]: reply(MT.invite, env => this.invite(env)),
    };
  }
  streams(): Record<string, StreamHandler> {
    return {
      // the card's own inbox: what is waiting — at once, new — at the moment it arrives
      [MT.inbox]: (env, send) => {
        const set = this.inboxes.get(env.from) ?? new Set<(type: string, body: Json) => void>();
        this.inboxes.set(env.from, set); set.add(send);
        send(MT.ready, {});
        for (const i of this.invites[env.from] ?? []) send(MT.invited, { id: i.id, sealed: i.sealed } as unknown as Json);
        const down = this.cards[env.from]?.down;
        if (down) send(MT.down, { reason: down });
        return () => { set.delete(send); if (!set.size) this.inboxes.delete(env.from); };
      },
      [MT.watch]: (env, send) => {
        this.employer(env.from);
        const w = { q: ((env.body ?? {}) as { query?: CardQuery }).query ?? {}, employer: env.from, send: (card: SignedCard) => { try { this.employer(env.from); } catch { return; } send(MT.match, { card } as unknown as Json); } };
        this.watchers.add(w);
        send(MT.ready, {});
        return () => { this.watchers.delete(w); };
      },
    };
  }
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { Indexer: I, startServer } = await import('../../src/index.ts');
  const { Party: P } = await import('../../../accord-chain/src/index.ts');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, seed: { type: 'string' } } });
  if (!o.data || !o.chain?.includes('=') || !o['chain-id'] || !o.seed) { console.error('required: --data <indexer folder> --chain <network did>=<node url> --chain-id <network name> --seed <file with 32 secret bytes>'); process.exit(2); }
  const ix = await I.open(o.data);
  const party = await P.open({ dir: join(o.data, 'chain'), keys: ix.keys, url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const board = new JobBoard(ix, party, { period_ms: 30 * DAY, cards: 3, card_ms: 30 * DAY, invites_per_day: 100, seed: new Uint8Array(readFileSync(o.seed)) });
  const s = await startServer(ix, Number(o.port ?? 7380), o.host ?? '127.0.0.1', { extra: board.handlers(), streams: board.streams() });
  console.log(`job board (${ix.did}) is listening on http://${s.hostname}:${s.port}`);
}
