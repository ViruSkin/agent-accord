// Example: an author's bond to a venue, with complaints through an arbiter (bond/v0) — the venue's side. The venue is an indexer
// with its own rules (classifieds board, news): it quotes the bond, agrees only to its own plan, sees whether the bond is locked,
// takes complaints about records and decides whether to open a dispute (paying the arbiter's deposit itself). The arbiter's ruling comes from the network.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AccordError, ProviderDeals, verifyQuote, pickArbiter, replyTo, request, createEnvelope, HttpChannel, MT_ARBITER_DISPUTE, MT_ARBITER_CASE,
  type Did, type Json, type HashId, type Quote, type DealBehavior, type MessageHandler,
} from 'accord-core';
import type { Indexer } from '../../src/index.ts';
import type { Party, DealEvent } from '../../../accord-chain/src/index.ts';
import { BOND_PROFILE, BOND_PAYOUT, MT_BOND_COMPLAINT, MT_BOND_COMPLAINT_OK, bondPlan, bondSeed, type BondRules, type BondQuoteTerms, type Complaint, type Money } from '../../../accord-agent/examples/bond/profile.ts';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const feeOf = (q: Quote) => ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
type Payment = { mode?: string; chain?: Did; currency?: string; plan?: unknown; keys?: Record<string, Did>; pay_to?: Record<string, unknown> };

export interface BondDeskOptions {
  /** Networks the venue trusts. */
  chains: Did[];
  /** The venue checks what the bond is for (the contents of what); a string is a refusal. */
  what?: (what: unknown, from: Did) => string | null;
  /** Which bond the record complained about belongs to (null — no bond behind it). */
  bondOf?: (about: string) => string | null;
  /** The venue's rules, which the author sees before placing the bond. */
  rules?: Json;
  /** Directory for its own data inside the indexer (several kinds of bond — separate directories). */
  name?: string;
}

export class BondDesk {
  readonly deals: ProviderDeals;
  private complaintListeners = new Set<(c: Complaint) => void>();
  private rulingListeners = new Set<(x: { bond: HashId; forfeited: boolean; complaint: Complaint | null }) => void>();
  constructor(readonly ix: Indexer, readonly party: Party, readonly rules: BondRules, readonly o: BondDeskOptions) {
    this.deals = new ProviderDeals(join(ix.dir, o.name ?? 'bond-deals'), ix.keys, this.behavior(), () => this.party);
    this.party.on(e => this.onEscrow(e));
  }
  private file(n: string) { return join(this.ix.dir, `${this.o.name ?? 'bond'}-${n}.json`); }
  private read<T>(n: string, d: T): T { return existsSync(this.file(n)) ? JSON.parse(readFileSync(this.file(n), 'utf8')) as T : d; }
  private write(n: string, v: unknown) { writeFileSync(this.file(n), JSON.stringify(v, null, 2)); }

  /** Bonds the author has lost by an arbiter's ruling. */
  forfeited(): string[] { return this.read<string[]>('forfeited', []); }
  isForfeited(id: string) { return this.forfeited().includes(id); }

  /** The author's bond is in place now: our deal with them, the line is locked, no less than the rules require. */
  ok(id: string, author: Did): boolean {
    const d = this.deals.deal(id as HashId);
    if (!d || d.status !== 'concluded' || d.agreement.offer.roles.author !== author || this.isForfeited(id)) return false;
    const v = this.party.deal(id);
    const line = v?.lines.find(l => l?.payout === BOND_PAYOUT.host && l.opening);
    return !!v && !v.closed && line?.state === 'locked' && line.opening!.cap >= this.rules.deposit.amount && line.opening!.currency === this.rules.deposit.currency;
  }
  /** Wait until the network shows the bond (the author publishes the record right after locking): by event, not by polling. */
  wait(id: string, author: Did, ms = 10_000): Promise<boolean> {
    if (this.ok(id, author)) return Promise.resolve(true);
    return new Promise(res => {
      const t = setTimeout(() => { off(); res(this.ok(id, author)); }, ms);
      const off = this.party.on(e => { if (e.escrow === id && this.ok(id, author)) { clearTimeout(t); off(); res(true); } });
    });
  }
  /** Release the bond early (for example, the listing was closed as fulfilled). */
  async release(id: HashId) { return this.party.fact(id, 'host', 'released', {}); }

