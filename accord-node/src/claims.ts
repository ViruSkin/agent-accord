// Claims against us after a deal is closed (spec 06 §Claim, ADR 0138). The arbiter the network has drawn tells us; we answer with words, and to show that
// a lost case will be paid — with a deposit in the network. Whoever does neither gets a ruling that everybody can see.
import { join } from 'node:path';
import { AccordError, HttpChannel, atTime, createEnvelope, readJson, request, replyTo, seal, sendEvidence, unseal, writeJson, type Agreement, type ChainClosure, type Channel, type Did, type HashId, type Json, type MessageHandler } from 'accord-core';
import { CLAIM_PAYOUT, MT_CLAIM, checkClaim, type ClaimAsk } from '../../accord-chain/src/index.ts';
import type { Node } from './node.ts';

export interface ClaimAgainstUs { id: HashId; /** The closed deal it is about. */ about: HashId; from: Did; ask: ClaimAsk; arbiter: { did: Did; url: string | null }; fee: number; answer_until: string; received: string; answered?: string; deposit?: number }
/** What is going on with a claim: `late` — we have not answered in time, the arbiter may rule without us; `unpaid` — lost, and everybody sees that we did not pay. */
export type ClaimState = 'to_answer' | 'late' | 'answered' | 'won' | 'lost' | 'unpaid' | 'expired';
/** `new` — a claim has come (or is still unanswered after a restart); `reminder` — the time for the answer is running out. */
export type ClaimNews = 'new' | 'reminder';

/** The operator of the node → the running node, signed by the node's own key: { claim, text, data?, deposit? }. The node itself holds the wallet, so it makes the deposit. */
export const MT_CLAIM_ANSWER = 'node.claim.answer';
/** Remind this long before the deadline, but not earlier than half the time has passed. */
const REMIND_MS = 86_400_000;

export class Claims {
  private readonly listeners = new Set<(c: ClaimAgainstUs, news: ClaimNews) => void>();
  private readonly timers = new Map<string, () => void>();
  constructor(private readonly node: Node, private readonly channel: (url: string) => Channel = u => new HttpChannel(u)) {}
  private get file() { return join(this.node.dir, 'claims.json'); }
  private all() { return readJson<Record<string, ClaimAgainstUs>>(this.file, {}); }
  private put(c: ClaimAgainstUs) { writeJson(this.file, { ...this.all(), [c.id]: c }); }
  list(): ClaimAgainstUs[] { return Object.values(this.all()); }
  get(id: string): ClaimAgainstUs | null { return this.all()[id] ?? null; }
  state(c: ClaimAgainstUs): ClaimState {
    const end = this.node.closure(c.id) as ChainClosure | null;
    if (end) return !end.ruled ? 'expired' : end.unpaid?.includes('respondent') ? 'unpaid' : end.forfeit?.includes('respondent') ? 'lost' : 'won';
    return c.answered ? 'answered' : Date.now() > Date.parse(c.answer_until) ? 'late' : 'to_answer';
  }
  private open(c: ClaimAgainstUs | null): c is ClaimAgainstUs { return !!c && !c.answered && !this.node.closure(c.id); }
  private tell(c: ClaimAgainstUs, news: ClaimNews) { for (const f of this.listeners) { try { f(c, news); } catch { /* the listener's own trouble */ } } }
  /** One trigger before the deadline: whoever has not noticed the claim loses it. */
  private remind(c: ClaimAgainstUs) {
    const until = Date.parse(c.answer_until), at = until - Math.min(REMIND_MS, (until - Date.parse(c.received)) / 2);
    if (this.timers.has(c.id) || at <= Date.now()) return;
    this.timers.set(c.id, atTime(at, () => { this.timers.delete(c.id); const now = this.get(c.id); if (this.open(now)) this.tell(now, 'reminder'); }, { unref: true }));
  }
  /** A new claim, and a reminder before the deadline. What is still unanswered comes at once: a claim must not be missed because of a restart. */
  on(f: (c: ClaimAgainstUs, news: ClaimNews) => void): () => void {
    this.listeners.add(f);
    for (const c of this.list()) if (this.open(c)) { this.remind(c); f(c, 'new'); }
    return () => { this.listeners.delete(f); if (!this.listeners.size) { for (const stop of this.timers.values()) stop(); this.timers.clear(); } };
  }

