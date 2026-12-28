// Insurer framework: takes on the risk of a party to a deal for a premium. The obligation is secured
// by its own deposit in the deal's shielded escrow (the 'indemnity' line): the insured claims it on
// a fact of an independent party (an arbiter's ruling), so there is no need to check the insurer's solvency.
// The coverage and the premium are sealed for the buyer, the insured and the insurer: the courier does not see them.
// The insurer is an organization: built on the node framework (accord-node). spec: 05 (payouts from a role's deposit), 06 §Insurer.
// The coverage is deposited only when (spec 06 §Insurer, §Dispute) the insured has deposited a premium of at least the quoted one and the arbiter's
// fee is secured by another party's deposit — otherwise there may be no ruling on which the indemnity is paid.
import { join } from 'node:path';
import { AccordError, isDid, readJson, writeJson, percentFee, seal, unseal, isSealed, type PercentTariff, type Did, type Json, type Cond, type Offer, type HashId } from 'accord-core';
import { seatOf, type DealEvent, type PlanPublic, type ShieldedAddress } from '../../accord-chain/src/index.ts';

interface ChainPayment { mode: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress>; currency: string }
const paymentOf = (offer: Offer) => (offer.terms as { payment?: ChainPayment } | null)?.payment;
interface Part { coverage: { amount: number; currency: string }; premium: { amount: number; currency: string } }
import { Node, type DealBehavior } from '../../accord-node/src/index.ts';

export const INSURER_ROLE = 'insurer';

/** Tariff: a percentage of the coverage (in hundredths of a percent), at least min and at most max. The premium is private — only the parties see it. */
export type InsurerTariff = PercentTariff;
export interface InsurerConfig { tariff: InsurerTariff; /** Largest coverage in one deal. */ max_coverage: number;
  /** Arbiters we trust: an indemnity only by their ruling (spec 06 §Insurer). */ arbiters?: Did[] }
/** What to extend the behavior with: a live list of trusted arbiters (for example, from accreditors' journals — by subscription) and a log. */
export interface InsurerOptions { arbiters?: readonly Did[]; log?: (s: string) => void }

/** A shielded escrow line as a party sees it (the opening is there only if the line is for us). */
export interface CoverLine { payout: number; funder: string; opening: { cap: number; currency: string } | null }
/** Readiness to deposit the coverage: ready — go ahead; reason — we never will (wrong premium); otherwise we wait for the deposits. */
export type CoverState = { ready: true; claim: number } | { ready: false; reason?: string };

/** Condition a implies b: it equals b or one of the branches of b = { any: [...] } (a conservative check). */
function implies(a: Cond, b: Cond): boolean {
  if (JSON.stringify(a) === JSON.stringify(b)) return true;
  return 'any' in b && Array.isArray(b.any) && b.any.some(x => implies(a, x));
}

/**
 * Whether the coverage may be deposited (spec 06 §Insurer): the premium from the insured's deposit is already in and is at least the quoted one,
 * and the arbiter's fee (the role whose ruling releases the indemnity) is secured by another party's deposit, not ours.
 * We cannot see the amounts of the arbiter's lines — the arbiter checks them itself; we check that the line exists.
 */
export function coverageState(plan: PlanPublic, lines: readonly (CoverLine | null | undefined)[], o: { insuredRole: string; premium: number; currency: string }): CoverState {
  const ls = lines.filter((l): l is CoverLine => !!l);
  if (ls.some(l => l.funder === INSURER_ROLE)) return { ready: false };
  const premiumIx = plan.payouts.findIndex(x => x.to === INSURER_ROLE && x.from_deposit === o.insuredRole);
  const claimIx = plan.payouts.findIndex(x => x.from_deposit === INSURER_ROLE);
  if (premiumIx < 0 || claimIx < 0) return { ready: false, reason: 'the plan has no premium or indemnity' };
  const premium = ls.find(l => l.payout === premiumIx && l.funder === o.insuredRole);
  if (!premium) return { ready: false };
  if (!premium.opening) return { ready: false, reason: 'the premium line is not for us' };
  if (premium.opening.currency !== o.currency) return { ready: false, reason: `the premium is not in the quote currency (${premium.opening.currency})` };
  if (premium.opening.cap < o.premium) return { ready: false, reason: `the premium ${premium.opening.cap} is less than the quoted ${o.premium}` };
  const arbiterRole = (plan.payouts[claimIx]!.release as { by?: string }).by;
  const fee = plan.payouts.map((x, i) => ({ x, i })).filter(({ x }) => x.to === arbiterRole && (x.from_deposits || (x.from_deposit && x.from_deposit !== INSURER_ROLE))).map(({ i }) => i);
  if (!ls.some(l => fee.includes(l.payout) && l.funder !== INSURER_ROLE)) return { ready: false };
  return { ready: true, claim: claimIx };
}

