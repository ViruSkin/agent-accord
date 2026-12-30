// Example: the agent that lets the enterprise's large money go only to the winners of tenders (ADR 0168). It is a member of the purse with a vote of its own
// and decides by itself: the tender was on the board, open to everybody long enough and on these very terms; the supplier has won it; the sum is that of its
// bid. Whoever runs the purchase cannot persuade it: it looks at signatures, not at words.
import { join } from 'node:path';
import { AccordError, expectedMark, hashId, MT_INDEXER_QUERY_MATCH, MT_INDEXER_QUERY_WATCH, readJson, replyTo, ruleOf, subscribeStream, verifyAgreement, verifyAuctionResult, verifyQueryMatch, writeJson,
  type Agreement, type AuctionLot, type AuctionResult, type Did, type HashId, type Json, type MessageHandler } from 'accord-core';
import { seatOf } from '../../../accord-chain/src/index.ts';
import type { Agent } from '../../src/index.ts';
import { aboutHash, batchLines, contractPrice, extraErrors, isLow, priceOf, PROFILE, RT_TENDER, SCHEMA, shareOf, tenderErrors, type BatchQuoteTerms, type ContractPrice, type ContractQuoteTerms, type TenderAbout } from '../supply/profile.ts';

export const MT_CONTROL = 'supply.control';
/** What the buyer's agent shows before it asks for money: bid — the deal of the winning bid, contract — the one concluded with it. */
export interface TenderProof { lot: AuctionLot; result: AuctionResult; bid: Agreement; contract: Agreement }
interface Checked { lot: AuctionLot; slot: number; buyer: Did; supplier: Did; price: ContractPrice; /** batch → the deal agreed to */ paid: Record<string, HashId>; extras: number[][]; guarantee?: HashId }
interface Saved { /** lot → its hash, the author, when we saw it */ seen: Record<string, { hash: string; by: Did; at: number }>; contracts: Record<string, Checked>; /** deals whose deposit for the arbiter is put up */ disputed?: Record<string, true> }

/** open_ms — how long a tender is to be open for bids at least; bids — how many are to take part at least. boards — where tenders are announced. */
export class TenderControl {
  private readonly s: Saved;
  private readonly stops: (() => void)[] = [];
  constructor(readonly agent: Agent, readonly o: { purse: () => string | undefined; open_ms: number; bids?: number; log?: (s: string) => void }) { this.s = readJson<Saved>(this.file, { seen: {}, contracts: {} }); }
  private get file() { return join(this.agent.dir, 'tender-control.json'); }
  private save() { writeJson(this.file, this.s); }

  /** Tenders are noted at the moment they are announced: one shown to us later was not open to everybody. */
  async start(): Promise<void> {
    const subs = this.agent.indexers().flatMap(ix => {
      const b = this.agent.bind(ix.did, { schema: SCHEMA, type: RT_TENDER, filters: [] });
      return b ? [subscribeStream(ix.url, this.agent.keys, ix.did, MT_INDEXER_QUERY_WATCH, b.query as unknown as Json, { keep: true, onEvent: env => {
        if (env.type !== MT_INDEXER_QUERY_MATCH) return;
        const v = verifyQueryMatch(env.body, { query: b.query, schema: b.schema.body });
        if (!v.ok) return;
        const body = v.hit.record.body as { lot?: string };
        try { const lot = JSON.parse(body.lot!) as AuctionLot; if (!this.s.seen[lot.lot]) { this.s.seen[lot.lot] = { hash: hashId(lot as unknown as Json), by: v.hit.author, at: Date.now() }; this.save(); } } catch { /* not a tender */ }
      } })] : [];
    });
    this.stops.push(...subs.map(s => () => s.close()), this.agent.purses.onQuestion(q => { if (q.purse && q.purse === this.o.purse()) void this.decide(q.id).catch(e => this.o.log?.((e as Error).message)); }));
    await Promise.all(subs.map(s => s.ready));
  }
  stop() { for (const s of this.stops.splice(0)) s(); }

