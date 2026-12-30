// Claims against us after a deal is closed (spec 06 §Claim, ADR 0138). The arbiter the network has drawn tells us; we answer with words, and to show that
// a lost case will be paid — with a deposit in the network. Whoever does neither gets a ruling that everybody can see. The same for an organization's node
// and for a person who sells, rents out or works from their own gateway (ADR 0141).
import { join } from 'node:path';
import { AccordError, HttpChannel, atTime, readJson, replyTo, seal, sendEvidence, unseal, writeJson, type Agreement, type ArbiterUrl, type ChainClosure, type Channel, type Closure, type Did, type HashId, type Json, type KeyPair, type MessageHandler } from 'accord-core';
import { CLAIM_PAYOUT, MT_CLAIM, checkClaim, type ClaimAsk } from './claim.ts';
import type { Party } from './party.ts';

/** Whose claims these are: a node or a person's agent. */
export interface ClaimHost { readonly dir: string; readonly keys: KeyPair; readonly party: Party | null; closure(id: string): Closure | null;
  /** A deal of ours, whichever side proposed it. */
  deal(id: HashId): Agreement | null;
  /** Keep the claim as a deal: bind our key and expect its terms. */
  keep(a: Agreement): void;
  /** Where an arbiter is now (ADR 0146). */ arbiterUrl: ArbiterUrl }

export interface ClaimAgainstUs { id: HashId; /** The closed deal it is about. */ about: HashId; from: Did; ask: ClaimAsk; arbiter: { did: Did; url: string | null }; fee: number; answer_until: string; received: string; answered?: string; deposit?: number; /** The ruling has been appealed: this is for the arbiter of the appeal. */ appeal?: true }
/** What is going on with a claim: `late` — we have not answered in time, the arbiter may rule without us; `unpaid` — lost, and everybody sees that we did not pay. */
export type ClaimState = 'to_answer' | 'late' | 'answered' | 'won' | 'lost' | 'unpaid' | 'expired';
/** `new` — a claim has come (or is still unanswered after a restart); `reminder` — the time for the answer is running out. */
export type ClaimNews = 'new' | 'reminder';

/** Remind this long before the deadline, but not earlier than half the time has passed. */
const REMIND_MS = 86_400_000;