/** The indemnity is released only by a fact of another party (not ours and not the insured's) — for example, by an arbiter's ruling. */
function independentRelease(c: Cond, who: (role: string) => Did[], me: Did, insured: Did): boolean {
  if (!('fact' in c && 'by' in c) || typeof c.by !== 'string') return false;
  const ds = who(c.by);
  return ds.length > 0 && !ds.includes(me) && !ds.includes(insured);
}

export class Insurer {
  private constructor(readonly node: Node) {}

  static async init(dir: string, config: { public_url?: string | null; name?: string; tariff?: InsurerTariff; max_coverage?: number; arbiters?: Did[] } = {}): Promise<Insurer> {
    await Node.init(dir, { public_url: config.public_url ?? null, ...(config.name ? { name: config.name } : {}) });
    writeJson(join(dir, 'insurer.json'), { tariff: config.tariff ?? { bp: 0, min: 0, max: 0, currency: 'RUB' }, max_coverage: config.max_coverage ?? 0, arbiters: config.arbiters ?? [] });
    return Insurer.open(dir);
  }
  static async open(dir: string): Promise<Insurer> { return new Insurer(await Node.open(dir)); }
  get did(): Did { return this.node.did; }

  config(): InsurerConfig {
    return readJson<InsurerConfig>(join(this.node.dir, 'insurer.json'), { tariff: { bp: 0, min: 0, max: 0, currency: 'RUB' }, max_coverage: 0 });
  }

  /** Terms from our quote (sealed for us too). */
  private async part(q: { terms: Json }): Promise<Part | null> {
    const s = (q.terms as { sealed?: unknown }).sealed;
    if (!isSealed(s)) return null;
    try { return await unseal(s, this.node.keys) as unknown as Part; } catch { return null; }
  }

  /** Coverages deposited and the queue of checks: deal events are handled one at a time so as not to deposit the coverage twice. */
  private covered = new Set<string>();
  private coverQueue: Promise<void> = Promise.resolve();

  /** Deposit the coverage if the premium and the arbiter's fee are already secured (called on deal events, not on a timer). */
  private async cover(id: HashId, log?: (s: string) => void): Promise<void> {
    if (this.covered.has(id)) return;
    const node = this.node, d = node.deals().deal(id), view = node.party?.deal(id);
    if (!d || !view || view.closed) return;
    const offer = d.agreement.offer, p = paymentOf(offer);
    const q = offer.quotes.find(x => x.issuer === this.did);
    const part = q ? await this.part(q) : null;
    const insuredRole = Object.entries(offer.roles).find(([, x]) => x === (q?.terms as { insured?: Did } | undefined)?.insured)?.[0];
    if (!p || !part || !insuredRole || !p.pay_to[insuredRole]) return;
    const st = coverageState(p.plan, view.lines, { insuredRole, premium: part.premium.amount, currency: part.premium.currency });
    if (!st.ready) { if (st.reason) { this.covered.add(id); log?.(`coverage for ${id} will not be deposited: ${st.reason}`); } return; }
    this.covered.add(id);
    try { await node.deposit(id, INSURER_ROLE, p.currency, [{ payout: st.claim, cap: part.coverage.amount, to: p.pay_to[insuredRole]! }]); log?.(`coverage for ${id} deposited: ${part.coverage.amount}`); }
    catch (err) { this.covered.delete(id); log?.(`coverage for ${id} was not deposited: ${(err as Error).message}`); /* insufficient funds — the insured will not hand over the goods, the deal is refunded at the deadline */ }
  }