  handlers(): Record<string, MessageHandler> {
    return { [MT_CLAIM]: async env => {
      const b = env.body as { deal?: Agreement; answer_until?: string } | null, c = checkClaim(b?.deal), party = this.node.party, id = c.id as HashId;
      const ok = () => replyTo(this.node.keys, env, { type: MT_CLAIM, body: { agreement: id } });
      if (c.respondent !== this.node.did || !this.node.deals().deal(c.about as HashId)) throw new AccordError('not_found', 'we have no such deal');
      if (typeof b!.answer_until !== 'string' || !Number.isFinite(Date.parse(b!.answer_until))) throw new AccordError('bad_request', 'answer_until');
      if (!party) throw new AccordError('unavailable', 'the node is not connected to the Accord Network');
      if (this.get(id)) return ok();
      // only the arbiter the network has drawn for this claim may bring it
      const arbiter = c.seat.candidates.find(x => x.did === env.from), e = await party.client.proven(['pescrow', id]) as unknown as { drawn?: Did } | null;
      if (!arbiter || e?.drawn !== arbiter.key) throw new AccordError('forbidden', 'the network has not drawn you for this claim');
      const ask = await unseal(c.terms.ask, this.node.keys).catch(() => null) as unknown as ClaimAsk | null;
      if (!ask || !Number.isSafeInteger(ask.amount) || ask.amount <= 0 || typeof ask.statement !== 'string') throw new AccordError('bad_request', 'the claim is not sealed for us');
      this.node.deals().keep(b!.deal!);
      await party.join(id);
      const mine: ClaimAgainstUs = { id, about: c.about as HashId, from: c.claimant, ask, arbiter: { did: arbiter.did, url: arbiter.url }, fee: c.seat.fee.amount, answer_until: b!.answer_until, received: new Date().toISOString() };
      this.put(mine);
      if (this.listeners.size) this.remind(mine);
      this.tell(mine, 'new');
      return ok();
    }, [MT_CLAIM_ANSWER]: async env => {
      if (env.from !== this.node.did) throw new AccordError('forbidden', 'only the node itself answers its claims');
      const b = env.body as { claim?: unknown; text?: unknown; data?: Json; deposit?: unknown } | null;
      if (typeof b?.claim !== 'string' || typeof b.text !== 'string' || !b.text) throw new AccordError('bad_request', 'claim and text are required');
      try { await this.answer(b.claim, { text: b.text, ...(b.data === undefined ? {} : { data: b.data }), ...(b.deposit === true ? { deposit: true } : {}) }); }
      catch (e) { throw e instanceof AccordError ? e : new AccordError('failed', (e as Error).message); }
      return replyTo(this.node.keys, env, { type: MT_CLAIM_ANSWER, body: { deposit: this.get(b.claim)!.deposit ?? null } });
    } };
  }

  /**
   * Answer a claim. deposit — put the claimed sum and the arbiter's fee into the network: the arbiter decides how much of it goes to the claimant, the rest
   * comes back. Without a deposit a lost claim is marked as unpaid for everybody to see.
   */
  async answer(id: string, o: { text: string; data?: Json; deposit?: boolean }): Promise<void> {
    const c = this.get(id), party = this.node.party, d = this.node.deals().deal(id as HashId);
    if (!c || !d) throw new Error('there is no such claim');
    if (this.node.closure(id)) throw new Error('the claim is over');
    if (!party) throw new Error('the node is not connected to the Accord Network');
    if (!c.arbiter.url) throw new Error('the address of the arbiter is not known');
    const pay = (d.agreement.offer.terms as unknown as { payment: { currency: string; pay_to: { claimant: never } } }).payment;
    const line = () => party.myLines(id).find(l => l.payout === CLAIM_PAYOUT.claimant)?.opening;
    if (o.deposit && !line()) {
      const cap = c.ask.amount + c.fee, r = await party.deposit(id, 'respondent', pay.currency, [{ payout: CLAIM_PAYOUT.claimant, cap, to: pay.pay_to.claimant }]);
      if (!r.ok) throw new Error(`the deposit is not made: ${r.error}`);
      this.put({ ...this.get(id)!, deposit: cap });
    }
    // the arbiter sees how much is secured from the opening of the line
    const opening = line() ?? party.openingAt(id, CLAIM_PAYOUT.claimant), data = { ...(o.data === undefined ? {} : { data: o.data }), ...(opening ? { deposit: await seal(opening as unknown as Json, [c.arbiter.did]) } : {}) } as unknown as Json;
    await sendEvidence(this.channel(c.arbiter.url), this.node.keys, c.arbiter.did, id as HashId, o.text, data);
    this.put({ ...this.get(id)!, answered: new Date().toISOString() });
  }
}

/** Answer through the running service of the node (the command line, an operator's desk): the same key, another process. Returns the deposit made. */
export async function answerThrough(node: Node, url: string, o: { claim: string; text: string; data?: Json; deposit?: boolean }): Promise<number | null> {
  const res = await request(new HttpChannel(url), node.keys, createEnvelope(node.keys, { to: node.did, type: MT_CLAIM_ANSWER, body: o as unknown as Json }), MT_CLAIM_ANSWER);
  return (res.body as { deposit: number | null }).deposit;
}
