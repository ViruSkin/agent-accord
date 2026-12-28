// Example: a fundraising campaign organizer (profile fund/v0, ADR 0089). Campaigns are in the indexer's catalog; each has a network
// group by amount. A participant locks a pledge in their own deal with a hidden condition "at least the pledge amount in the campaign currency";
// the organizer, having seen the line (the amount as in the terms), admits the deal into the group. When the admitted pledges reach the goal,
// it proves to the network "the sum is at least the goal" (the groupsum circuit) without opening the amounts; a pledge from the proof was withdrawn —
// it proves again from the remaining ones. At the moment of decision: the proof stands — the money goes to the organizer, if not — back to everyone.
// Post-campaign award: once the goal is reached, the organizer names the executor with the fact award in each pledge deal — the participants
// move their pledges, hidden, straight into the pooled deal with the executor (ADR 0094, 0095); the organizer accepts the work, the money does not come to it.
import { AccordError, type Did, type Json, type HashId } from 'accord-core';
import { isFieldHex, GROUP_N, hex, randomField, moveCommit, encryptFor, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, pledgePlan, samePlan, contractId, contractKeys, contractTerms, type AwardData, type AwardSecret, type Executor, type Campaign, type Money, type FundQuoteTerms, type FundPayment, type Pledge } from './profile.ts';

/** withdraw_before_ms — how long before the decision withdrawal ends (a window to prove the goal again). */
/** award — post-campaign award: how long after the decision to choose the executor and how long for the work. */
export interface CampaignSpec { code: string; title: string; target: Money; min_pledge: number; decide_in_ms: number; withdraw_before_ms: number; max_backers?: number;
  award?: { within_ms: number; finish_in_ms: number; move_ms?: number } }
/** batch — pledges in one batch of the sum proof (by default and at most GROUP_N). */
export interface OrganizerOptions { chains: Did[]; batch?: number; quote_ttl_ms?: number; log?: (s: string) => void }
/** joined — admitted pledges (amount and salt); proof — deals of the proof accepted by the network. */
interface CampaignState { campaign: Campaign; group: string; joined: Map<string, Pledge>; proof: string[] | null; proving: boolean; again: boolean; outcome: 'reached' | 'failed' | null;
  /** pooled deal with the executor */
  contract: string | null }

export class Organizer {
  readonly campaigns = new Map<string, CampaignState>();
  private joining = new Set<string>();
  constructor(readonly node: Node, readonly opts: OrganizerOptions) {}
  get did(): Did { return this.node.did; }

  /** A new campaign: a network group by amount with a moment of decision; to the catalog — if an indexer is given. */
  async addCampaign(s: CampaignSpec, indexer?: Did): Promise<Campaign> {
    const decide_at = Date.now() + s.decide_in_ms;
    const c: Campaign = { code: s.code, title: s.title, target: s.target, min_pledge: s.min_pledge, withdraw_until: decide_at - s.withdraw_before_ms, decide_at,
      ...(s.award ? { award: { until: decide_at + s.award.within_ms, finish_by: decide_at + s.award.within_ms + s.award.finish_in_ms, move_ms: s.award.move_ms ?? 600_000 } } : {}) };
    if (!(Date.now() < c.withdraw_until && c.withdraw_until < c.decide_at)) throw new Error('the withdrawal deadline must be between now and the decision');
    const r = await this.node.party!.openGroup(`fund:${s.code}`, { min: 1, max: s.max_backers ?? 10_000, decide_at: c.decide_at, target: s.target.amount, currency: s.target.currency });
    if (!r.ok) throw new Error(`group not opened: ${r.error}`);
    this.campaigns.set(s.code, { campaign: c, group: r.group, joined: new Map(), proof: null, proving: false, again: false, outcome: null, contract: null });
    if (indexer) await this.node.publish(indexer, 'fund', 'fund.campaign', { code: c.code, title: c.title, target: c.target,
      min_pledge: { amount: c.min_pledge, currency: c.target.currency }, withdraw_until: new Date(c.withdraw_until).toISOString(), decide_at: new Date(c.decide_at).toISOString(),
      ...(c.award ? { award_until: new Date(c.award.until).toISOString(), finish_by: new Date(c.award.finish_by).toISOString() } : {}) } as unknown as Json);
    return c;
  }
  /** The organizer's profile — to the indexer's catalog (schema fund). */
  publishCard(indexer: Did, card: { name: string; description?: string }) { return this.node.publish(indexer, 'fund', 'fund.organizer', card as unknown as Json); }