  handlers(): Record<string, MessageHandler> {
    return { [MT_CONTROL]: async env => {
      const p = env.body as unknown as TenderProof, bad = this.proofError(p);
      if (bad) throw new AccordError('forbidden', bad);
      return replyTo(this.agent.keys, env, { type: MT_CONTROL, body: { ok: true } });
    } };
  }
  /** Why the contract is not with the winner of an open tender; null — it is, and its money may go. */
  private proofError(p: TenderProof): string | null {
    const seen = this.s.seen[p?.lot?.lot];
    if (!seen || seen.hash !== hashId(p.lot as unknown as Json)) return 'this tender was not on the board on these terms';
    if (Date.parse(p.lot.closes_at) - seen.at < this.o.open_ms) return 'the tender was open for too short a time';
    const bad = tenderErrors(p.lot), a = p.lot.about as unknown as TenderAbout, b = verifyAgreement(p.bid), c = verifyAgreement(p.contract);
    if (bad.length) return bad[0]!;
    if (!b.ok || !b.complete || !c.ok || !c.complete) return 'the agreements are not signed by both sides';
    const { organizer, bidder } = b.offer.roles, { buyer, supplier } = c.offer.roles, r = verifyAuctionResult(p.result, { organizer: seen.by, lot: p.lot.lot, rule: ruleOf(p.lot) });
    if (!r.ok) return `the result of the tender: ${r.errors[0]}`;
    const t = c.offer.quotes.map(q => q.terms as unknown as ContractQuoteTerms).find(x => x?.kind === 'contract'), m = expectedMark(r.result, b.id), mine = r.result.bids.find(x => x.deal === b.id);
    if (organizer !== seen.by || c.offer.profile !== PROFILE || !t || t.bid !== b.id || t.tender !== p.lot.lot || t.about !== aboutHash(p.lot) || supplier !== bidder) return 'the contract is not the one of this tender';
    if (a.buyers ? !a.buyers.some(x => x.did === buyer) : buyer !== organizer) return 'the tender was announced by somebody else';
    if (m.event !== 'won' || m.rank !== t.slot) return 'the supplier has not won the tender';
    if (r.result.bids.filter(x => x.amount !== null).length < (this.o.bids ?? 1)) return 'too few bids took part';
    if (Object.values(this.s.contracts).some(x => x.lot.lot === p.lot.lot && x.slot === t.slot && x.buyer === buyer)) return this.s.contracts[c.id] ? null : 'another contract for this place is already concluded';
    this.s.contracts[c.id] = { lot: p.lot, slot: t.slot, buyer: buyer!, supplier: supplier!, price: contractPrice(a, t.slot, p.lot.currency, mine as { amount: number }, isLow(a, r.result, b.id), buyer), paid: {}, extras: [] }; this.save();
    return null;
  }

  /** A budget of a department or a change of the rules is not a purchase: that stays with the person. */
  private async decide(id: string): Promise<void> {
    const x = this.agent.purses.spendingOf(id);
    if (!x || (x.kind !== 'spend' && x.kind !== 'pay')) return;
    const no = this.spendingError(x);
    this.o.log?.(no ?? 'a payment to the winner of a tender');
    await this.agent.purses.answer(id, !no, no ?? undefined);
  }
  private spendingError(x: { sum: number; currency: string; agreement: Agreement | null }): string | null {
    const only = 'above the threshold only the winner of a tender is paid', v = x.agreement ? verifyAgreement(x.agreement) : null;
    if (!v?.ok || !v.complete || v.offer.profile !== PROFILE) return only;
    const own = this.s.contracts[v.id];
    // a dispute about what is already paid: the deposit for the arbiter, once
    if ((own?.guarantee || Object.values(this.s.contracts).some(c => Object.values(c.paid).includes(v.id))) && !this.s.disputed?.[v.id] && x.sum <= (seatOf(v.offer)?.fee.amount ?? 0)) { (this.s.disputed ??= {})[v.id] = true; this.save(); return null; }
    if (own) {
      if (x.currency !== own.price.currency || x.sum > own.price.buyer || own.guarantee) return 'the guarantee is not that of the contract';
      own.guarantee = v.id; this.save();
      return null;
    }
    const t = v.offer.quotes.map(q => q.terms as unknown as BatchQuoteTerms).find(q => q?.kind === 'batch'), c = t && this.s.contracts[t.contract];
    if (!t || !c || v.offer.roles.supplier !== c.supplier || v.offer.roles.buyer !== c.buyer) return only;
    const a = c.lot.about as unknown as TenderAbout, k = String(t.batch), q = t.extra ? t.quantity : shareOf(a, c.slot, c.buyer)[t.batch], bad = t.extra ? extraErrors(a, c.slot, c.buyer, c.extras, t.quantity) : [];
    if (!q || bad.length) return bad[0] ?? 'there is no such batch in the contract';
    if (c.paid[k] && !this.fellThrough(c.paid[k]!)) return 'this batch is already paid';
    const total = priceOf(a, c.price.per_prices, q), most = batchLines(a, a.index ? Math.floor(total * (10_000 + a.index.cap_bp) / 10_000) : total).reduce((n, y) => n + y, 0);
    if (x.currency !== c.price.currency || x.sum > most) return 'the sum is above the price of the bid';
    c.paid[k] = v.id; if (t.extra) c.extras.push(t.quantity); this.save();
    return null;
  }
  /** Only a deal we have seen fall through frees its batch; without that the person decides. */
  private fellThrough(id: HashId): boolean { const d = this.agent.party?.deal(id); return !!d?.closed && !!(d.closure as { refunded?: boolean } | null)?.refunded; }
}
