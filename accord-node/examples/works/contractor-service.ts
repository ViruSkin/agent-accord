// Example of a contractor node (ADR 0036, profile works/v0): a home repairer or a remote contractor. An estimate by stages
// on request, work permits in the passport, acceptance only by the profile's plan with an arbiter drawn by lot, a guarantee of the arbiter's
// fee, an act for each stage with photos or files, stage delivery, stopping the work. Long works (more than 4 stages):
// the first deal holds a continuation line, the client moves it into the continuation deal, which we name with the fact
// continue (ADR 0094) — the whole amount is locked from the start.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, offerId, AccordError, replyTo, toB64u, blobId, selectDisclosures, type Did, type Json, type HashId, type TrustFeed, type ArbiterFeeCap, type Quote, type MessageHandler, type ProximityLink, writeJson } from 'accord-core';
import type { DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { nodeBidder } from '../../src/auction.ts';
import type { Bidder } from 'accord-core';
import { PROFILE, MAX_STAGES, LONG_HEAD, nextMax, continueTerms, TRADES, PERMIT, DEFAULT_FEE_CAP, contractPlan, arbiterPayout, earnestOk, stageLines, samePlan, checkWorksArbiter, actHash, ev, pricesOk, scaleTo, type TenderAbout,
  type Trade, type Stage, type Act, type Money, type ContractorQuoteTerms, type PricePart, type WorksPayment } from './profile.ts';

/** Estimate: stages with a price and a term in days. null — we do not take this work. Each contractor has its own (an example is in the tests). */
export type Estimate = (req: { trade: Trade; job: string }) => { title: string; price: Money; days: number; on_site?: boolean }[] | null;

export interface ContractorOptions {
  chains: Did[];
  trades: Trade[];
  estimate: Estimate;
  /** Trusted accreditors — arbiters (a live list). */
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  /** Length of a day (seconds in tests), margin for a stage deadline, term for the client's review of a stage. */
  day_ms?: number; grace_ms?: number; accept_ms?: number;
  /** Warranty after delivery (ADR 0042): warranty days, days to fix, retention from the last stage in basis points. */
  warranty?: { days: number; fix_days: number; bp: number };
  /** We agree to a preliminary agreement (ADR 0079): earnest money — a share of the first stage, days until the rest and until the counter-earnest. */
  earnest?: { bp: number; due_days: number; counter_days: number };
  log?: (s: string) => void;
}

/** What the contractor keeps about a deal: stages, acts and result files. */
interface DealFile { trade: Trade; stages: Stage[]; acts: (Act | null)[]; files: Record<string, string>; earnest?: number; paid?: boolean }

export class Contractor {
  private readonly paidFns = new Map<string, (() => void)[]>();
  /** The work is paid (the rest is paid in) — it can start: an event, not polling. */
  whenFunded(id: HashId): Promise<void> {
    if (this.funded(id)) return Promise.resolve();
    return new Promise(r => this.paidFns.set(id, [...(this.paidFns.get(id) ?? []), r]));
  }
  private markPaid(id: string, d: DealFile) { this.saveDeal(id, { ...d, paid: true }); for (const f of this.paidFns.get(id) ?? []) f(); this.paidFns.delete(id); }
  constructor(readonly node: Node, readonly opts: ContractorOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'works'); }
  private get day() { return this.opts.day_ms ?? 86_400_000; }
  private dealFile(id: string): DealFile | null { const p = join(this.dDir, `${id.replace(':', '-')}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as DealFile : null; }
  private saveDeal(id: string, d: DealFile) { writeJson(join(this.dDir, `${id.replace(':', '-')}.json`), d); }

  private bidderX: Bidder | null = null;
  /** Tender participant (ADR 0084): the node bids the price of its work. */
  get bidder(): Bidder { return this.bidderX ??= nodeBidder(this.node); }
  /**
   * A bid on a client's tender: the work in the lot is ours (type of work, permit, there is an estimate); the default price is our estimate,
   * not above the client's ceiling.
   */
  async bidTender(o: { organizer: Did; url: string; lot: string; chain: { did: Did; url: string }; arbiters: { trusted: { did: Did; url: string }[] }; amount?: number }) {
    const c = await this.bidder.quoteLot(o);
    const a = c.terms.lot.about as unknown as TenderAbout | undefined;
    if (!c.terms.lot.reverse || !a || !this.opts.trades.includes(a.trade) || !this.permitted(a.trade)) throw new Error('this is not a tender for our kind of work');
    const est = this.opts.estimate({ trade: a.trade, job: a.job });
    if (!est?.length) throw new Error('no estimate can be made from this description');
    const amount = o.amount ?? est.reduce((s, x) => s + x.price.amount, 0);
    const id = await this.bidder.place(c, { amount, chain: o.chain, arbiters: o.arbiters });
    writeJson(this.tendersFile, { ...this.tenders(), [o.lot]: a });
    return id;
  }
  private get tendersFile() { return join(this.dDir, 'tenders.json'); }
  /** The work of each tender we bid on. */
  private tenders(): Record<string, TenderAbout> { return existsSync(this.tendersFile) ? JSON.parse(readFileSync(this.tendersFile, 'utf8')) : {};
  }

  /** Work permit — in our passport: without it we do not take work that needs a permit. */
  private permitted(trade: Trade): boolean {
    const p = PERMIT[trade];
    return !p || !!this.node.credentialState()?.disclosures?.some(d => d.name === p && d.value === true);
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { trade?: unknown; job?: unknown; change_of?: unknown; preliminary?: unknown; lot?: unknown; continues?: unknown };
        // continuation of long works: stages and prices from the first deal, only for its client, while it is not closed
        if (b.continues !== undefined) return this.continueQuote(req.id, req.from, b.continues);
        // by the result of a tender: only for the organizer, only a result we won and verified, the work is from the lot
        let tender: { lot: string; price: number } | undefined;
        if (b.lot !== undefined) {
          const w = typeof b.lot === 'string' ? this.bidder.won(b.lot) : null;
          if (!w || w.bid.organizer !== req.from || b.change_of !== undefined || b.preliminary === true) throw new AccordError('forbidden', 'we did not win this tender of yours');
          const about = this.tenders()[w.bid.lot];
          if (!about || about.trade !== b.trade || about.job !== b.job) throw new AccordError('forbidden', 'the estimate is only for the work from the tender');
          tender = { lot: w.bid.lot, price: w.bid.amount };
        }
        const eo = this.opts.earnest;
        if (b.preliminary === true && (!eo || b.change_of !== undefined)) throw new AccordError('forbidden', 'we do not offer a preliminary agreement');
        // change order: only for the client of work that is started and not closed
        if (b.change_of !== undefined) {
          const pd = typeof b.change_of === 'string' ? this.node.deals().deal(b.change_of as HashId) : null;
          if (!pd || pd.agreement.offer.profile !== PROFILE || pd.agreement.offer.roles.client !== req.from) throw new AccordError('forbidden', 'we have no such work with you');
          if (this.node.party?.deal(pd.id)?.closed !== false) throw new AccordError('forbidden', 'the work is already closed — a new order is needed');
        }
        const trade = b.trade as Trade;
        if (!TRADES.includes(trade) || !this.opts.trades.includes(trade)) throw new AccordError('not_found', 'we do not do this kind of work');
        if (typeof b.job !== 'string' || !b.job.trim() || b.job.length > 4000) throw new AccordError('bad_request', '{ trade, job: description of the work }');
        if (!this.permitted(trade)) throw new AccordError('forbidden', 'no permit for this kind of work');
        const est0 = this.opts.estimate({ trade, job: b.job });
        if (!est0?.length) throw new AccordError('not_found', 'no estimate can be made from this description');
        const scaled = tender ? scaleTo(est0.map(s => s.price), tender.price) : null;
        const est = scaled ? est0.map((s, i) => ({ ...s, price: scaled[i]! })) : est0;
        const wr = this.opts.warranty;
        // long works: more than MAX_STAGES stages — the first deal and a continuation (the warranty is in the continuation; not by tender and not a change order)
        const long = est.length > MAX_STAGES - (wr ? 1 : 0);
        if (long && (tender || b.change_of !== undefined || est.length > LONG_HEAD + nextMax(wr))) throw new AccordError('internal', `the estimate has more than ${LONG_HEAD + nextMax(wr)} stages or is for long works by tender`);
        const toStages = (xs: typeof est) => { let due = 0; return xs.map(s => { due += s.days * this.day; return { title: s.title, due_ms: due + (this.opts.grace_ms ?? this.day), accept_ms: this.opts.accept_ms ?? 3 * this.day, ...(s.on_site ? { on_site: true as const } : {}) }; }); };
        const stages: Stage[] = toStages(long ? est.slice(0, LONG_HEAD) : est), next = long ? toStages(est.slice(LONG_HEAD)) : undefined;
        const total = est.reduce((s, x) => s + x.price.amount, 0), cur = est[0]!.price.currency;
        // the warranty retention comes from the price of the last stage: the client's total is the same
        const keep = wr ? Math.floor(total * wr.bp / 10_000) : 0;
        const prices = est.map((s, i) => i === est.length - 1 ? { ...s.price, amount: s.price.amount - keep } : s.price);
        const price: PricePart = { stages: long ? prices.slice(0, LONG_HEAD) : prices, total: { amount: total, currency: cur }, ...(keep ? { retention: { amount: keep, currency: cur } } : {}),
          ...(long ? { next: prices.slice(LONG_HEAD) } : {}) };
        if (!pricesOk(price, stages, next)) throw new AccordError('internal', 'estimate: prices must be in one currency and above zero');
        const c = this.node.credentialState();
        if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'the contractor has no passport');
        const show = ['human', 'legal_name', 'organization', ...Object.values(PERMIT)].filter((x): x is string => !!x);
        const terms: ContractorQuoteTerms = { trade, job: b.job, stages, prices: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, show) },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(),
          ...(wr ? { warranty: { ms: wr.days * this.day, fix_ms: wr.fix_days * this.day } } : {}),
          ...(b.preliminary === true && eo ? { earnest: { amount: Math.floor(prices[0]!.amount * eo.bp / 10_000), due_ms: eo.due_days * this.day, counter_ms: eo.counter_days * this.day } } : {}),
          ...(b.change_of !== undefined ? { change_of: b.change_of as HashId } : {}), ...(tender ? { tender: tender.lot } : {}), ...(next ? { next } : {}) };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('contractor') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'we are only the contractor in this deal');
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,client,contractor') throw new AccordError('forbidden', 'roles: client, contractor and arbiter');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as ContractorQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as WorksPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        if (((offer.terms as Record<string, Json>).change_of ?? null) !== (qt.change_of ?? null)) throw new AccordError('forbidden', 'the change order must be for the work in our quote');
        if (((offer.terms as Record<string, Json>).continues ?? null) !== (qt.continues ?? null)) throw new AccordError('forbidden', 'the continuation must be of the work in our quote');
        const parentId = qt.change_of ?? qt.continues;
        const parentArb = parentId ? this.node.deals().deal(parentId)?.agreement.offer.roles.arbiter : undefined;
        try { checkWorksArbiter(offer, q, this.opts.arbiters, parentArb); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        const price = await unseal(qt.prices as never, this.node.keys) as unknown as PricePart;
        if (p.currency !== price.total.currency) throw new AccordError('forbidden', 'the payment must be in the currency of the price');
        if (!earnestOk(qt, price) || !samePlan(p.plan, contractPlan(qt, price.total.amount))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.contractor !== qt.deal_key || JSON.stringify(p.pay_to?.contractor) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
      },
      // the continuation of long works is concluded — name it in the first deal: the client moves the continuation line there
      concluded: async a => {
        const t = a.offer.terms as unknown as { continues?: HashId; payment: WorksPayment };
        if (!t.continues) return;
        const r = await this.node.fact(t.continues, 'continue', { moves: [{ escrow: offerId(a.offer), terms: continueTerms(t.payment) }] } as unknown as Record<string, Json>, 'contractor');
        this.opts.log?.(r.ok ? `continuation of ${t.continues} named` : `continuation not named: ${r.error}`);
      },
      replay: true,
      escrow: async (e: DealEvent) => {
        if (e.kind !== 'line' || !e.line || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const offer = d.agreement.offer, p = (offer.terms as unknown as { payment: WorksPayment }).payment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const qt = q.terms as unknown as ContractorQuoteTerms;
        const k = e.line.payout;
        const price = await unseal(qt.prices as never, this.node.keys) as unknown as PricePart;
        const A = arbiterPayout(qt), E = qt.earnest?.amount ?? 0;
        const aq = ((offer.terms as Record<string, Json>).arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const guarantee = { payout: A, cap: ((aq.terms as Record<string, Json>).fee as unknown as Money).amount, to: p.pay_to.arbiter! };
        // preliminary agreement: the earnest money arrived — the counter-earnest and the guarantee of the arbiter's fee
        if (qt.earnest && k === A + 1) {
          if (this.node.hasLine(e.escrow, A, 'contractor')) return;
          if (e.line.opening.cap !== E) { this.opts.log?.(`the earnest money for ${e.escrow} is wrong`); return; }
          if (!this.dealFile(e.escrow)) this.saveDeal(e.escrow, { trade: qt.trade, stages: qt.stages, acts: qt.stages.map(() => null), files: {}, earnest: E });
          const r = await this.node.deposit(e.escrow as HashId, 'contractor', p.currency, [{ payout: A + 2, cap: E, to: p.pay_to.client! }, guarantee]).catch(err => ({ ok: false, error: (err as Error).message }));
          this.opts.log?.(r.ok ? `work for ${e.escrow}: earnest money received, counter-earnest deposited` : `counter-earnest not deposited: ${(r as { error?: string }).error}`);
          return;
        }
        const want = stageLines(price, qt.earnest);
        if (k >= want.length) return;
        if (e.line.opening.cap !== want[k]) { this.opts.log?.(`the payment of line ${k + 1} for ${e.escrow} is wrong — not working`); return; }
        if (k !== 0) return;
        if (qt.earnest) { const d = this.dealFile(e.escrow); if (d && !d.paid) this.markPaid(e.escrow, d); return; }
        // repeat after connecting: already paid — the acts stay; the guarantee is deposited once
        if (!this.dealFile(e.escrow)?.paid) this.markPaid(e.escrow, { trade: qt.trade, stages: qt.stages, acts: qt.stages.map(() => null), files: {} });
        if (this.node.hasLine(e.escrow, A, 'contractor')) return;
        // guarantee of the arbiter's fee: if we turn out to be wrong, we pay
        const r = await this.node.deposit(e.escrow as HashId, 'contractor', p.currency, [guarantee]).catch(err => ({ ok: false, error: (err as Error).message }));
        this.opts.log?.(r.ok ? `work for ${e.escrow} paid, arbiter guarantee deposited` : `guarantee not deposited: ${(r as { error?: string }).error}`);
      },
    };
  }

  /** Estimate of the continuation of long works: stages and prices from the first deal (not new ones), the same arbiter. */
  private async continueQuote(reqId: string, from: Did, continues: unknown) {
    const pd = typeof continues === 'string' ? this.node.deals().deal(continues as HashId) : null;
    if (!pd || pd.agreement.offer.profile !== PROFILE || pd.agreement.offer.roles.client !== from) throw new AccordError('forbidden', 'we have no such work with you');
    if (this.node.party?.deal(pd.id)?.closed !== false) throw new AccordError('forbidden', 'the work is already closed');
    const pq = pd.agreement.offer.quotes.find(x => x.issuer === this.did)!, pt = pq.terms as unknown as ContractorQuoteTerms;
    if (!pt.next) throw new AccordError('forbidden', 'this work has no continuation');
    const pp = await unseal(pt.prices as never, this.node.keys) as unknown as PricePart;
    const keep = pp.retention?.amount ?? 0;
    const price: PricePart = { stages: pp.next!, total: { amount: pp.next!.reduce((s, m) => s + m.amount, 0) + keep, currency: pp.total.currency }, ...(pp.retention ? { retention: pp.retention } : {}) };
    const terms: ContractorQuoteTerms = { ...(pt.warranty ? { warranty: pt.warranty } : {}), trade: pt.trade, job: pt.job, stages: pt.next, prices: await seal(price as unknown as Json, [from, this.did]) as unknown as Json,
      credential: pt.credential, arbiters: pt.arbiters, arbiter_fee_cap: pt.arbiter_fee_cap, require_arbiter: true,
      deal_key: this.node.dealKey(`quote:${reqId}`), pay_to: this.node.payTo(), continues: pd.id };
    return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
  }

  /** Whether the work is paid (the first stage is locked with the right amount) — it can start. Under a preliminary agreement — when the rest is paid in. */
  funded(id: HashId): boolean { return !!this.dealFile(id)?.paid; }
  /** Withdraw from a preliminary agreement before the rest is paid: the client gets the earnest money back and the counter-earnest. */
  withdraw(id: HashId, reason: string) { return this.node.fact(id, 'withdraw', { reason }); }

  /** Stage act: what was done, photos (hashes) and result files. We keep the files and give them to the client with the act. */
  stageAct(id: HashId, stage: number, o: { summary: string; photos?: string[]; files?: { name: string; data: Uint8Array }[] }): Act {
    const d = this.dealFile(id);
    if (!d?.paid) throw new Error('the work is not paid');
    if (stage < 0 || stage >= d.stages.length) throw new Error('no such stage');
    const act: Act = { stage, title: d.stages[stage]!.title, summary: o.summary, photos: o.photos ?? [],
      files: (o.files ?? []).map(f => ({ name: f.name, id: blobId(f.data) })), at: new Date().toISOString() };
    for (const f of o.files ?? []) d.files[blobId(f.data)] = toB64u(f.data);
    d.acts[stage] = act;
    this.saveDeal(id, d);
    return act;
  }
  /** Deliver a stage: the fact done_k with the act hash. Then — the client's acceptance or silence (accept_ms). */
  report(id: HashId, stage: number) {
    const d = this.dealFile(id), act = d?.acts[stage];
    if (!act) throw new Error('the stage act comes first');
    if (d!.stages[stage]!.on_site) throw new Error('this stage is handed over on site — by a meeting with the client');
    return this.node.fact(id, ev('done', stage), { about: actHash(act) });
  }
  /**
   * On-site handover (ADR 0076): a meeting with the client over the near channel under the act hash, then the fact done_k with the meeting
   * proof. The network checks the client's signature and that it is under the same act; this also accepts the stage.
   */
  async handOver(id: HashId, stage: number, link: ProximityLink) {
    const d = this.dealFile(id), act = d?.acts[stage];
    if (!act) throw new Error('the stage act comes first');
    if (!d!.stages[stage]!.on_site) throw new Error('this stage is not handed over on site');
    const cosign = await this.node.meet(id, link, { with: 'client', role: 'contractor', about: actHash(act) });
    return this.node.fact(id, ev('done', stage), { about: actHash(act), cosign: cosign as unknown as Json }, 'contractor');
  }
  /** Fix a defect claimed within the warranty term: the fact `fixed`; then — the client's acceptance or silence. */
  fixDefect(id: HashId, summary: string) { return this.node.fact(id, 'fixed', { summary }); }
  /** Swap a result file (only to test that the client's agent notices it). */
  tamper(id: HashId, fileId: string, data: Uint8Array) { const d = this.dealFile(id)!; d.files[fileId] = toB64u(data); this.saveDeal(id, d); }
  /** Stop the work: undelivered stages are cancelled, the money for them goes to the client. */
  stop(id: HashId, reason: string) { return this.node.fact(id, 'stop', { reason }); }

  /**
   * Message works.act: the client of this deal collects the stage acts and result files to check them before
   * acceptance. Others are refused.
   */
  handlers(): Record<string, MessageHandler> {
    return {
      'works.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        const d = this.node.deals().deal(id);
        if (!d || d.agreement.offer.roles.client !== env.from) throw new AccordError('forbidden', 'this is not your order');
        const f = this.dealFile(id);
        return replyTo(this.node.keys, env, { type: 'works.act', body: { acts: (f?.acts ?? []) as unknown as Json, files: (f?.files ?? {}) as unknown as Json } });
      },
    };
  }
}

/** Publish the profile and types of work in the indexer's catalog (schema works). */
export async function publishServices(c: Contractor, indexer: Did, card: { name: string; kind: 'company' | 'private'; description?: string },
  services: { trade: Trade; title: string; price_from: Money; location?: { lat_e6: number; lon_e6: number }; radius_m?: number; remote: boolean }[]) {
  await c.node.publish(indexer, 'works', 'works.contractor', card as unknown as Json);
  for (const s of services) await c.node.publish(indexer, 'works', 'works.service', { code: s.trade, ...s } as unknown as Json);
}
