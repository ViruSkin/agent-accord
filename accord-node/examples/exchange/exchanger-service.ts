// Example: a currency exchanger (profile exchange/v0, ADR 0087). Pairs are in the indexer's catalog, the rate is only in the quote.
// The client locks their currency as a line to the exchanger; the exchanger, having seen the opening of its line (currency and amount as in
// the quote), deposits a line to the client in its own currency — with a proof that the deposit meets the plan's hidden
// condition. The network releases both payouts at once; no such deposit in time — everyone gets back what they paid in. The exchanger holds the amount to pay out for
// a quote and a deal: it does not quote more than it has in the payout currency.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, selectDisclosures, type Did, type Json, type HashId, type PresentationBody, writeJson } from 'accord-core';
import { hex, randomField, type DealEvent, type ShieldedAddress, type TxResult } from '../../../accord-chain/src/index.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, FX_CLAIM, PAYOUT, exchangePlan, exchangeCommit, samePlan, getAmount, type Pair, type Money, type ExchangeQuoteTerms, type ExchangePayment } from './profile.ts';

export interface ExchangerOptions {
  chains: Did[];
  pairs: Pair[];
  /** Term of the exchanger's deposit from the client's lock (plan). */
  deposit_ms: number;
  /** How long the quoted rate is held. */
  quote_ttl_ms?: number;
  log?: (s: string) => void;
}

export class Exchanger {
  /** The amount to pay out that we hold: for a quote (until it expires) and for a deal (until it closes). */
  private held: Map<string, { get: Money; until: number }>;
  private depositing = new Set<string>();
  constructor(readonly node: Node, readonly opts: ExchangerOptions) { this.held = new Map(existsSync(this.file) ? Object.entries(JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, { get: Money; until: number }>) : []); }
  private get file() { return join(this.node.dir, 'held.json'); }
  private saveHeld() { writeJson(this.file, Object.fromEntries(this.held)); }
  get did(): Did { return this.node.did; }

  /** A new rate for a pair: applies to the next quotes; those already issued keep theirs until they expire. */
  setRate(give: string, get: string, rate_e6: number) {
    const p = this.opts.pairs.find(x => x.give === give && x.get === get);
    if (!p) throw new Error(`no pair ${give}→${get}`);
    p.rate_e6 = rate_e6;
  }

  private passport(): PresentationBody {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('the exchanger has no passport');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', FX_CLAIM]) };
  }
  private heldIn(currency: string) {
    const now = Date.now();
    let s = 0;
    for (const [k, h] of this.held) { if (h.until <= now) this.held.delete(k); else if (h.get.currency === currency) s += h.get.amount; }
    return s;
  }

  /**
   * Make the deposit for the client: the quoted amount and currency with a proof of the plan's hidden condition. Overridden only in
   * tests — an exchanger that deposits the wrong thing or nothing.
   */
  protected putDeposit(id: HashId, t: ExchangeQuoteTerms, to: ShieldedAddress): Promise<TxResult> | null {
    return this.node.deposit(id, 'exchanger', t.get.currency, [{ payout: PAYOUT.client, cap: t.get.amount, to }], { min: t.get.amount, salt: t.salt });
  }

