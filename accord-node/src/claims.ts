// Claims against us after a deal is closed (spec 06 §Claim, ADR 0138). The arbiter the network has drawn tells us; we answer with words, and to show that
// a lost case will be paid — with a deposit in the network. Whoever does neither gets a ruling that everybody can see.
import { join } from 'node:path';
import { AccordError, HttpChannel, readJson, replyTo, seal, sendEvidence, unseal, writeJson, type Agreement, type Channel, type Did, type HashId, type Json, type MessageHandler } from 'accord-core';
import { CLAIM_PAYOUT, MT_CLAIM, checkClaim, type ClaimAsk } from '../../accord-chain/src/index.ts';
import type { Node } from './node.ts';

export interface ClaimAgainstUs { id: HashId; /** The closed deal it is about. */ about: HashId; from: Did; ask: ClaimAsk; arbiter: { did: Did; url: string | null }; fee: number; answer_until: string; answered?: string; deposit?: number }

export class Claims {
  private readonly listeners = new Set<(c: ClaimAgainstUs) => void>();
  constructor(private readonly node: Node, private readonly channel: (url: string) => Channel = u => new HttpChannel(u)) {}
  private get file() { return join(this.node.dir, 'claims.json'); }
  private all() { return readJson<Record<string, ClaimAgainstUs>>(this.file, {}); }
  private put(c: ClaimAgainstUs) { writeJson(this.file, { ...this.all(), [c.id]: c }); }
  list(): ClaimAgainstUs[] { return Object.values(this.all()); }
  get(id: string): ClaimAgainstUs | null { return this.all()[id] ?? null; }
  /** A new claim. What is still unanswered comes at once: a claim must not be missed because of a restart. */
  on(f: (c: ClaimAgainstUs) => void): () => void {
    this.listeners.add(f);
    for (const c of this.list()) if (!c.answered && !this.node.closure(c.id)) f(c);
    return () => this.listeners.delete(f);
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
      const mine: ClaimAgainstUs = { id, about: c.about as HashId, from: c.claimant, ask, arbiter: { did: arbiter.did, url: arbiter.url }, fee: c.seat.fee.amount, answer_until: b!.answer_until };
      this.put(mine);
      for (const f of this.listeners) { try { f(mine); } catch { /* the listener's own trouble */ } }
      return ok();
    } };
  }

  /**
   * Answer a claim. deposit — put the claimed sum and the arbiter's fee into the network: the arbiter decides how much of it goes to the claimant, the rest
   * comes back. Without a deposit a lost claim is marked as unpaid for everybody to see.
   */
  async answer(id: string, o: { text: string; data?: Json; deposit?: boolean }): Promise<void> {
    const c = this.get(id), party = this.node.party, d = this.node.deals().deal(id as HashId);
    if (!c || !d) throw new Error('there is no such claim');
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
