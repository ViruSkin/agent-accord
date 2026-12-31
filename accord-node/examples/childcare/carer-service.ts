// Example: a nursery or a nanny (profile care/v0, ADR 0172). Whoever comes for the child says so first: the parent, or somebody with the parent's power
// of attorney; the power is checked, then once more at the very meeting — a power revoked a second ago gives nobody the child. The bill is counted by
// the facts of the days, the same way as the parent's agent does.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, atTime, replyTo, requestMeeting, selectDisclosures, unseal, verifyPower, withoutSeat, writeJson, type Did, type HashId, type Json, type MessageHandler, type ProximityLink, type Sealed, type TrustView } from 'accord-core';
import { commitAmount, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { CARER_CLAIM, DEFAULT_FEE_CAP, GUARDIAN, MT, PAYOUT, PROFILE, actHash, billOf, carePlan, checkArbiter, limitOf, same, type CareAct, type CareTerms, type Child, type Day, type DayFact, type Kind, type Payment, type PlanParams, type SignedAct, type Tariff } from './profile.ts';

export interface CarerOptions { chains: Did[]; arbiters: Did[]; currency: string; tariff: Tariff; notice_ms: number; plan: PlanParams; /** How many children at the same time. */ places: number; /** How long before the day begins the child may be brought. */ early_ms: number; trust: () => TrustView; log?: (s: string) => void }
interface Placed { parent: Did; terms: CareTerms; child: Child; /** Who is at the door now. */ coming?: { act: CareAct; power?: Json }; acts: SignedAct[]; /** Absences whose time was put back. */ ignored?: number[] }

export class Carer {
  private timers = new Map<string, () => void>();
  private busy = new Set<string>();
  constructor(readonly node: Node, readonly opts: CarerOptions) { mkdirSync(this.dir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dir() { return join(this.node.dir, 'care'); }
  private file(id: string) { return join(this.dir, `${id.replace(':', '-')}.json`); }
  placed(id: string): Placed | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as Placed : null; }
  private save(id: string, p: Placed) { writeJson(this.file(id), p); }
  private all() { return readdirSync(this.dir).map(n => n.replace(/\.json$/, '').replace('-', ':')); }
  private facts(id: string): DayFact[] {
    const gone = this.placed(id)?.ignored ?? [];
    return (this.node.party?.deal(id)?.facts ?? []).map(f => ({ event: f.event, role: f.role, at: Date.parse(f.at), data: f.data as DayFact['data'] })).filter(f => !(f.event === 'absent' && gone.includes(f.data?.day ?? -1)));
  }
  private has(id: string, event: string, day: number) { return this.facts(id).some(f => f.event === event && f.data?.day === day); }
  private room(d: Day) { return this.all().filter(id => !this.node.closure(id) && this.placed(id)!.terms.days.some(x => Date.parse(x.from) < Date.parse(d.to) && Date.parse(d.from) < Date.parse(x.to))).length < this.opts.places; }

  behavior(): DealBehavior {
    const o = this.opts;
    return {
      quote: async req => {
        const days = (req.body as { days?: Day[] } | null)?.days, now = Date.now();
        if (!Array.isArray(days) || !days.length || days.length > 31 || !days.every((d, i) => Date.parse(d?.from) < Date.parse(d?.to) && Date.parse(d.from) >= (i ? Date.parse(days[i - 1]!.to) : now))) throw new AccordError('bad_request', 'days: from 1 to 31 in order, ahead of us');
        if (!days.every(d => this.room(d))) throw new AccordError('not_offered', 'there is no free place on these days');
        const c = this.node.credentialState();
        if (!c?.credential || !c.disclosures) throw new AccordError('unavailable', 'there is no passport');
        const terms: CareTerms = { days, tariff: o.tariff, notice_ms: o.notice_ms, currency: o.currency, plan: o.plan, until: Date.parse(days.at(-1)!.to), credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'organization', 'legal_name', 'name', CARER_CLAIM]) } as unknown as Json,
          arbiters: [...o.arbiters], arbiter_fee_cap: DEFAULT_FEE_CAP, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        const no = (m: string) => new AccordError('forbidden', m), q = ctx.myQuotes[0], t = q?.terms as unknown as CareTerms, p = (offer.terms as unknown as { payment?: Payment }).payment;
        if (!q || ctx.roles.join() !== 'carer' || Object.keys(offer.roles).sort().join() !== 'carer,parent') throw no('roles: parent and carer, with our quote');
        if (!p || p.mode !== 'chain-escrow' || !o.chains.includes(p.chain) || p.currency !== t.currency || p.keys?.carer !== t.deal_key || !p.keys.parent || !same(p.pay_to?.carer, t.pay_to)) throw no('the payment is not by the quote');
        try { checkArbiter(offer, q, o.arbiters); } catch (e) { throw no((e as Error).message); }
        if (!same(withoutSeat(p.plan), carePlan(t.until, t.plan))) throw no(`the payment plan does not follow profile ${PROFILE}`);
        if (!(await this.child(offer.terms))?.name) throw no('we have to know who the child is');
        if (!t.days.every(d => this.room(d))) throw new AccordError('conflict', 'the last place has just been taken');
      },
      replay: true,
      escrow: e => this.onEvent(e).catch(err => o.log?.(`care ${e.escrow}: ${(err as Error).message}`)),
    };
  }
  private child(terms: Json): Promise<Child | null> { return unseal((terms as { child?: unknown }).child as Sealed, this.node.keys).then(c => c as unknown as Child, () => null); }

  private async onEvent(e: DealEvent) {
    const id = e.escrow as HashId, offer = this.node.deals().deal(id)?.agreement.offer, t = offer?.quotes.find(q => q.issuer === this.did)?.terms as unknown as CareTerms | undefined;
    if (offer?.profile !== PROFILE || !t) return;
    if (e.kind === 'line' && e.line?.payout === PAYOUT.fee && e.line.opening && this.node.paysUs(e.line.opening.recipient.owner) && !this.placed(id)) {
      if (e.line.opening.cap !== limitOf(t) || e.line.opening.currency !== t.currency) throw new Error('the limit is not by the quote');
      this.save(id, { parent: offer.roles.parent!, terms: t, child: (await this.child(offer.terms))!, acts: [] });
      this.arm(id);
    }
    const f = e.kind === 'fact' ? e.change.fact as unknown as { event: string; role: string; at: string; data: { day?: number } } : null, p = this.placed(id);
    // an absence said later than it claims does not count: both sides see when it has really come
    if (f?.event === 'absent' && f.role === 'parent' && p && Number.isSafeInteger(f.data?.day) && Date.now() > Date.parse(t.days[f.data.day!]?.from ?? '') - t.notice_ms && Date.parse(f.at) <= Date.parse(t.days[f.data.day!]!.from) - t.notice_ms && Date.now() - Date.parse(f.at) > 60_000) this.save(id, { ...p, ignored: [...(p.ignored ?? []), f.data.day!] });
    if (e.kind === 'closed') { for (const [k, c] of this.timers) if (k.startsWith(id)) { c(); this.timers.delete(k); } }
  }
  /** One trigger at the end of each day: nobody has come and nobody has said so — the day was awaited; after the last one comes the bill. */
  private arm(id: HashId) {
    const p = this.placed(id)!;
    p.terms.days.forEach((d, day) => {
      const k = `${id}|${day}`;
      if (!this.timers.has(k)) this.timers.set(k, atTime(Date.parse(d.to), () => { this.timers.delete(k); void this.dayEnds(id, day).catch(e => this.opts.log?.(`care ${id}: ${(e as Error).message}`)); }));
    });
  }
  private async dayEnds(id: HashId, day: number) {
    if (this.node.party?.deal(id)?.closed) return;
    if (!this.has(id, 'in', day) && !this.has(id, 'absent', day) && !this.has(id, 'awaited', day)) await this.node.fact(id, 'awaited', { day }, 'carer');
    await this.bill(id);
  }
  /** The bill: after the last day, when every child has been given back. */
  async bill(id: HashId): Promise<void> {
    const p = this.placed(id)!, last = p.terms.days.length - 1;
    if (Date.now() < p.terms.until || this.busy.has(id) || this.node.hasFact(id, 'bill', 'carer') || (this.has(id, 'in', last) && !this.has(id, 'out', last))) return;
    this.busy.add(id);
    try {
      const { total } = billOf(p.terms, this.facts(id)), r = await this.node.fact(id, 'bill', {}, 'carer', { price: { value: total, to: [p.parent, this.did], commit: commitAmount(total) } });
      if (!r.ok) throw new Error(r.error ?? 'the bill was not accepted');
    } finally { this.busy.delete(id); }
  }

  /** May this person take part in the hand-over: the parent, or by the parent's power; revocation is asked for now. */
  private async allowed(p: Placed, who: Did, power: Json | undefined): Promise<string | null> {
    if (who === p.parent) return null;
    const v = await verifyPower(power, { representative: who, principal: p.parent, profile: PROFILE, role: GUARDIAN, check: this.node.powerCheck(this.opts.trust) });
    return v.ok ? null : v.errors.join('; ');
  }
  handlers(): Record<string, MessageHandler> {
    return {
      [MT.come]: async env => {
        const b = env.body as { agreement?: unknown; kind?: Kind; power?: Json } | null, id = String(b?.agreement ?? ''), p = this.placed(id), now = Date.now();
        if (!p || (b!.kind !== 'in' && b!.kind !== 'out') || this.node.closure(id)) throw new AccordError('forbidden', 'there is no such child here');
        const bad = await this.allowed(p, env.from, b!.power);
        if (bad) { this.opts.log?.(`somebody not allowed has come for ${p.child.name}`); throw new AccordError('forbidden', bad); }
        // taken only after it was brought; the last one that is still here
        const day = b!.kind === 'out' ? p.terms.days.map((_, i) => this.has(id, 'in', i) && !this.has(id, 'out', i)).lastIndexOf(true) : p.terms.days.findIndex((d, i) => now >= Date.parse(d.from) - this.opts.early_ms && now < Date.parse(d.to) && !this.has(id, 'in', i));
        if (day < 0) throw new AccordError('conflict', b!.kind === 'out' ? 'the child is not here' : 'the child is not awaited now');
        const act: CareAct = { kind: b!.kind, day, who: env.from, at: new Date(now).toISOString() };
        this.save(id, { ...p, coming: { act, ...(b!.power !== undefined ? { power: b!.power } : {}) } });
        return replyTo(this.node.keys, env, { type: MT.come, body: { act } as unknown as Json });
      },
      [MT.act]: async env => {
        const b = env.body as { agreement?: unknown; about?: unknown } | null, id = String(b?.agreement ?? '') as HashId, p = this.placed(id);
        if (!p || env.from !== p.parent) throw new AccordError('forbidden', 'only the parent sees who has come');
        return replyTo(this.node.keys, env, { type: MT.act, body: { signed: (p.acts.find(a => actHash(id, a.act) === b!.about) ?? null) as unknown as Json } });
      },
    };
  }
  /** The hand-over itself: the person's device confirms nearby, the fact goes to the network, the parent hears of it at once. */
  async handOver(id: HashId, link: ProximityLink) {
    const c = this.placed(id)?.coming;
    if (!c) throw new Error('nobody has come for this child');
    const about = actHash(id, c.act);
    const { token } = await requestMeeting(link, { key: this.node.party!.keyFor(id), role: 'carer', with: GUARDIAN, escrow: id, peerKey: c.act.who, about });
    const p = this.placed(id)!, bad = await this.allowed(p, c.act.who, c.power);
    if (bad) throw new Error(`the child is not given: ${bad}`);
    const { coming: _c, ...rest } = p;
    this.save(id, { ...rest, acts: [...p.acts, { act: c.act, token }] });
    const r = await this.node.fact(id, c.act.kind, { day: c.act.day, about }, 'carer');
    if (r.ok && c.act.kind === 'out') await this.bill(id).catch(e => this.opts.log?.((e as Error).message));
    return r;
  }
  /** After a restart. */
  resume() { for (const id of this.all()) if (!this.node.closure(id)) this.arm(id as HashId); }
  stop() { for (const c of this.timers.values()) c(); this.timers.clear(); }
}