  behavior(extra: DealBehavior = {}, opts: InsurerOptions = {}): DealBehavior {
    const me = this.did;
    const cfg = () => this.config();
    const node = this.node;
    const self = this;
    return {
      ...extra,
      // quote: the premium for coverage of the given amount for the given insured
      async quote(req) {
        const c = cfg();
        const b = req.body as { coverage?: { amount?: number; currency?: string }; insured?: string } | null;
        if (!b?.coverage || !Number.isSafeInteger(b.coverage.amount) || b.coverage.amount! < 1 || b.coverage.currency !== c.tariff.currency || !isDid(b.insured))
          throw new AccordError('bad_request', `{ coverage: { amount ≥ 1, currency: "${c.tariff.currency}" }, insured: did }`);
        if (b.coverage.amount! > c.max_coverage) throw new AccordError('forbidden', `the coverage is more than ${c.max_coverage}`);
        const part = { coverage: b.coverage, premium: { amount: percentFee(c.tariff, b.coverage.amount!), currency: c.tariff.currency } };
        return { profile: 'insurer/v0', ttlMs: 10 * 60_000, terms: { sealed: await seal(part as unknown as Json, [...new Set([req.from, b.insured as Did, me])]) as unknown as Json, insured: b.insured, tariff: c.tariff as unknown as Json,
          deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json } };
      },
      async accept(offer: Offer, ctx) {
        if (!ctx.roles.includes(INSURER_ROLE) || ctx.roles.length !== 1) throw new AccordError('forbidden', 'in agreements we act only as the insurer');
        const trusted = new Set<Did>([...(cfg().arbiters ?? []), ...(opts.arbiters ?? [])]);
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'the offer does not contain our quote');
        const qt = q.terms as unknown as { insured: Did; deal_key: Did; pay_to: ShieldedAddress };
        const part = await self.part(q);
        if (!part) throw new AccordError('forbidden', 'our quote cannot be opened');
        const insuredRole = Object.entries(offer.roles).find(([, d]) => d === qt.insured)?.[0];
        if (!insuredRole) throw new AccordError('forbidden', 'the insured is not a party to the deal');
        const p = paymentOf(offer);
        if (!p?.plan || p.currency !== part.premium.currency) throw new AccordError('forbidden', 'there is no payment plan in our currency');
        // in shielded escrow a deposit is tied to a line: our coverage will not go to the arbiter's fee and will not be withheld under forfeit (spec 05, 12)
        if (p.mode !== 'chain-escrow') throw new AccordError('forbidden', 'payment only through shielded escrow of the Accord Network: there our deposit serves only the indemnity');
        const premium = p.plan.payouts.find(x => x.to === INSURER_ROLE);
        if (!premium || premium.from_deposit !== insuredRole || premium.amount_from !== undefined) throw new AccordError('forbidden', 'the plan does not contain our premium from the insured\'s deposit');
        // who may act in a role: the arbiter is drawn later, so anyone in the lot (ADR 0122)
        const seat = seatOf(offer), who = (r: string): Did[] => offer.roles[r] ? [offer.roles[r]!] : r === seat?.draw.role ? seat.candidates.map(c => c.did) : [];
        const claims = p.plan.payouts.filter(x => x.from_deposit === INSURER_ROLE);
        if (!claims.length || claims.some(x => x.to !== insuredRole)) throw new AccordError('forbidden', 'the indemnity may go only to the insured');
        if (!claims.every(x => independentRelease(x.release, who, me, qt.insured))) throw new AccordError('forbidden', 'the indemnity may be released only by a fact of an independent party (an arbiter\'s ruling)');
        // the decision is made by an arbiter we trust (spec 06 §Insurer): both the payout and its amount
        const deciders = new Set(claims.map(x => (x.release as { by: string }).by));
        if ([...deciders].some(r => who(r).some(d => !trusted.has(d)))) throw new AccordError('forbidden', 'the arbiter is not on our list of trusted ones');
        const sources = claims.flatMap(x => x.amount_from === undefined ? [] : Array.isArray(x.amount_from) ? x.amount_from : [x.amount_from]);
        if (sources.some(s => !deciders.has(s.by))) throw new AccordError('forbidden', 'only a trusted arbiter may set the indemnity amount');
        // the premium is ours whenever we pay the indemnity: no cancel, and a release no narrower than that of the indemnity
        if (premium.cancel !== undefined || !claims.every(x => implies(x.release, premium.release))) throw new AccordError('forbidden', 'the premium must be paid out whenever the indemnity is paid out');
        // the arbiter's fee comes from the parties' deposits, not from ours: without it there may be no ruling (spec 06 §Dispute, §Ruling)
        for (const r of deciders) if (!p.plan.payouts.some(x => x.to === r && (x.from_deposits || (x.from_deposit !== undefined && x.from_deposit !== INSURER_ROLE))))
          throw new AccordError('forbidden', 'the plan does not contain an arbiter\'s fee from the parties\' deposits');
        if (p.keys?.[INSURER_ROLE] !== qt.deal_key || JSON.stringify(p.pay_to?.[INSURER_ROLE]) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'the insurer\'s key or address is not from our quote');
        if (extra.accept) await extra.accept(offer, ctx);
      },
      // the coverage is a deposit into the insured's indemnity line: we make it as soon as the insured has deposited the premium and
      // the arbiter's fee is secured (the 'opened' and 'deposit' events from the network subscription)
      escrow: async (e: DealEvent) => {
        if (e.kind === 'opened' || e.kind === 'deposit') {
          const run = self.coverQueue.then(() => self.cover(e.escrow as HashId, opts.log));
          self.coverQueue = run.catch(() => {});
          await run;
        }
        if (extra.escrow) return extra.escrow(e);
      },
    };
  }
}