  // ---------- complaints ----------
  complaints(): Complaint[] { return this.read<Complaint[]>('complaints', []); }
  complaint(id: string) { return this.complaints().find(c => c.id === id) ?? null; }
  private saveComplaint(c: Complaint) { this.write('complaints', [...this.complaints().filter(x => x.id !== c.id), c]); }
  onComplaint(fn: (c: Complaint) => void): () => void { this.complaintListeners.add(fn); return () => this.complaintListeners.delete(fn); }
  /** The arbiter's ruling on the bond: forfeited — the author is at fault, the venue keeps the bond. */
  onRuling(fn: (x: { bond: HashId; forfeited: boolean; complaint: Complaint | null }) => void): () => void { this.rulingListeners.add(fn); return () => this.rulingListeners.delete(fn); }

  /** Do not open a dispute: the complaint is not worth a case. */
  dismiss(id: string) { const c = this.complaint(id); if (!c) throw new Error('no such complaint'); this.saveComplaint({ ...c, status: 'dismissed' }); }

  /**
   * Open a dispute on a complaint: the venue pays the arbiter's fee as its own deposit (if it loses, it pays), reports the dispute
   * to the network and sends the arbiter a statement with the complaint. From this moment the author's bond does not return by itself — only by a ruling.
   */
  async dispute(complaintId: string, statement: string): Promise<void> {
    const c = this.complaint(complaintId);
    if (!c?.bond) throw new Error('there is no bond behind this record');
    const id = c.bond as HashId;
    const d = this.deals.deal(id);
    if (!d) throw new Error('no such bond deal of ours');
    const offer = d.agreement.offer, p = (offer.terms as { payment: Payment }).payment;
    const aq = offer.quotes.find(q => q.issuer === offer.roles.arbiter)!;
    const dep = await this.party.deposit(id, 'host', p.currency!, [{ payout: BOND_PAYOUT.arbiter, cap: feeOf(aq), to: p.pay_to!.arbiter as never }]);
    if (!dep.ok) throw new Error(`the arbiter's fee was not deposited: ${dep.error}`);
    const f = await this.party.fact(id, 'host', 'disputed', { complaint: c.id });
    if (!f.ok) throw new Error(`the network did not accept the dispute: ${f.error}`);
    const arb = (await this.ix.trustView()).arbiterAccreditation(offer.roles.arbiter!);
    if (!arb) throw new Error('the arbiter is no longer accredited');
    await request(new HttpChannel(arb.url), this.ix.keys, createEnvelope(this.ix.keys, { to: offer.roles.arbiter!, type: MT_ARBITER_DISPUTE,
      body: { agreement: id, statement, data: { complaint: c } as unknown as Json } }), MT_ARBITER_CASE);
    this.saveComplaint({ ...c, status: 'disputed' });
  }

  private onEscrow(e: DealEvent) {
    if (e.kind !== 'fact') return;
    const f = e.change.fact as { event?: string; data?: { forfeit?: string[] } } | undefined;
    if (f?.event !== 'ruling' || !this.deals.deal(e.escrow as HashId)) return;
    const lost = Array.isArray(f.data?.forfeit) && f.data!.forfeit.includes('author');
    if (lost && !this.isForfeited(e.escrow)) this.write('forfeited', [...this.forfeited(), e.escrow]);
    const c = this.complaints().find(x => x.bond === e.escrow && x.status === 'disputed') ?? null;
    if (c) this.saveComplaint({ ...c, status: lost ? 'upheld' : 'rejected' });
    for (const fn of this.rulingListeners) { try { fn({ bond: e.escrow as HashId, forfeited: lost, complaint: c && { ...c, status: lost ? 'upheld' : 'rejected' } }); } catch { /* */ } }
  }

