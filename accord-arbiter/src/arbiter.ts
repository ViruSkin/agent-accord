// Arbiter framework: promises to judge with its quote, takes the cases the network has drawn it for, runs them and issues a ruling
// as a signed fact 'ruling' — the ledger pays out on it at once. spec: 06
// An arbiter is an organization, so it is built on the node framework (accord-node): journal, passport, deals, ledger subscription.
import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  replyTo, AccordError, readJson, writeJson, withFileLock, type Envelope, rolesOf, MT_ARBITER_DISPUTE, MT_ARBITER_EVIDENCE, MT_ARBITER_CASE, MT_ARBITER_WATCH, MT_ARBITER_WHERE, MT_ACCREDITOR_ADDRESS, keepTrying, RULING_EVENT, ARBITER_ROLE,
  tariffFee, tariffErrors, arbiterRequestTotal, type DealTotal, HttpChannel, request, createEnvelope, subscribeStream, type ArbiterTariff,
  ARBITER_SCHEMA, RT_ARBITER_LISTING, schemaId, type ArbiterListing, RESPONDENT_ROLE, verifyAgreement, principalsOf, actsByKey, offerId, ARBITER_PROFILE, type Agreement, type Quote, type Did, type HashId, type Json, type MessageHandler, type StreamHandler, type Cond, type Offer, type ArbiterCase, seal, unseal, isSealed, openParts, openWithKey, revealKey, sealedParts, atTime, reconnectPause, isAppealTimes, type AppealTimes, type Sealed,
} from 'accord-core';
import { MAX_MOVED_QUOTES, MT_MOVED, CLAIM_PAYOUT, MT_CLAIM, Wallet, checkClaim, isClaim, type Claim, type ClaimTerms, type LineOpening, factBy, seatOf, type DealEvent, type PlanPublic, type ShieldedAddress } from '../../accord-chain/src/index.ts';

/** Payment in the agreement: shielded escrow of the Accord Network (a plan without amounts). */
interface ChainPayment { mode: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress>; currency: string }
const paymentOf = (offer: Offer) => (offer.terms as { payment?: ChainPayment } | null)?.payment;
import { Node, type DealBehavior } from '../../accord-node/src/index.ts';

const fname = (id: string) => id.replace(':', '-');

/** Whether the payout condition includes the arbiter's ruling — otherwise the ruling changes nothing. */
function hasRuling(c: Cond): boolean {
  if ('fact' in c && 'by' in c) return c.fact === RULING_EVENT && c.by === ARBITER_ROLE;
  if ('all' in c) return c.all.some(hasRuling);
  if ('any' in c) return c.any.some(hasRuling);
  return false;
}

export interface Ruling {
  /** How much to pay each role and other amounts from the plan (for example, indemnity — the insurance indemnity); the arbiter's fee is taken from the agreement. */
  amounts: Record<string, number>;
  /** Whose deposits to withhold: the losing party pays the arbiter. */
  forfeit?: string[];
  reason: string;
  /** Rule even though nobody has deposited our fee: the case will not be paid. */
  unpaid?: boolean;
}

/** Statements and evidence in one case: how many from one party, and the size of one (text and data, bytes of JSON). */
const MAX_EVIDENCE = 100, MAX_EVIDENCE_BYTES = 256 * 1024;

export interface ArbiterConfig { tariff: ArbiterTariff; /** How long the sides of a dispute in an open deal may think over their answer (ADR 0156). */ dispute_answer_ms?: number; /** How long the other side of a claim may think over its answer, from when the claim has reached it. */ answer_ms?: number; /** How long a claim may stay undelivered before we rule without the other side. */ reach_ms?: number; /** Our rulings can be appealed: how long they wait, and how long we take to judge an appeal (ADR 0164). */ appeal?: AppealTimes }
/**
 * Until when the sides of a dispute may answer: at most half of what is left until the last deadline of the plan — after it the network
 * settles the deal without us.
 */
export const disputeUntil = (now: number, answer_ms: number, last: number | null): number => now + Math.max(0, Math.min(answer_ms, last !== null && last > now ? (last - now) / 2 : answer_ms));
/** The last deadline of a plan, from the opening of the deal; null — there are none. */
const lastDeadline = (x: unknown): number | null => {
  if (!x || typeof x !== 'object') return null;
  const own = (x as { deadline?: { ms?: unknown } }).deadline?.ms, all = Object.values(x).map(lastDeadline).filter((n): n is number => n !== null);
  if (typeof own === 'number') all.push(own);
  return all.length ? Math.max(...all) : null;
};
/** Who has money at stake in a plan: the payer, the recipients, those whose deposits back a payout. */
const atStake = (offer: Offer): string[] => {
  const p = paymentOf(offer)?.plan;
  return p ? [...new Set([p.payer, ...p.payouts.flatMap(x => [x.to, x.from_deposit ?? p.payer])])].filter(r => r !== ARBITER_ROLE && r in offer.roles) : [];
};
/** At least this long: the other side did not know about the claim. */
const ANSWER_MS = 3 * 86_400_000;
const REACH_MS = 14 * 86_400_000;
/**
 * Until when the other side of a claim may answer (spec 06 §Claim, ADR 0145). Before the claim has reached it — the end of the time for reaching it, `limit`; the
 * term of the claim must leave as much again for the ruling.
 */
