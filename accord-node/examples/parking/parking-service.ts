// Example of a parking node (ADR 0109, profile parking/v0): a space is held by a paid offer, entry and exit are meetings at
// the gate under a time mark, the bill follows the tariff from the quote. The parking does not know who the driver is: the deal is enough for it.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, replyTo, offerId, type Did, type Json, type HashId, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink, type TrustView, writeJson } from 'accord-core';
import { commitAmount, type DealEvent, type SumOpening, factBy } from '../../../accord-chain/src/index.ts';
import { payBy, acceptedUntil, type Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, PAYOUT, MT, DEFAULT_FEE_CAP, parkingPlan, samePlan, checkArbiter, capOf, feeOf, markHash, markId, type Mark, type ParkingPayment, type PlanParams, type QuoteTerms, type Tariff } from './profile.ts';

export interface ParkingOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  lot: string; places: number; tariff: Tariff; timing: PlanParams;
  /** Accept drivers by power of attorney (ADR 0096): whose passports we trust. */
  trust?: () => TrustView;
  log?: (s: string) => void;
}
interface Stay { driver: Did; terms: QuoteTerms; paid?: boolean; pending?: Mark; entry?: Mark; exit?: Mark }

export class Parking {
  constructor(readonly node: Node, readonly opts: ParkingOptions) { mkdirSync(this.dir, { recursive: true }); this.tariff = opts.tariff; }
  /** Current tariff: applies to new quotes; parked cars keep the one they had at entry. */
  tariff: Tariff;
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'parking'); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  stay(id: string): Stay | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Stay : null; }
  private save(id: string, s: Stay) { writeJson(this.file(id), s); }
  private must(id: string): Stay { const s = this.stay(id); if (!s?.paid) throw new Error('the stay is not paid'); return s; }
  private takenFile() { return join(this.dir, 'taken.json'); }
  /** Spaces by deal: null — taken; a time — accepted but not concluded yet, held till then. */
  private taken(): Record<string, number | null> { return existsSync(this.takenFile()) ? Object.fromEntries(Object.entries(JSON.parse(readFileSync(this.takenFile(), 'utf8')) as Record<string, number | null>).filter(([, until]) => until === null || until > Date.now())) : {}; }
  private take(id: string, until: number | null) { writeJson(this.takenFile(), { ...this.taken(), [id]: until }); }
  get free() { return this.opts.places - Object.keys(this.taken()).length; }
  private release(id: string) { const { [id]: _, ...rest } = this.taken(); writeJson(this.takenFile(), rest); }

  behavior(): DealBehavior {
    return {
      ...(this.opts.trust ? { powers: this.node.powerCheck(this.opts.trust) } : {}),
      quote: async req => {
        if ((req.body as { lot?: unknown } | null)?.lot !== this.opts.lot) throw new AccordError('not_found', 'we have no such parking');
        if (this.free < 1) throw new AccordError('conflict', 'no spaces');
        const terms: QuoteTerms = { lot: this.opts.lot, tariff: this.tariff, plan: this.opts.timing, cap: capOf(this.tariff, this.opts.timing.max_ms),
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(), pay_by: payBy() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('parking') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the parking here');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,driver,parking') throw new AccordError('forbidden', 'roles: arbiter,driver,parking');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as QuoteTerms, p = (offer.terms as unknown as { payment?: ParkingPayment }).payment;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if (p.currency !== qt.tariff.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the tariff');
        try { checkArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, parkingPlan(qt.plan))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.parking !== qt.deal_key || JSON.stringify(p.pay_to?.parking) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
        if (this.free < 1) throw new AccordError('conflict', 'no spaces');
        this.take(offerId(offer), acceptedUntil(offer));
      },
      concluded: async a => {
        const id = offerId(a.offer);
        this.take(id, null);
        this.save(id, { driver: a.offer.roles.driver!, terms: a.offer.quotes.find(x => x.issuer === this.did)!.terms as unknown as QuoteTerms });
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        const offer = this.node.deals().deal(e.escrow as HashId)?.agreement.offer, s = this.stay(e.escrow);
        if (!offer || !s) return;
        if (e.kind === 'closed' || e.kind === 'unpaid' || factBy(e, 'left', 'parking')) this.release(e.escrow);
        if (e.kind === 'line' && e.line?.payout === PAYOUT.fee && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner)) {
          if (e.line.opening.cap !== s.terms.cap) { this.opts.log?.(`the cap for ${e.escrow} is wrong — not letting in`); return; }
          this.save(e.escrow, { ...s, paid: true });
          if (this.node.hasLine(e.escrow, PAYOUT.arbiter, 'parking')) return;
          const t = offer.terms as Record<string, Json>, p = t.payment as unknown as ParkingPayment;
          const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
          const fee = ((aq.terms as Record<string, Json>).fee as unknown as { amount: number }).amount;
          const r = await this.node.deposit(e.escrow as HashId, 'parking', p.currency, [{ payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
          if (!r.ok) this.opts.log?.(`arbiter guarantee not deposited: ${(r as { error?: string }).error}`);
        }
      },
    };
  }

  /** Gate mark: at entry — the time, at exit — also the bill by the tariff from the quote. */
  mark(id: HashId, kind: Mark['kind'], at = new Date()): Mark {
    const s = this.must(id);
    if (kind === 'exit' && !s.entry) throw new Error('the car never entered');
    const fee = kind === 'exit' ? Math.min(s.terms.cap, feeOf(s.terms.tariff, at.getTime() - Date.parse(s.entry!.at))) : 0;
    const m: Mark = { kind, lot: this.opts.lot, at: at.toISOString(), ...(kind === 'exit' ? { since: s.entry!.at, fee, sum: commitAmount(fee) } : {}) };
    this.save(id, { ...s, pending: m });
    return m;
  }
  private async pass(id: HashId, m: Mark, cosign: Json | null) {
    const sum: Record<string, { value: number; to: Did[]; commit: SumOpening }> = m.sum ? { fee: { value: m.fee!, to: [this.must(id).driver, this.did], commit: m.sum } } : {};
    const r = await this.node.fact(id, m.kind === 'entry' ? 'entered' : 'left', { about: markHash(m), act: markId(m), ...(cosign ? { cosign } : {}) }, 'parking', sum);
    if (r.ok) { const { pending: _p, ...rest } = this.must(id); this.save(id, { ...rest, [m.kind]: m }); }
    return r;
  }
  /** Gate: a meeting with the driver's device under the mark. Cars are let in and out only after the network's reply. */
  async gate(id: HashId, kind: Mark['kind'], link: ProximityLink) {
    const m = this.mark(id, kind);
    return this.pass(id, m, await this.node.meet(id, link, { with: 'driver', role: 'parking', about: markHash(m) }) as unknown as Json);
  }
  /** Left without confirming the exit (the phone died): a bill without a signature — the driver has a term to object. */
  leftUnconfirmed(id: HashId) { return this.pass(id, this.mark(id, 'exit'), null); }

  /** parking.mark: the driver collects the mark they are about to confirm (or an already recorded exit). */
  handlers(): Record<string, MessageHandler> {
    return {
      [MT.mark]: async env => {
        const s = this.stay(String((env.body as { agreement?: unknown } | null)?.agreement ?? ''));
        if (!s || s.driver !== env.from) throw new AccordError('forbidden', 'this is not your stay');
        return replyTo(this.node.keys, env, { type: MT.mark, body: { mark: (s.pending ?? s.exit ?? s.entry ?? null) as unknown as Json } });
      },
    };
  }
}