  behavior(): DealBehavior {
    const ttl = this.opts.quote_ttl_ms ?? 60_000;
    return {
      quote: async req => {
        const code = String((req.body as { campaign?: unknown } | null)?.campaign ?? '');
        const st = this.campaigns.get(code);
        if (!st) throw new AccordError('not_found', 'no such campaign');
        if (st.outcome !== null || st.campaign.decide_at <= Date.now()) throw new AccordError('conflict', 'the campaign is closed');
        const terms: FundQuoteTerms = { campaign: st.campaign, group: st.group, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: ttl };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('organizer')) throw new AccordError('forbidden', 'our quote is not in the offer');
        if (Object.keys(offer.roles).sort().join(',') !== 'backer,organizer') throw new AccordError('forbidden', 'the roles in a campaign are backer and organizer');
        const t = q.terms as unknown as FundQuoteTerms, ot = offer.terms as Record<string, Json>;
        const p = ot.payment as unknown as FundPayment | undefined, pl = ot.pledge as unknown as Pledge | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'payment must go through a trusted network');
        if (p.currency !== t.campaign.target.currency) throw new AccordError('forbidden', 'the pledge must be in the campaign currency');
        if (!pl || !Number.isSafeInteger(pl.amount) || pl.amount < t.campaign.min_pledge || !isFieldHex(pl.salt)) throw new AccordError('forbidden', `the pledge must be at least ${t.campaign.min_pledge}, with a salt`);
        if (!samePlan(p.plan, pledgePlan(t.group, t.campaign.withdraw_until, t.campaign.award))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.organizer !== t.deal_key) throw new AccordError('forbidden', 'the organizer key must be from our quote');
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        const q = d?.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!d || !q) return;
        const qt = q.terms as unknown as FundQuoteTerms, st = this.campaigns.get(qt.campaign.code);
        if (!st) return;
        const pl0 = (d.agreement.offer.terms as Record<string, Json>).pledge as unknown as Pledge;
        if (e.kind === 'joined') { st.joined.set(e.escrow, pl0); return this.prove(st); }
        if (e.kind === 'group') { if (st.outcome === null) st.outcome = e.change.outcome as 'reached' | 'failed'; return; }
        if (e.kind === 'closed') {
          // refunded — out of what is collected; it was in the proof — prove again from the remaining ones
          if (!(e.change.closure as { refunded?: boolean } | null)?.refunded) return;
          if (st.joined.delete(e.escrow) && st.proof?.includes(e.escrow)) { st.proof = null; return this.prove(st); }
          return;
        }
        if (e.kind !== 'line' || e.line?.payout !== 0 || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        const op = e.line.opening, pl = (d.agreement.offer.terms as Record<string, Json>).pledge as unknown as Pledge;
        if (st.joined.has(e.escrow) || this.joining.has(e.escrow)) return;
        if (op.currency !== qt.campaign.target.currency || op.cap !== pl.amount) { this.opts.log?.(`the pledge for ${e.escrow} is wrong — not admitting it to the campaign`); return; }
        this.joining.add(e.escrow);
        try {
          const r = await this.node.party!.joinGroup(st.group, e.escrow);
          if (r.ok || /already in the group/.test(r.error ?? '')) { st.joined.set(e.escrow, pl); await this.prove(st); }
          this.opts.log?.(r.ok ? `${qt.campaign.code}: pledge ${pl.amount}` : `${e.escrow} not admitted: ${r.error}`);
        } finally { this.joining.delete(e.escrow); }
      },
      replay: true,
    };
  }

  /**
   * Post-campaign award: goal reached — name the executor in each pledge deal (award). The network gets only the destination hash
   * (one salt per campaign); the deal, its terms and the executor go to the participant, encrypted with their pledge deal key.
   * Participants move the pledges there themselves, hidden; the first move opens the deal. Returns the deal — its
   * executor starts watching it.
   */
  async award(code: string, executor: Executor): Promise<string> {
    const st = this.campaigns.get(code), a = st?.campaign.award;
    if (!st || !a) throw new Error('the campaign has no post-campaign award');
    if (st.outcome !== 'reached') throw new Error('the campaign has not reached its goal yet');
    if (Date.now() >= a.until) throw new Error('the term for choosing the executor has passed');
    const dest = contractId(st.group), organizer_key = this.node.dealKey(`award:${code}`);
    this.node.party!.bind(`award:${code}`, dest);
    const secret: AwardSecret = { executor, organizer_key, escrow: dest, terms: contractTerms(a.finish_by, contractKeys(organizer_key, executor.key)), salt: hex(randomField()) };
    const commit = hex(moveCommit(dest, secret.terms, BigInt(secret.salt)));
    for (const pledge of st.joined.keys()) {
      const backer = this.node.party!.deal(pledge)?.keys.backer;
      if (!backer) { this.opts.log?.(`${code}: award ${pledge}: deal not visible`); continue; }
      const data: AwardData = { moves: [{ commit }], sealed: await encryptFor(secret, backer) };
      const r = await this.node.fact(pledge as HashId, 'award', data as unknown as Record<string, Json>, 'organizer');
      if (!r.ok) this.opts.log?.(`${code}: award ${pledge}: ${r.error}`);
    }
    st.contract = dest;
    return dest;
  }
  /** Work accepted: all pledges of the pooled deal go to the executor. */
  async acceptWork(code: string) {
    const st = this.campaigns.get(code);
    if (!st?.contract) throw new Error('the executor has not been named');
    return this.node.party!.fact(st.contract, 'organizer', 'accepted');
  }

  /** Collected (admitted pledges) — only the organizer knows. */
  raised(code: string): number { return [...(this.campaigns.get(code)?.joined.values() ?? [])].reduce((s, p) => s + p.amount, 0); }

  /**
   * Prove "at least the goal" to the network: if no proof stands and the admitted pledges reach the goal — largest first,
   * until enough is collected, in batches of batch (at most GROUP_N). A batch's threshold is its share of the goal, in proportion to its sum:
   * the network learns only how the goal is split between batches. Called on admission and withdrawal events, not by a timer.
   */
  private async prove(st: CampaignState) {
    if (st.proof || st.outcome !== null) return;
    if (st.proving) { st.again = true; return; }
    st.proving = true;
    const size = Math.min(this.opts.batch ?? GROUP_N, GROUP_N), target = st.campaign.target.amount;
    try {
      do {
        st.again = false;
        const pick: { escrow: string; min: number; salt: string }[] = [];
        let sum = 0;
        for (const [escrow, p] of [...st.joined].sort((a, b) => b[1].amount - a[1].amount)) {
          if (sum >= target) break;
          pick.push({ escrow, min: p.amount, salt: p.salt }); sum += p.amount;
        }
        if (sum < target) return;
        const batches: (typeof pick)[] = [];
        for (let i = 0; i < pick.length; i += size) batches.push(pick.slice(i, i + size));
        let ok = true;
        for (const [k, b] of batches.entries()) {
          const s = b.reduce((x, i) => x + i.min, 0), floor = Math.min(s, Math.ceil(target * s / sum));
          const r = await this.node.party!.proveGroupSum(st.group, b, st.campaign.target.currency, floor, k);
          if (!r.ok) { ok = false; this.opts.log?.(`${st.campaign.code}: batch ${k} not accepted: ${r.error}`); break; }
        }
        if (ok) { st.proof = pick.map(p => p.escrow); this.opts.log?.(`${st.campaign.code}: goal proved (${batches.length} batches)`); }
        // a chosen pledge was withdrawn while the proof was being built — build again
        if (st.proof && st.proof.some(x => !st.joined.has(x))) { st.proof = null; st.again = true; }
      } while (st.again);
    } finally { st.proving = false; }
  }
}