  behavior(): DealBehavior {
    const ttl = this.opts.quote_ttl_ms ?? 60_000;
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { give?: Money; get?: unknown };
        const give = b.give;
        if (!give || !Number.isSafeInteger(give.amount) || give.amount <= 0 || typeof give.currency !== 'string' || typeof b.get !== 'string') throw new AccordError('bad_request', '{ give: { amount, currency }, get: "currency" }');
        const pair = this.opts.pairs.find(p => p.give === give.currency && p.get === b.get);
        if (!pair) throw new AccordError('not_found', `we have no pair ${give.currency}→${String(b.get)}`);
        if (give.amount < pair.min || give.amount > pair.max) throw new AccordError('limit', `amount — from ${pair.min} to ${pair.max}`);
        const get: Money = { amount: getAmount(give.amount, pair.rate_e6), currency: pair.get };
        if (get.amount <= 0) throw new AccordError('limit', 'too little to exchange');
        const have = this.node.party?.wallet.balance(pair.get) ?? 0;
        if (have - this.heldIn(pair.get) < get.amount) throw new AccordError('conflict', `we cannot pay out that much ${pair.get} right now`);
        this.held.set(req.id, { get, until: Date.now() + ttl }); this.saveHeld();
        const terms: ExchangeQuoteTerms = { give: { amount: give.amount, currency: give.currency }, get, rate_e6: pair.rate_e6, plan: { deposit_ms: this.opts.deposit_ms },
          salt: hex(randomField()), hold: req.id,
          credential: this.passport() as unknown as Json, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy(ttl + 60_000) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: ttl };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('exchanger')) throw new AccordError('forbidden', 'our quote is not in the offer');
        if (Object.keys(offer.roles).sort().join(',') !== 'client,exchanger') throw new AccordError('forbidden', 'the roles in an exchange are client and exchanger');
        const t = q.terms as unknown as ExchangeQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as ExchangePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted network');
        if (p.currency !== t.give.currency) throw new AccordError('forbidden', 'the client pays in the currency of the quote');
        if (!samePlan(p.plan, exchangePlan({ ...t.plan, commit: exchangeCommit(t.get, t.salt) }))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.exchanger !== t.deal_key || !p.pay_to?.client) throw new AccordError('forbidden', 'the exchanger key must be from our quote and the client address must be in the payment');
        const h = this.held.get(t.hold);
        if (!h || h.until <= Date.now()) throw new AccordError('expired', 'we no longer hold the quoted rate');
        h.until = acceptedUntil(offer); this.saveHeld();
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const t = q.terms as unknown as ExchangeQuoteTerms;
        // the amount to pay out is held for the deal until it closes, not until the quote expires
        this.held.delete(t.hold);
        this.held.set(`deal:${t.hold}`, { get: t.get, until: Number.MAX_SAFE_INTEGER });
        this.saveHeld();
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const q = d.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const t = q.terms as unknown as ExchangeQuoteTerms;
        if (e.kind === 'closed' || e.kind === 'unpaid') { this.held.delete(`deal:${t.hold}`); this.saveHeld(); return; }
        if (e.kind !== 'line' || e.line?.payout !== PAYOUT.exchanger || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        const op = e.line.opening;
        if (op.currency !== t.give.currency || op.cap !== t.give.amount) { this.opts.log?.(`the payment for ${e.escrow} is wrong — not making the deposit`); return; }
        // repeated event (snapshot after connecting): the deposit is already there or being made — do not make it twice
        if (this.node.hasLine(e.escrow, PAYOUT.client, 'exchanger') || this.depositing.has(e.escrow)) return;
        const p = (d.agreement.offer.terms as Record<string, Json>).payment as unknown as ExchangePayment;
        this.depositing.add(e.escrow);
        try {
          const r = await this.putDeposit(e.escrow as HashId, t, p.pay_to.client!);
          if (r) this.opts.log?.(r.ok ? `exchange ${e.escrow}: deposited ${t.get.amount} ${t.get.currency}` : `deposit for ${e.escrow} not accepted: ${r.error}`);
        } catch (err) { this.opts.log?.(`deposit for ${e.escrow} not built: ${(err as Error).message}`); }
        finally { this.depositing.delete(e.escrow); }
      },
      replay: true,
    };
  }
}

/** The exchanger's profile and its pairs — to the indexer's catalog (schema exchange). The catalog has no rate. */
export async function publishPairs(x: Exchanger, indexer: Did, card: { name: string; description?: string }) {
  await x.node.publish(indexer, 'exchange', 'exchange.desk', card as unknown as Json);
  for (const p of x.opts.pairs) await x.node.publish(indexer, 'exchange', 'exchange.pair', { pair: `${p.give}-${p.get}`, give: p.give, get: p.get, min: p.min, max: p.max } as unknown as Json);
}