  // ---------- bond deal ----------
  behavior(): DealBehavior<unknown> {
    return {
      quote: async env => {
        const what = (env.body as { what?: unknown } | null)?.what ?? null;
        const bad = this.o.what?.(what, env.from);
        if (bad) throw new AccordError('forbidden', bad);
        const arbiters = (await this.ix.trustView()).accreditedArbiters().map(a => a.did);
        const terms: BondQuoteTerms = { what: what as Json, deposit: this.rules.deposit, term_ms: this.rules.term_ms, arbiters, arbiter_fee_max: this.rules.arbiter_fee_max,
          deal_key: this.party.dealKey(`bond:${env.id}`).did, pay_to: this.party.address, ...(this.o.rules !== undefined ? { rules: this.o.rules } : {}) };
        return { profile: BOND_PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, { roles, myQuotes }) => {
        if (!same(roles, ['host']) || myQuotes.length !== 1 || offer.roles.author !== offer.author) throw new AccordError('forbidden', 'our quote is required; the author is the one who makes the offer');
        const q = myQuotes[0]!, t = q.terms as unknown as BondQuoteTerms;
        const ot = offer.terms as { what?: unknown; arbiter_quotes?: unknown; payment?: Payment };
        if (!same(ot.what, { bond: t.what })) throw new AccordError('forbidden', 'what the bond is for does not match our quote');
        const p = ot.payment;
        if (p?.mode !== 'chain-escrow' || !this.o.chains.includes(p.chain as Did) || p.currency !== t.deposit.currency) throw new AccordError('forbidden', 'the bond must go through a trusted network, in the venue\'s currency');
        if (!same(p.plan, bondPlan(t.term_ms)) || p.keys?.host !== t.deal_key || !same(p.pay_to?.host, t.pay_to)) throw new AccordError('forbidden', 'the venue\'s plan, key or address is not ours');
        // the arbiter is drawn by lot among ours whose quotes the author attached and whose fee is within our cap
        const quotes = (Array.isArray(ot.arbiter_quotes) ? ot.arbiter_quotes : []) as Quote[];
        const fees = new Map<Did, number>();
        for (const aq of quotes) { const v = verifyQuote(aq, { to: offer.author }); if (v.ok && t.arbiters.includes(aq.issuer)) fees.set(aq.issuer, feeOf(aq)); }
        const pick = pickArbiter([...fees].filter(([, f]) => f <= t.arbiter_fee_max).map(([d]) => d), bondSeed(q.id));
        if (!pick || offer.roles.arbiter !== pick) throw new AccordError('forbidden', 'the arbiter must be drawn by lot from the common ones');
        if (!offer.quotes.some(x => x.issuer === pick)) throw new AccordError('forbidden', 'no quote from the chosen arbiter');
      },
    };
  }
  handlers(): Record<string, MessageHandler> {
    return {
      ...this.deals.handlers(),
      [MT_BOND_COMPLAINT]: async env => {
        const b = env.body as { about?: unknown; text?: unknown; evidence?: unknown } | null;
        if (typeof b?.about !== 'string' || typeof b.text !== 'string' || !b.text.trim() || !Array.isArray(b.evidence) || !b.evidence.every(x => typeof x === 'string'))
          throw new AccordError('bad_request', '{ about, text, evidence: [...] }');
        const c: Complaint = { id: crypto.randomUUID(), from: env.from, about: b.about, bond: this.o.bondOf?.(b.about) ?? null, text: b.text, evidence: b.evidence as string[], at: new Date().toISOString(), status: 'new' };
        this.saveComplaint(c);
        for (const fn of this.complaintListeners) { try { fn(c); } catch { /* */ } }
        return replyTo(this.ix.keys, env, { type: MT_BOND_COMPLAINT_OK, body: c as unknown as Json });
      },
    };
  }
}