export class ClaimsAgainstUs {
  private readonly listeners = new Set<(c: ClaimAgainstUs, news: ClaimNews) => void>();
  private readonly timers = new Map<string, () => void>();
  private readonly answering = new Set<string>();
  constructor(private readonly host: ClaimHost, private readonly channel: (url: string) => Channel = u => new HttpChannel(u)) {}
  private get file() { return join(this.host.dir, 'claims-received.json'); }
  private all() { return readJson<Record<string, ClaimAgainstUs>>(this.file, {}); }
  private put(c: ClaimAgainstUs) { writeJson(this.file, { ...this.all(), [c.id]: c }); }
  list(): ClaimAgainstUs[] { return Object.values(this.all()); }
  get(id: string): ClaimAgainstUs | null { return this.all()[id] ?? null; }
  state(c: ClaimAgainstUs): ClaimState {
    const end = this.host.closure(c.id) as ChainClosure | null;
    if (end) return !end.ruled ? 'expired' : end.unpaid?.includes('respondent') ? 'unpaid' : end.forfeit?.includes('respondent') ? 'lost' : 'won';
    return c.answered ? 'answered' : Date.now() > Date.parse(c.answer_until) ? 'late' : 'to_answer';
  }
  private open(c: ClaimAgainstUs | null): c is ClaimAgainstUs { return !!c && !c.answered && !this.host.closure(c.id); }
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
      const b = env.body as { deal?: Agreement; answer_until?: string } | null, c = checkClaim(b?.deal), party = this.host.party, id = c.id as HashId;
      const ok = () => replyTo(this.host.keys, env, { type: MT_CLAIM, body: { agreement: id } });
      if (c.respondent !== this.host.keys.did || !this.host.deal(c.about as HashId)) throw new AccordError('not_found', 'we have no such deal');
      if (typeof b!.answer_until !== 'string' || !Number.isFinite(Date.parse(b!.answer_until))) throw new AccordError('bad_request', 'answer_until');
      if (!party) throw new AccordError('unavailable', 'not connected to the Accord Network');
      const known = this.get(id);
      // our reply may have been lost: the arbiter tells us again, with a later deadline
      if (known) {
        // the ruling has been appealed: another arbiter has the case now and needs our answer again (ADR 0164)
        if (env.from !== known.arbiter.did) {
          const next = c.seat.candidates.find(x => x.did === env.from), e = await party.client.proven(['pescrow', id]) as unknown as { drawn?: Did; appeal?: unknown } | null;
          if (!next || !e?.appeal || e.drawn !== next.key) return ok();        // not from the arbiter of an appeal: nothing changes
          const { answered: _, ...rest } = known, again: ClaimAgainstUs = { ...rest, arbiter: { did: next.did, url: next.url }, answer_until: b!.answer_until, appeal: true };
          this.put(again);
          this.timers.get(id)?.(); this.timers.delete(id);
          if (this.listeners.size) this.remind(again);
          this.tell(again, 'new');
          return ok();
        }
        if ( Date.parse(b!.answer_until) > Date.parse(known.answer_until)) this.put({ ...known, answer_until: b!.answer_until });
        return ok();
      }
      // only the arbiter the network has drawn for this claim may bring it
      const arbiter = c.seat.candidates.find(x => x.did === env.from), e = await party.client.proven(['pescrow', id]) as unknown as { drawn?: Did } | null;
      if (!arbiter || e?.drawn !== arbiter.key) throw new AccordError('forbidden', 'the network has not drawn you for this claim');
      const ask = await unseal(c.terms.ask, this.host.keys).catch(() => null) as unknown as ClaimAsk | null;
      if (!ask || !Number.isSafeInteger(ask.amount) || ask.amount <= 0 || typeof ask.statement !== 'string') throw new AccordError('bad_request', 'the claim is not sealed for us');
      this.host.keep(b!.deal!);
      await party.join(id);
      const mine: ClaimAgainstUs = { id, about: c.about as HashId, from: c.claimant, ask, arbiter: { did: arbiter.did, url: arbiter.url }, fee: c.seat.fee.amount, answer_until: b!.answer_until, received: new Date().toISOString() };
      this.put(mine);
      if (this.listeners.size) this.remind(mine);
      this.tell(mine, 'new');
      return ok();
    } };
  }

  /**
   * Answer a claim. deposit — put the claimed sum and the arbiter's fee into the network: the arbiter decides how much of it goes to the claimant, the rest
   * comes back. Without a deposit a lost claim is marked as unpaid for everybody to see.
   */
  async answer(id: string, o: { text: string; data?: Json; deposit?: boolean }): Promise<void> {
    if (this.answering.has(id)) throw new Error('this claim is being answered right now');
    this.answering.add(id);
    try { await this.send(id, o); } finally { this.answering.delete(id); }
  }
  private async send(id: string, o: { text: string; data?: Json; deposit?: boolean }): Promise<void> {
    const c = this.get(id), party = this.host.party, d = this.host.deal(id as HashId);
    if (!c || !d) throw new Error('there is no such claim');
    if (this.host.closure(id)) throw new Error('the claim is over');
    if (!party) throw new Error('not connected to the Accord Network');
    const at = await this.host.arbiterUrl(c.arbiter.did) ?? c.arbiter.url;
    if (!at) throw new Error('the address of the arbiter is not known');
    const pay = (d.offer.terms as unknown as { payment: { currency: string; pay_to: { claimant: never } } }).payment;
    const line = () => party.myLines(id).find(l => l.payout === CLAIM_PAYOUT.claimant)?.opening;
    if (o.deposit && !line()) {
      const cap = c.ask.amount + c.fee, r = await party.deposit(id, 'respondent', pay.currency, [{ payout: CLAIM_PAYOUT.claimant, cap, to: pay.pay_to.claimant, copy: c.from }]);
      if (!r.ok) throw new Error(`the deposit is not made: ${r.error}`);
      this.put({ ...this.get(id)!, deposit: cap });
    }
    // the arbiter sees how much is secured from the opening of the line
    const opening = line() ?? party.openingAt(id, CLAIM_PAYOUT.claimant), data = { ...(o.data === undefined ? {} : { data: o.data }), ...(opening ? { deposit: await seal(opening as unknown as Json, [c.arbiter.did]) } : {}) } as unknown as Json;
    await sendEvidence(this.channel(at), this.host.keys, c.arbiter.did, id as HashId, o.text, data);
    this.put({ ...this.get(id)!, answered: new Date().toISOString() });
  }
}
