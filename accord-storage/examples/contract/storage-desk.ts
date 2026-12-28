// Example: a storage contract at a storage service (profile storage/v0, ADR 0058). It quotes storing a file with proof
// deadlines and agrees only to its own plan and the arbiter lot; when the owner has locked the payment, it makes its own deposit;
// having made a proof by a deadline, it reports it as the fact held_k with the proof's hash (the payout for that deadline). All driven by network events.
import { join } from 'node:path';
import { AccordError, ProviderDeals, verifyQuote, pickArbiter, MAX_BLOB_BYTES, type Did, type Json, type HashId, type Quote, type MessageHandler, type DealBehavior, type PossessionProof } from 'accord-core';
import type { Storage } from '../../src/index.ts';
import type { Party, DealEvent, ShieldedAddress } from '../../../accord-chain/src/index.ts';
import { STORAGE_PROFILE, MAX_CHECKS, PAYOUT, ev, proofHash, storagePlan, samePlan, type Money, type StorageQuoteTerms } from '../../../accord-agent/examples/storage/profile.ts';

type Payment = { mode?: string; chain?: Did; currency?: string; plan?: unknown; keys?: Record<string, Did>; pay_to?: Record<string, ShieldedAddress> };
const feeOf = (q: Quote) => ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
export const storageSeed = (quote: string) => `storage|${quote}`;

export interface StorageDeskOptions { chains: Did[]; price_per_check: Money; stake: Money; arbiters: Did[]; arbiter_fee_max: number; log?: (s: string) => void }

export class StorageDesk {
  readonly deals: ProviderDeals;
  constructor(readonly st: Storage, readonly party: Party, readonly o: StorageDeskOptions) {
    this.deals = new ProviderDeals(join(st.dir, 'contract-deals'), st.keys, this.behavior(), () => this.party);
    this.party.on(e => { void this.onEscrow(e); });
    st.onProof(p => { void this.onProof(p); });
  }
  private terms(id: string): StorageQuoteTerms | null {
    const d = this.deals.deal(id as HashId);
    const q = d?.status === 'concluded' ? d.agreement.offer.quotes.find(x => x.issuer === this.st.did) : undefined;
    return q ? q.terms as unknown as StorageQuoteTerms : null;
  }
  private payment(id: string): Payment { return (this.deals.deal(id as HashId)!.agreement.offer.terms as unknown as { payment: Payment }).payment; }

  /** The payment is locked — make our own deposit (it goes to the owner by an arbiter's ruling). */
  private staked = new Set<string>();
  private async onEscrow(e: DealEvent) {
    if (e.kind !== 'line' || this.staked.has(e.escrow)) return;
    const t = this.terms(e.escrow);
    if (!t || !t.stake.amount) return;
    this.staked.add(e.escrow);
    const r = await this.party.deposit(e.escrow, 'storage', t.stake.currency, [{ payout: PAYOUT(t.checks_ms.length).stake, cap: t.stake.amount, to: this.payment(e.escrow).pay_to!.owner! }]);
    this.o.log?.(r.ok ? `deposit for ${e.escrow} made` : `deposit was not made: ${r.error}`);
  }
  /** A proof for a contract deadline is the fact held_k with its hash (the network sets the time: whether it was made in time). */
  private async onProof(p: PossessionProof) {
    for (const id of this.party.dealIds()) {
      const t = this.terms(id), d = this.party.deal(id);
      // the proof belongs to this deal owner's storage of the file: another owner's storage of the same file does not count here
      const owner = this.deals.deal(id as HashId)?.agreement.offer.roles.owner;
      if (!t || !d || d.closed || t.blob !== p.blob || p.owner !== owner || d.funded_at === undefined) continue;
      const k = t.checks_ms.findIndex(ms => d.funded_at! + ms === Date.parse(p.check));
      if (k < 0) continue;
      const r = await this.party.fact(id, 'storage', ev('held', k), { proof: proofHash(p) });
      this.o.log?.(r.ok ? `deadline ${k + 1} for ${id}: proven` : `held was not accepted: ${r.error}`);
    }
  }

  behavior(): DealBehavior<unknown> {
    return {
      quote: async env => {
        const b = (env.body ?? {}) as { blob?: unknown; size?: unknown; checks_ms?: unknown; window_ms?: unknown; review_ms?: unknown };
        const ints = (x: unknown) => Array.isArray(x) && x.length >= 1 && x.length <= MAX_CHECKS && x.every(v => Number.isSafeInteger(v) && v > 0);
        if (typeof b.blob !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(b.blob) || !Number.isSafeInteger(b.size) || (b.size as number) > MAX_BLOB_BYTES || !ints(b.checks_ms)
          || !Number.isSafeInteger(b.window_ms) || !Number.isSafeInteger(b.review_ms)) throw new AccordError('bad_request', `{ blob, size, checks_ms: up to ${MAX_CHECKS} deadlines from locking, window_ms, review_ms }`);
        const terms: StorageQuoteTerms = { blob: b.blob, size: b.size as number, checks_ms: b.checks_ms as number[], window_ms: b.window_ms as number, review_ms: b.review_ms as number,
          price_per_check: this.o.price_per_check, stake: this.o.stake, arbiters: this.o.arbiters, arbiter_fee_max: this.o.arbiter_fee_max,
          deal_key: this.party.dealKey(`storage:${env.id}`).did, pay_to: this.party.address };
        return { profile: STORAGE_PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, { roles, myQuotes }) => {
        if (JSON.stringify(roles) !== '["storage"]' || myQuotes.length !== 1 || offer.roles.owner !== offer.author) throw new AccordError('forbidden', 'roles owner, storage, arbiter and our quote are required');
        const q = myQuotes[0]!, t = q.terms as unknown as StorageQuoteTerms;
        const ot = offer.terms as { storage?: unknown; arbiter_quotes?: unknown; payment?: Payment };
        if (JSON.stringify(ot.storage) !== JSON.stringify({ blob: t.blob, size: t.size })) throw new AccordError('forbidden', 'the file is not from our quote');
        const p = ot.payment;
        if (p?.mode !== 'chain-escrow' || !this.o.chains.includes(p.chain as Did) || p.currency !== t.price_per_check.currency) throw new AccordError('forbidden', 'payment must go through a trusted network, in our currency');
        if (!samePlan(p.plan, storagePlan(t)) || p.keys?.storage !== t.deal_key || JSON.stringify(p.pay_to?.storage) !== JSON.stringify(t.pay_to)) throw new AccordError('forbidden', 'the storage\'s plan, key or address is not ours');
        const fees = new Map<Did, number>();
        for (const aq of (Array.isArray(ot.arbiter_quotes) ? ot.arbiter_quotes : []) as Quote[]) { const v = verifyQuote(aq, { to: offer.author }); if (v.ok && t.arbiters.includes(aq.issuer)) fees.set(aq.issuer, feeOf(aq)); }
        const pick = pickArbiter([...fees].filter(([, f]) => f <= t.arbiter_fee_max).map(([d]) => d), storageSeed(q.id));
        if (!pick || offer.roles.arbiter !== pick || !offer.quotes.some(x => x.issuer === pick)) throw new AccordError('forbidden', 'the arbiter must be drawn by lot from the common ones');
      },
    };
  }
  handlers(): Record<string, MessageHandler> { return this.deals.handlers(); }
}
