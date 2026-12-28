// Search subscription (spec 03 §Search subscription, ADR 0055): plans are an accord.pricing record in the indexer's journal,
// a pass is issued to the agent's one-time key. The one who searches pays; participant registration and ranking are not for sale.
// How to take payment is up to the indexer (example — a deal through network escrow: examples/search-pass).
import { join } from 'node:path';
import {
  readJson, writeJson, parseTime, signSearchPass, pricingErrors, replyTo, AccordError, RT_PRICING, MT_INDEXER_PRICING, MT_INDEXER_PRICING_LIST, MT_INDEXER_PASS, MT_INDEXER_PASS_ISSUED,
  type Did, type Json, type MessageHandler, type Pricing, type SearchPass, type SearchPlan,
} from 'accord-core';
import type { Indexer, SearchGrant } from './indexer.ts';

/** ref — what the pass was issued for (a deal): the same one does not give a second pass. */
interface Held { pass: SearchPass; used: number; ref?: string }
/** Free searches per hour for everyone together: a new key costs nothing, so the quota per key alone limits no one. */
export const FREE_TOTAL_PER_HOUR = 10_000;
/** Passes that ended longer ago than this are forgotten. */
const KEEP_ENDED_MS = 30 * 86_400_000;

export class SearchAccess {
  /** Free searches over the last hour, in order of time; in memory only (a gift, not an obligation). */
  private free: { from: Did; at: number }[] = [];
  constructor(readonly ix: Indexer, readonly pricing: Pricing, private readonly freeTotal = FREE_TOTAL_PER_HOUR) {
    const e = pricingErrors(pricing);
    if (e.length) throw new Error(`pricing: ${e.join('; ')}`);
  }
  private get file() { return join(this.ix.dir, 'search-passes.json'); }
  private held(): Record<string, Held[]> { return readJson<Record<string, Held[]>>(this.file, {}); }
  private save(h: Record<string, Held[]>) { writeJson(this.file, h); }

  /** Publish the plans (if they changed) and admit to search by them. */
  async use(): Promise<void> {
    const last = (await this.ix.log.list()).filter(r => r.type === RT_PRICING).at(-1);
    if (JSON.stringify(last?.body) !== JSON.stringify(this.pricing)) await this.ix.log.append({ type: RT_PRICING, body: this.pricing as unknown as Json });
    this.ix.useSearchGate(from => this.grant(from));
  }
  plan(id: string): SearchPlan | null { return this.pricing.plans.find(p => p.id === id) ?? null; }

  /**
   * Issue a pass to the holder's key: whoever takes the payment decides that it is paid. after — extend back to back; ref — what it is issued for:
   * a repeat with the same ref returns the same pass, a new one is a new pass even for a key that already had one.
   */
  issue(holder: Did, planId: string, after?: string, ref?: string): SearchPass {
    const plan = this.plan(planId);
    if (!plan) throw new Error('no such plan');
    const h = this.held(), mine = h[holder] ?? [], have = ref !== undefined && mine.find(x => x.ref === ref);
    if (have) return have.pass;
    const start = Math.max(Date.now(), parseTime(after) ?? 0);
    const pass = signSearchPass(this.ix.keys, { holder, plan: plan.id, from: new Date(start).toISOString(), until: new Date(start + plan.period_ms).toISOString(), searches: plan.searches });
    h[holder] = [...mine, { pass, used: 0, ...(ref !== undefined ? { ref } : {}) }];
    for (const [k, list] of Object.entries(h)) { const keep = list.filter(x => Date.parse(x.pass.until) > Date.now() - KEEP_ENDED_MS); if (keep.length) h[k] = keep; else delete h[k]; }
    this.save(h);
    return pass;
  }
  /** The last pass issued to this key. */
  pass(holder: Did): (SearchPass & { used: number }) | null { const x = this.held()[holder]?.at(-1); return x ? { ...x.pass, used: x.used } : null; }

  /** Admit to search: a valid pass for this key (with searches left) or the free quota. null — allowed. */
  admit(from: Did, now = Date.now()): string | null { const g = this.grant(from, now); return typeof g === 'string' ? g : null; }

  /**
   * The same with a term: { until } — until when the access is valid (end of the pass; for the free quota — an hour).
   * Checking and counting usage are one synchronous step: a single search (each page) and opening a query subscription
   * each consume one search in the same way (spec 03 §Search subscription).
   */
  grant(from: Did, now = Date.now()): SearchGrant {
    const h = this.held(), mine = h[from] ?? [];
    const x = mine.find(x => now >= Date.parse(x.pass.from) && now < Date.parse(x.pass.until) && (x.pass.searches === null || x.used < x.pass.searches));
    if (x) { x.used++; this.save(h); return { until: Date.parse(x.pass.until) }; }
    const lim = this.pricing.free_per_hour;
    if (lim) {
      while (this.free.length && this.free[0]!.at <= now - 3_600_000) this.free.shift();
      if (this.free.length < this.freeTotal && this.free.filter(f => f.from === from).length < lim) { this.free.push({ from, at: now }); return { until: now + 3_600_000 }; }
    }
    return mine.length ? 'the pass has expired or its searches have run out — a subscription is required' : 'search requires a subscription: plans — indexer.pricing';
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_INDEXER_PRICING]: async env => replyTo(this.ix.keys, env, { type: MT_INDEXER_PRICING_LIST, body: this.pricing as unknown as Json }),
      [MT_INDEXER_PASS]: async env => {
        const x = this.held()[env.from]?.at(-1);
        if (!x) throw new AccordError('not_found', 'there is no pass for this key');
        return replyTo(this.ix.keys, env, { type: MT_INDEXER_PASS_ISSUED, body: { pass: x.pass, used: x.used } as unknown as Json });
      },
    };
  }
}