export const reachUntil = (filed: number, term_ms: number, answer_ms: number, reach_ms: number): number => filed + Math.max(0, Math.min(reach_ms, term_ms / 2 - answer_ms));
/** After the claim has reached it — the whole time for an answer, but no later than if it had come at the very limit. */
export const answerUntil = (told: number, limit: number, answer_ms: number): number => Math.min(told, limit) + answer_ms;
/** Participants whose addresses are kept under one quote: a deal has fewer sides. */
const MAX_MOVED = 16;
/** No tariff — free for any amount. */
const FREE_TARIFF: ArbiterTariff = { currency: 'RUB', brackets: [{ upto: null, fee: 0 }] };

/**
 * The roles this participant may speak for: its own; held in its name by a representative (spec 04 §The principal acts, ADR 0152); those whose key has signed
 * for it (spec 04 §Acting by the key of the role, ADR 0150).
 */
const rolesFor = (a: Agreement, who: Did, acting?: unknown): string[] => {
  const own = rolesOf(a.offer, who), named = Object.entries(principalsOf(a)).filter(([, d]) => d === who).map(([r]) => r);
  if (own.length || named.length || acting === undefined) return own.length ? own : named;
  const deal = offerId(a.offer), keys = (a.offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys ?? {};
  return Object.keys(a.offer.roles).filter(r => actsByKey(keys[r], acting, { deal, did: who }));
};
const actingIn = (env: Envelope): unknown => (env.body as { acting?: unknown } | null)?.acting;

export class Arbiter {
  private listeners = new Set<(c: ArbiterCase) => void>();
  private constructor(readonly node: Node) {}

  static async init(dir: string, config: { public_url?: string | null; name?: string; tariff?: ArbiterTariff; answer_ms?: number; dispute_answer_ms?: number; appeal?: AppealTimes } = {}): Promise<Arbiter> {
    const tariff = config.tariff ?? FREE_TARIFF;
    const bad = tariffErrors(tariff);
    if (config.appeal && !isAppealTimes(config.appeal)) throw new Error('appeal: { ms, judge_ms }');
    if (bad.length) throw new Error(`tariff: ${bad.join('; ')}`);
    await Node.init(dir, { public_url: config.public_url ?? null, ...(config.name ? { name: config.name } : {}) });
    writeJson(join(dir, 'arbiter.json'), { tariff, ...(config.answer_ms ? { answer_ms: config.answer_ms } : {}), ...(config.dispute_answer_ms !== undefined ? { dispute_answer_ms: config.dispute_answer_ms } : {}), ...(config.appeal ? { appeal: config.appeal } : {}) });
    return Arbiter.open(dir);
  }

  /** The arbiter's tariff is brackets by deal amount: the fee for a particular deal is named in the quote. */
  config(): ArbiterConfig { return readJson<ArbiterConfig>(join(this.node.dir, 'arbiter.json'), { tariff: FREE_TARIFF }); }
  static async open(dir: string): Promise<Arbiter> {
    const n = await Node.open(dir);
    mkdirSync(join(dir, 'cases'), { recursive: true });
    return new Arbiter(n);
  }
  get did(): Did { return this.node.did; }
  get casesDir() { return join(this.node.dir, 'cases'); }

  // ---------- accreditation ----------

  accreditation(): { accreditor: Did; url: string; application_id: string; status: string; stake: { id: string } } | null {
    return readJson(join(this.node.dir, 'accreditation.json'), null);
  }

  /** Application to an accreditor: a stake in the Accord Network in its favor (an open transaction) and an application with the arbiter's address. */
  async applyForAccreditation(input: { accreditor: Did; url: string; stake: number; currency: string; name: string }) {
    const pub = this.node.config().public_url;
    if (!pub) throw new Error('the arbiter\'s public_url is not set');
    if (!this.node.party) throw new Error('the arbiter is not connected to the Accord Network');
    // the terms of the stake are the accreditor's: who judges it (ADR 0165)
    const { stake_terms } = (await request(new HttpChannel(input.url), this.node.keys, createEnvelope(this.node.keys, { to: input.accreditor, type: 'accreditor.stake', body: {} }), 'accreditor.stake')).body as { stake_terms?: Json };
    const r = await this.node.party.client.send('stake.lock', { beneficiary: input.accreditor, amount: input.stake, currency: input.currency, purpose: 'arbiter accreditation', ...(stake_terms ? { terms: stake_terms } : {}) });
    if (!r.ok) throw new Error(`the stake was not locked: ${r.error}`);
    const stake = { id: r.id };
    const res = await request(new HttpChannel(input.url), this.node.keys, createEnvelope(this.node.keys, { to: input.accreditor, type: 'accreditor.apply',
      body: { role: 'arbiter', name: input.name, url: pub, stake } as unknown as Json }), 'accreditor.application');
    const b = res.body as { id: string; status: string };
    const st = { accreditor: input.accreditor, url: input.url, application_id: b.id, status: b.status, stake };
    writeJson(join(this.node.dir, 'accreditation.json'), st);
    return st;
  }

  /** Our stake and the ones we are a judge of (spec 12 §Judged stake, ADR 0165), with the open accusations. */
  stakes() { return this.node.party?.client.account?.stakes ?? []; }
  /** Answer the accusation against us before the judges vote. */
  async answerAccusation(stake: string, text: string): Promise<void> { await this.onStake('stake.answer', stake, { text }); }
  /** Our vote as a judge of somebody's stake. */
  async judgeStake(stake: string, guilty: boolean): Promise<void> { await this.onStake('stake.vote', stake, { guilty }); }
  private async onStake(type: 'stake.answer' | 'stake.vote', id: string, body: Record<string, Json>) {
    const a = this.stakes().find(s => s.id === id)?.accused;
    if (!a) throw new Error('there is no open accusation about this stake');
    const r = await this.node.party!.client.send(type, { id, accusation: a.id, ...body });
    if (!r.ok) throw new Error(`the network did not accept it: ${r.error}`);
  }

  /** Wait for the accreditor's decision — it arrives by itself (accreditor.watch). */
  awaitAccreditation(): Promise<string> {
    const cur = this.accreditation();
    if (!cur) return Promise.reject(new Error('no application has been submitted'));
    return new Promise((resolve, reject) => {
      let done = false;
      const sub = subscribeStream(cur.url, this.node.keys, cur.accreditor, 'accreditor.watch', { id: cur.application_id }, {
        onEvent: env => {
          const s = (env.body as { status: string }).status;
          if (s === 'pending') return;
          writeJson(join(this.node.dir, 'accreditation.json'), { ...cur, status: s });
          done = true; sub.close(); resolve(s);
        },
        onError: e => { if (!done) reject(e); },
        onClose: () => { if (!done) reject(new Error('the connection was closed before the decision')); },
      });
    });
  }

  /**
   * Our accreditor learns where we are, at every start and until it gets through: those who have us in their deals look for us in its journal (ADR 0146).
   * Returns a stop function.
   */
  introduce(): () => void {
    const a = this.accreditation(), url = this.node.config().public_url;
    if (a?.status !== 'approved' || !url) return () => {};
    return keepTrying(() => request(new HttpChannel(a.url), this.node.keys, createEnvelope(this.node.keys, { to: a.accreditor, type: MT_ACCREDITOR_ADDRESS, body: { url } }), MT_ACCREDITOR_ADDRESS),
      { hopeless: e => e instanceof AccordError && e.code === 'forbidden', onError: e => console.error(`accreditor ${a.accreditor}: ${e.message}`) }).stop;
  }

  /**
   * Put our listing at an indexer that takes arbiters (spec 06 §Finding arbiters, ADR 0157): what we judge and at what tariff. The tariff and the time for
   * an answer are the ones we work by. disclose — claims of our passport, if the indexer requires one.
   */
  async list(indexer: Did, url: string, o: Omit<ArbiterListing, 'currency' | 'brackets' | 'name' | 'answer_hours'> & { name?: string }, disclose: string[] = []): Promise<void> {
    const c = this.config(), brackets = c.tariff.brackets.map(b => ({ ...(b.upto === null ? {} : { upto: b.upto }), fee: b.fee }));
    const listing: ArbiterListing = { ...o, name: o.name ?? this.node.config().name ?? 'Arbiter', currency: c.tariff.currency, brackets, answer_hours: Math.ceil((c.dispute_answer_ms ?? ANSWER_MS) / 3_600_000) };
    await this.node.fetchSchemas(indexer, url);
    await this.node.publish(indexer, schemaId(ARBITER_SCHEMA), RT_ARBITER_LISTING, listing as unknown as Json);
    await this.node.register(indexer, disclose);
  }

  // ---------- cases ----------

  private casePath(id: string) { return join(this.casesDir, `${fname(id)}.json`); }
  case(id: HashId): ArbiterCase | null { return readJson<ArbiterCase | null>(this.casePath(id), null); }
  cases(): ArbiterCase[] { return readdirSync(this.casesDir).filter(f => f.endsWith('.json')).map(f => readJson<ArbiterCase>(join(this.casesDir, f), null as never)); }
  /** Change a case: the service and the command line (another process) do it one at a time, on the latest version. */
  private change(id: HashId, fn: (c: ArbiterCase) => ArbiterCase): ArbiterCase {
    const c = withFileLock(this.casePath(id), () => { const c = fn(this.case(id) ?? this.blank(id)); writeJson(this.casePath(id), c); return c; });
    this.emit(id);
    return c;
  }
  /** The ruling being announced: kept until the network accepts it, so that a failure in between does not leave the case open. */
  private draftPath(id: string) { return join(this.casesDir, `${fname(id)}.draft`); }
  /** The parties' signed envelopes with statements and evidence, as received: who said what can be proven to anyone. */
  private envelopesPath(id: string) { return join(this.casesDir, `${fname(id)}.envelopes.jsonl`); }

  /** A change of a case goes to subscribers at once. Changes from the command line arrive through watchCases. */
  onCase(fn: (c: ArbiterCase) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(id: HashId | string) { const c = this.case(id as HashId); if (c) for (const fn of this.listeners) { try { fn(c); } catch { /* */ } } }

  /** A concluded deal where we are the arbiter, and the requester's role in it. */
  private deal(id: HashId, from: Did, acting?: unknown): { offer: Offer; roles: string[] } {
    const d = this.node.deals().deal(id);
    if (!d || d.status !== 'concluded') throw new AccordError('not_found', 'there is no concluded deal with us as the arbiter');
    const roles = rolesFor(d.agreement, from, acting);
    if (!roles.length) throw new AccordError('forbidden', 'you are not a party to this deal');
    return { offer: d.agreement.offer, roles };
  }

  private blank(id: HashId): ArbiterCase { return { agreement: id, status: 'open', opened_by: null, statement: null, opened_at: null, evidence: [], ruling: null }; }

  /** A party's statement. The first one brings the agreement: we have not seen it before, and we take it only if the network has drawn us for it. */
  async dispute(env: Envelope): Promise<ArbiterCase> {
    const b = env.body as { agreement?: HashId; deal?: Agreement; statement?: string; data?: Json } | null;
    if (typeof b?.agreement !== 'string' || typeof b.statement !== 'string' || !b.statement.trim()) throw new AccordError('bad_request', '{ agreement, deal, statement }');
    if (!this.node.deals().deal(b.agreement)) await this.take(env.from, b.agreement, b.deal, actingIn(env));
    return this.add(env, b.agreement, b.statement, b.data, true);
  }

  /** Our quote in an agreement — the promise to judge; and whether a ruling is possible there at all. */
  private promised(offer: Offer): { quote: Quote; key: Did } {
    const quote = ((offer.terms as { arbiter_quotes?: Quote[] } | null)?.arbiter_quotes ?? []).find(q => q?.issuer === this.did);
    if (!quote || this.node.deals().quote(quote.id)?.sig !== quote.sig) throw new AccordError('forbidden', 'the agreement does not contain our quote');
    if (quote.to !== offer.author || Date.parse(quote.expires_at) < Date.parse(offer.created_at)) throw new AccordError('forbidden', 'our quote was not given for this agreement');
    const p = paymentOf(offer), qt = quote.terms as unknown as { fee: { amount: number; currency: string }; deal_key: Did };
    if (!p?.plan || !p.plan.payouts.every(x => hasRuling(x.release))) throw new AccordError('forbidden', 'in the payment plan the arbiter\'s ruling must be able to release every payout');
    if (qt.fee.amount > 0 && (!p.plan.payouts.some(x => x.to === ARBITER_ROLE) || p.currency !== qt.fee.currency)) throw new AccordError('forbidden', 'the payment plan does not contain our fee');
    return { quote, key: qt.deal_key };
  }
  private taking = new Map<string, Promise<void>>();
  /** Whom the network has drawn. After an appeal the news of the second lot may still be on its way to us: we wait for our own key. */
  private async drawnFor(id: HashId, key: Did): Promise<Did> {
    const party = this.node.party!, first = await party.drawn(id, ARBITER_ROLE, 10_000).catch(e => { throw new AccordError('conflict', (e as Error).message); });
    if (first === key || !party.deal(id)?.plan.draw?.appeal) return first;
    return party.drawn(id, ARBITER_ROLE, 10_000, key).catch(() => first);
  }
  /** We are the second one: the case is an appeal against a ruling already made (spec 06 §Appeal). */
  private asAppeal(id: HashId) {
    const d = this.node.party?.deal(id), first = d?.facts.find(f => f.event === RULING_EVENT && f.role === ARBITER_ROLE);
    if (d?.former && d.standing?.by && first) this.change(id, c => ({ ...c, appeal: { ruling: first.data, until: new Date(d.standing!.until).toISOString() } }));
  }
  /** No more than half of the time we have for the appeal goes to waiting for answers. */
  private within(id: HashId, until: number): number { const a = this.case(id)?.appeal; return a ? Math.min(until, disputeUntil(Date.now(), Infinity, Date.parse(a.until))) : until; }
  /** Take a case the network has drawn us for: check the agreement, keep it, sit in the arbiter's seat of the deal. */
  private take(from: Did, id: HashId, deal: Agreement | undefined, acting?: unknown): Promise<void> {
    if (isClaim(deal?.offer)) return this.takeClaim(from, id, deal!);
    const v = verifyAgreement(deal);
    if (!v.ok || !v.complete || offerId(v.offer) !== id) throw new AccordError('bad_request', 'deal: the concluded agreement of this deal');
    if (!rolesFor(deal!, from, acting).length) throw new AccordError('forbidden', 'you are not a party to this deal');
    const party = this.node.party, { quote, key } = this.promised(v.offer);
    if (!party) throw new AccordError('unavailable', 'the arbiter is not connected to the Accord Network');
    let seat: ReturnType<typeof seatOf>;
    try { seat = seatOf(v.offer); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
    if (!seat || !seat.candidates.some(c => c.key === key)) throw new AccordError('forbidden', 'we are not among the arbiters of this deal');
    // both parties may come at once: the case is taken one time
    const run = this.taking.get(id) ?? (async () => {
      const drawn = await this.drawnFor(id, key);
      if (drawn !== key) throw new AccordError('forbidden', 'the network has drawn another arbiter for this deal');
      this.node.deals().adopt(deal!, quote, { role: ARBITER_ROLE, key });
      await party.takeSeat(id, seat.keys);
      this.asAppeal(id);
    })().finally(() => this.taking.delete(id));
    this.taking.set(id, run);
    return run;
  }

  /**
   * A claim after a closed deal (spec 06 §Claim): the other side has not signed it, but it has signed the lot in the first deal. We take the case if the
   * network has drawn us, and tell the other side.
   */
  private takeClaim(from: Did, id: HashId, deal: Agreement): Promise<void> {
    const c = checkClaim(deal), party = this.node.party, first = c.terms.deal.offer;
    if (c.id !== id || (from !== c.claimant && !(from === c.respondent && party?.deal(id)?.plan.draw?.appeal))) throw new AccordError('forbidden', 'a claim is brought by its author, an appeal by either side');
    const { key } = this.promised(first), { answer, reach } = this.times();
    if (!party) throw new AccordError('unavailable', 'the arbiter is not connected to the Accord Network');
    if (c.term_ms < 2 * answer) throw new AccordError('bad_request', 'claim: the term leaves no time for an answer and a ruling');
    const run = this.taking.get(id) ?? (async () => {
      const [before, drawn] = await Promise.all([party.client.proven(['pescrow', c.about]) as Promise<unknown> as Promise<{ state: string } | null>, this.drawnFor(id, key)]);
      if (drawn !== key) throw new AccordError('forbidden', 'the network has drawn another arbiter for this claim');
      if (before?.state !== 'closed') throw new AccordError('conflict', 'the first deal is not closed: open a dispute in it');
      this.node.deals().keep(deal, { role: ARBITER_ROLE, key });
      await party.takeSeat(id, c.seat.keys);
      this.asAppeal(id);
      if (from !== c.claimant && !this.case(id)?.appeal) throw new AccordError('forbidden', 'a claim is brought by its author');
      const until = new Date(this.within(id, reachUntil(Date.now(), c.term_ms, answer, reach))).toISOString();
      this.change(id, x => ({ ...x, claim: { about: c.about as HashId, answer_until: until, told: from === c.respondent ? new Date().toISOString() : null } }));
      void this.tell(id);
    })().finally(() => this.taking.delete(id));
    this.taking.set(id, run);
    return run;
  }
  private times() { const c = this.config(); return { answer: c.answer_ms ?? ANSWER_MS, reach: c.reach_ms ?? REACH_MS }; }

  // ---------- new addresses of the sides (spec 06 §A new address, ADR 0142) ----------

  private movedPath(quote: string) { return join(this.node.dir, 'moved', `${quote}.json`); }
  private movedTo(quote: string): Record<Did, { url: string; at: string }> { return readJson(this.movedPath(quote), {}); }
  /** Where a side of a claim is now: what it has told us itself, otherwise the address in the claim. */
  private whereIs(t: ClaimTerms, who: Did): string | null {
    const q = t.arbiter_quotes.find(q => q.issuer === this.did);
    return (q && this.movedTo(q.id)[who]?.url) ?? t.respondent_url;
  }
  /** A side of a deal with our quote has moved. Whoever knows the quote speaks only for itself: the address is kept under the sender's did. */
  private moved(env: Envelope): number {
    const b = env.body as { url?: unknown; quotes?: unknown } | null, url = typeof b?.url === 'string' && b.url.length <= 2048 && URL.canParse(b.url) ? new URL(b.url) : null;
    if (!url || !/^https?:$/.test(url.protocol) || !Array.isArray(b!.quotes) || b!.quotes.length > MAX_MOVED_QUOTES) throw new AccordError('bad_request', '{ url, quotes }');
    let known = 0;
    for (const id of new Set(b!.quotes)) {
      if (typeof id !== 'string' || !this.node.deals().quote(id)) continue;
      const all = this.movedTo(id), was = all[env.from];
      if (!was && Object.keys(all).length >= MAX_MOVED) continue;
      known++;
      if (was && Date.parse(was.at) > Date.parse(env.created_at)) continue;       // an earlier message that came later
      mkdirSync(join(this.node.dir, 'moved'), { recursive: true });
      writeJson(this.movedPath(id), { ...all, [env.from]: { url: b!.url as string, at: env.created_at } });
    }
    // a claim that could not be delivered goes to the new address at once
    if (known) for (const c of this.cases()) {
      if (!c.claim || c.claim.told || c.status === 'ruled' || this.node.deals().deal(c.agreement)?.agreement.offer.roles.respondent !== env.from) continue;
      this.wake.get(c.agreement)?.();
      void this.tell(c.agreement);
    }
    return known;
  }
  /** Where another side is now — only for the one our quote was given to, or who shows a deal with it and may speak for a side of that deal: they knew the old address. */
  private where(env: Envelope): string | null {
    const b = env.body as { quote?: unknown; side?: unknown; deal?: Agreement } | null, id = b?.quote;
    if (typeof id !== 'string' || typeof b!.side !== 'string') throw new AccordError('bad_request', '{ quote, side }');
    const q = this.node.deals().quote(id);
    if (!q || (q.to !== env.from && !this.shown(q, b!.deal, env))) throw new AccordError('not_found', 'no such quote for you');
    return Object.entries(this.movedTo(id)).find(([did]) => did === b!.side)?.[1].url ?? null;
  }
  /** A concluded deal with our quote where the sender may speak for a side. */
  private shown(q: Quote, deal: Agreement | undefined, env: Envelope): boolean {
    const v = verifyAgreement(deal);
    return v.ok && v.complete && ((v.offer.terms as { arbiter_quotes?: Quote[] } | null)?.arbiter_quotes ?? []).some(x => x?.id === q.id && x.sig === q.sig) && rolesFor(deal!, env.from, actingIn(env)).length > 0;
  }
  private wake = new Map<string, () => void>();
  private telling = new Set<string>();
  /** Tell the other side about a claim; if it cannot be reached — again after a growing pause, until the case is over. */
  private async tell(id: HashId): Promise<void> {
    if (this.telling.has(id)) return;
    this.telling.add(id);
    try {
      for (let n = 0; ; n++) {
        const c = this.case(id), deal = this.node.deals().deal(id)?.agreement, t = deal?.offer.terms as unknown as ClaimTerms | undefined;
        if (!this.node.party || !deal || !c?.claim || c.claim.told || c.status === 'ruled') return;
        const url = this.whereIs(t!, deal.offer.roles.respondent!);
        if (!url) return;
        // the time for the answer runs from now: whoever was away has as much of it as anybody else
        const now = Date.now(), answer_until = new Date(this.within(id, answerUntil(now, Date.parse(c.claim.answer_until), this.times().answer))).toISOString();
        try {
          await request(new HttpChannel(url), this.node.keys, createEnvelope(this.node.keys, { to: deal.offer.roles.respondent!, type: MT_CLAIM, body: { deal, answer_until } as unknown as Json }), MT_CLAIM);
          this.change(id, x => ({ ...x, claim: { ...x.claim!, answer_until, told: new Date(now).toISOString() } }));
          return;
        } catch { /* out of reach */ }
        if (this.whereIs(t!, deal.offer.roles.respondent!) !== url) continue;     // it has moved while we were trying
        await new Promise<void>(r => { const off = atTime(Date.now() + reconnectPause(n + 5, 3_600_000), r, { unref: true }); this.wake.set(id, () => { off(); r(); }); });
        this.wake.delete(id);
      }
    } finally { this.telling.delete(id); }
  }
  /** After a start: tell those who have not been told yet. */
  resume() { for (const c of this.cases()) if (c.claim && !c.claim.told && c.status === 'open') void this.tell(c.agreement); }

  /** How much of a claim is secured by the other side's deposit: it has shown us the opening of its line. */
  private async secured(id: HashId, c: Claim): Promise<number> {
    const line = this.node.party?.deal(id)?.lines.find(l => l && l.payout === CLAIM_PAYOUT.claimant && l.state === 'locked');
    if (!line) return 0;
    for (const e of this.case(id)?.evidence ?? []) {
      const s = e.from === c.respondent ? (e.data as unknown as { deposit?: Sealed } | null)?.deposit : undefined;
      const o = s ? await unseal(s, this.node.keys).catch(() => null) as unknown as LineOpening | null : null;
      try { if (o && o.escrow === id && o.index === CLAIM_PAYOUT.claimant && o.currency === c.terms.payment.currency && o.recipient.owner === c.terms.payment.pay_to.claimant!.owner && Wallet.checkOpening(o, line.cm)) return o.cap; } catch { /* not an opening */ }
    }
    return 0;
  }

  /** Evidence belongs to a case: it is opened by a party's statement or by a dispute declared on the network. */
  evidence(env: Envelope): ArbiterCase {
    const b = env.body as { agreement?: HashId; text?: string; data?: Json } | null;
    if (typeof b?.agreement !== 'string' || typeof b.text !== 'string') throw new AccordError('bad_request', '{ agreement, text }');
    return this.add(env, b.agreement, b.text, b.data, false);
  }

  /** The terms of the deal and of its quotes with every part sealed for us or shown to us by the parties. What was shown fits what they have all signed. */
  async terms(id: HashId): Promise<{ terms: Json; quotes: { issuer: Did; terms: Json }[] }> {
    const offer = this.node.deals().deal(id)?.agreement.offer;
    if (!offer) throw new Error('no such deal');
    const opened: Record<string, string> = {};
    for (const s of sealedParts([offer.terms, offer.quotes])) { const k = await revealKey(s, this.node.keys).catch(() => null); if (k) opened[s.commit] = k; }
    for (const e of this.case(id)?.evidence ?? []) {
      const s = (e.data as { opened?: unknown } | null)?.opened, shown = isSealed(s) ? await unseal(s, this.node.keys).catch(() => null) : null;
      // a key that does not fit must not hide one that does
      for (const p of sealedParts([offer.terms, offer.quotes])) { const k = (shown as Record<string, unknown> | null)?.[p.commit]; if (!opened[p.commit] && typeof k === 'string' && await openWithKey(p, k).then(() => true, () => false)) opened[p.commit] = k; }
    }
    return { terms: await openParts(offer.terms, opened), quotes: await Promise.all(offer.quotes.map(async q => ({ issuer: q.issuer, terms: await openParts(q.terms, opened) }))) };
  }

  private add(env: Envelope, id: HashId, text: string, data: Json | undefined, opens: boolean): ArbiterCase {
    const { offer, roles } = this.deal(id, env.from, actingIn(env));
    if (Buffer.byteLength(JSON.stringify({ text, data: data ?? null })) > MAX_EVIDENCE_BYTES) throw new AccordError('bad_request', `at most ${MAX_EVIDENCE_BYTES} bytes at a time: large files go to a storage, their digests here`);
    if (!opens && !this.case(id)) throw new AccordError('conflict', 'there is no dispute in this deal: first arbiter.dispute');
    const at = new Date().toISOString();
    return this.change(id, c => {
      if (c.status === 'ruled') throw new AccordError('conflict', 'the case has already been ruled on');
      if (c.evidence.filter(e => e.from === env.from).length >= MAX_EVIDENCE) throw new AccordError('limit', `at most ${MAX_EVIDENCE} statements from one party`);
      if (opens && !c.opened_by) {
        Object.assign(c, { opened_by: env.from, statement: text, opened_at: at });
        const last = lastDeadline(paymentOf(offer)?.plan), from = this.node.party?.deal(id)?.funded_at;
        if (!isClaim(offer)) c.answer = { waiting: atStake(offer), until: new Date(disputeUntil(Date.parse(at), this.config().dispute_answer_ms ?? ANSWER_MS, c.appeal ? Date.parse(c.appeal.until) : last !== null && from !== undefined ? from + last : null)).toISOString() };
      }
      else c.evidence.push({ from: env.from, text, data: data ?? null, at });
      if (c.answer) c.answer = { ...c.answer, waiting: c.answer.waiting.filter(r => !roles.includes(r)) };
      appendFileSync(this.envelopesPath(id), JSON.stringify(env) + '\n', { mode: 0o600 });
      return c;
    });
  }

  /** A ruling made by our key: in an appeal there is one of another arbiter too. */
  private ours(id: HashId, f: { event: string; role: string; party: Did }): boolean {
    const own = (this.node.deals().deal(id)?.agreement.offer.terms as { arbiter_quotes?: Quote[] } | null)?.arbiter_quotes?.find(q => q.issuer === this.did);
    return f.event === RULING_EVENT && f.role === ARBITER_ROLE && f.party === (own?.terms as { deal_key?: Did } | undefined)?.deal_key;
  }
  /** The network has accepted our ruling: the case is closed with it. */
  private ruled(id: HashId, ruling: Json) {
    if (this.case(id)?.status !== 'ruled') this.change(id, c => ({ ...c, status: 'ruled', ruling: readJson<Json>(this.draftPath(id), ruling) }));
    rmSync(this.draftPath(id), { force: true });
  }

  /** Whether our fee is on the network: a line for the arbiter's payout with at least the amount from our quote. */
  private feeFunded(id: HashId, offer: Offer): boolean {
    const fee = (((offer.terms as { arbiter_quotes?: Quote[] }).arbiter_quotes ?? []).find(q => q.issuer === this.did)?.terms as { fee?: { amount: number; currency: string } } | undefined)?.fee;
    if (!fee?.amount) return true;
    const d = this.node.party?.deal(id);
    const second = !!this.case(id)?.appeal;
    return !!d && d.lines.some(l => l && !l.wrong && !!l.appeal === second && l.state === 'locked' && d.plan.payouts[l.payout]?.to === ARBITER_ROLE && l.opening?.currency === fee.currency && l.opening.cap >= fee.amount);
  }

  /**
   * The same, if the deposit has just been made. The event about it may be late: the deal is taken from the network anew, with a proof, so a fee that is
   * there is never denied. Only when the network has none yet is it awaited a little (our node may be a block behind).
   */
  private async feeSeen(id: HashId, offer: Offer, ms = 5000): Promise<boolean> {
    if (this.feeFunded(id, offer)) return true;
    await this.node.party?.join(id).catch(e => console.error(`deal ${id.slice(7, 15)}: ${(e as Error).message}`));
    if (this.feeFunded(id, offer)) return true;
    return new Promise(res => {
      const end = (v: boolean) => { off(); clearTimeout(t); res(v); };
      const off = this.node.onEscrow(e => { if (e.escrow === id && this.feeFunded(id, offer)) end(true); });
      const t = setTimeout(() => end(this.feeFunded(id, offer)), ms);
    });
  }

  /**
   * Issue a ruling: how much to pay each role (in minor units). The remainder returns to the one who
   * deposited the line. The ruling is the fact ruling in the network; its amounts are hashes, and their openings go only to those
   * whom the amount concerns (the payout recipient and the one who secured it).
   */
  async rule(id: HashId, r: Ruling) {
    const d = this.node.deals().deal(id);
    if (!d) throw new Error('no such deal');
    if (this.case(id)?.status === 'ruled') throw new Error('the case has already been ruled on — the ruling is final');
    const until = this.case(id)?.appeal?.until;
    if (until && Date.now() >= Date.parse(until)) throw new Error('the time for the appeal is over: the first ruling stands');
    const offer = d.agreement.offer, plan = paymentOf(offer)?.plan, payTo = (offer.terms as { payment?: { pay_to?: Record<string, { did?: Did }> } } | null)?.payment?.pay_to ?? {};
    let unpaid: string[] = [];
    // whoever has nothing open in the deal any more has nothing to answer for
    const answer = this.case(id)?.answer, open = (this.node.party?.deal(id)?.lines ?? []).filter(l => l.state === 'locked' && plan?.payouts[l.payout]?.to !== ARBITER_ROLE);
    const waiting = (answer?.waiting ?? []).filter(role => open.some(l => l.funder === role || plan?.payouts[l.payout]?.to === role));
    if (waiting.length && Date.now() < Date.parse(answer!.until)) throw new Error(`${waiting.join(', ')} may answer until ${answer!.until}`);
    if (isClaim(offer)) {
      const c = checkClaim(d.agreement), k = this.case(id), award = r.amounts.claimant ?? 0;
      if (!k?.evidence.some(e => e.from === c.respondent) && k?.opened_by !== c.respondent && Date.now() < Date.parse(k?.claim?.answer_until ?? '')) throw new Error(`the other side may answer until ${k!.claim!.answer_until}`);
      // whoever is ruled to pay has lost; what is not secured by a deposit is seen by everybody in the closure (spec 07 §Lost claims)
      r = { ...r, forfeit: award > 0 ? [RESPONDENT_ROLE] : [] };
      if (award > await this.secured(id, c)) unpaid = [RESPONDENT_ROLE];
    }
    // the ruling's fields are those from which the plan takes amounts (payouts to roles, indemnity and so on); whom to open each amount to
    const allowed = new Map<string, Did[]>();
    for (const p of plan?.payouts ?? []) for (const s of p.amount_from === undefined ? [] : Array.isArray(p.amount_from) ? p.amount_from : [p.amount_from])
      if (s.fact === RULING_EVENT && s.by === ARBITER_ROLE) {
        // the money may go to somebody else than the side (a joint purse, a principal): without the amount they cannot take it (ADR 0147)
        const to = [offer.roles[p.to], payTo[p.to]?.did, offer.roles[p.from_deposit ?? plan!.payer]].filter((x): x is Did => !!x);
        allowed.set(s.field, [...new Set([...(allowed.get(s.field) ?? []), ...to])]);
      }
    for (const [role, amount] of Object.entries(r.amounts)) {
      if (!allowed.has(role)) throw new Error(`the payment plan has no amount "${role}" from the ruling`);
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`${role}: the amount must be an integer ≥ 0`);
    }
    if (r.forfeit?.some(x => !(x in offer.roles))) throw new Error('forfeit: roles from the agreement');
    // the network may already have our ruling: a failure came before we wrote it down
    const known = this.node.party?.deal(id)?.facts.find(f => this.ours(id, f));
    if (known) { this.ruled(id, (known.data ?? null) as Json); throw new Error('the case has already been ruled on — the ruling is final'); }
    if (!r.unpaid && !(await this.feeSeen(id, offer))) throw new Error('nobody has deposited the arbiter\'s fee for this case: whoever disputes makes the deposit (spec 06 §Dispute)');
    const data: Record<string, Json> = { reason: r.reason, forfeit: (r.forfeit ?? []) as Json, ...(unpaid.length ? { unpaid } : {}) };
    const amounts: Record<string, { value: number; to: Did[] }> = {};
    for (const [field, to] of allowed) amounts[field] = { value: r.amounts[field] ?? 0, to };   // not specified — do not pay
    const ruling: Record<string, Json> = { ...data, ...r.amounts };
    writeJson(this.draftPath(id), ruling);
    const view = await this.node.fact(id, RULING_EVENT, data, ARBITER_ROLE, amounts);
    if (!view.ok) { rmSync(this.draftPath(id), { force: true }); throw new Error(`the network did not accept the ruling: ${view.error}`); }
    this.ruled(id, ruling);
    return view;
  }

  // ---------- behavior in deals and messages ----------

  /** Our quote is the promise to judge; nobody asks for our consent to an agreement: we learn of it if the lot falls on us. */
  behavior(extra: DealBehavior = {}): DealBehavior {
    const tariff = () => this.config().tariff;
    const self = this;
    return {
      ...extra,
      // the arbiter's quote is the fee for the case for this deal under its tariff (if a dispute arises)
      async quote(req) {
        const t = tariff();
        let total: DealTotal;
        try { total = await arbiterRequestTotal(req.body, self.node.keys); } catch (e) { throw new AccordError('bad_request', `deal amount: ${(e as Error).message}`); }
        if (total.currency !== t.currency) throw new AccordError('bad_request', `the deal amount must be in the currency ${t.currency}`);
        const fee = tariffFee(t, total.amount);
        if (fee === null) throw new AccordError('forbidden', 'the deal amount is above our tariff');
        // the fee is open (all parties check it) and the same for the whole bracket — it reveals only the range of the amount;
        // the amount itself is only for the buyer and us
        const url = self.node.config().public_url;
        return { profile: ARBITER_PROFILE, terms: { fee: { amount: fee, currency: t.currency }, total: await seal(total as unknown as Json, [req.from, self.node.did]) as unknown as Json, tariff: t as unknown as Json, ...(self.config().appeal ? { appeal: self.config().appeal as unknown as Json } : {}),
          deal_key: self.node.dealKey(`quote:${req.id}`), ...(url ? { url } : {}) }, ttlMs: 10 * 60_000 };
      },
      async accept() { throw new AccordError('forbidden', 'an arbiter is not a party to an agreement: its quote goes into the lot, the network draws one after a dispute'); },
      escrow: (e: DealEvent) => {
        // a dispute reported to the network opens a case even if there is no statement yet
        const f = e.change.fact as { event?: string } | undefined;
        if (e.kind === 'fact' && /disput/.test(f?.event ?? '') && this.node.deals().deal(e.escrow as HashId) && !this.case(e.escrow as HashId)) this.change(e.escrow as HashId, c => c);
        // our own ruling from the network, also after a restart (the snapshot of deals comes as the same events)
        const mine = factBy(e, RULING_EVENT, ARBITER_ROLE);
        if (e.kind === 'appealed' && this.case(e.escrow as HashId)?.status === 'ruled' && !this.case(e.escrow as HashId)!.appeal) this.change(e.escrow as HashId, c => ({ ...c, appealed: true }));
        if (mine && this.ours(e.escrow as HashId, mine) && this.node.deals().deal(e.escrow as HashId)) this.ruled(e.escrow as HashId, (mine.data ?? null) as Json);
        if (extra.escrow) return extra.escrow(e);
      },
    };
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_ARBITER_DISPUTE]: async env => replyTo(this.node.keys, env, { type: MT_ARBITER_CASE, body: await this.dispute(env) as unknown as Json }),
      [MT_MOVED]: async env => replyTo(this.node.keys, env, { type: MT_MOVED, body: { known: this.moved(env) } }),
      [MT_ARBITER_WHERE]: async env => replyTo(this.node.keys, env, { type: MT_ARBITER_WHERE, body: { url: this.where(env) } }),
      [MT_ARBITER_EVIDENCE]: async env => replyTo(this.node.keys, env, { type: MT_ARBITER_CASE, body: this.evidence(env) as unknown as Json }),
    };
  }

  /** The arbiter.watch stream: a party gets the current state of the case at once, then every change. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_ARBITER_WATCH]: (env, send) => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        this.deal(id, env.from, actingIn(env));
        send(MT_ARBITER_CASE, (this.case(id) ?? this.blank(id)) as unknown as Json);
        return this.onCase(c => { if (c.agreement === id) send(MT_ARBITER_CASE, c as unknown as Json); });
      },
    };
  }
}
