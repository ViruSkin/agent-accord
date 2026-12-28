// The transport network of profile transit/v0 (ADR 0114): issues the tokens of the day blindly, marks the used ones for all operators, sends the bill
// and shares the money by the number of tokens each operator collected. It knows how many times a passenger rode, but not where or when.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccordError, answerTokens, arbiterQuoteFee, keySetOf, offerId, replyTo, tokenKey, tokenValid, type ArbiterFeeCap, type Did, type Envelope, type HashId, type Json, type KeySet, type MessageHandler, type Token, type TokenAnswer, writeJson, type Quote } from 'accord-core';
import type { DealEvent, ShieldedAddress } from '../../../accord-chain/src/index.ts';
import type { DealBehavior } from '../../src/deals.ts';
import type { Node } from '../../src/node.ts';
import { PROFILE, PAYOUT, MT, RT, DEFAULT_FEE_CAP, billOf, dayOk, transitPlan, samePlan, checkArbiter, type Closing, type Day, type TransitPayment, type TransitQuoteTerms } from './profile.ts';

export interface NetworkOptions {
  chains: Did[]; arbiters: Did[]; arbiter_fee_cap?: ArbiterFeeCap;
  tariff: { currency: string; fare: number; day_max: number; rides: number };
  operators: { did: Did; pay_to: ShieldedAddress }[];
  /** After the end of the day: take tokens back, send the bill; then the time to object. */
  timing: { return_ms: number; bill_ms: number; claim_ms: number };
  /** The secret the day keys are derived from. */
  seed: Uint8Array;
  log?: (m: string) => void;
}
/** Per deal: the tokens issued (the answer is repeated for the same request), the bill. */
interface Pass { day: string; paid?: boolean; asked?: string[]; answer?: TokenAnswer; closing?: Closing; billed?: boolean }
/** A used token: a ride — the operator's signed request; back: returned by the passenger. */
type Used = { by: Did; ride: Json; keys: KeySet } | { back: string };
const MAX_DELAY = 2 ** 31 - 1;

export class TransitNetwork {
  private dir: string;
  private days: Record<string, Day>;
  private passes: Record<string, Pass>;
  private used = new Map<string, Record<string, Used>>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(readonly node: Node, readonly opts: NetworkOptions) {
    this.dir = join(node.dir, 'transit'); mkdirSync(this.dir, { recursive: true });
    this.days = this.read('days', {}); this.passes = this.read('passes', {});
    for (const d of Object.values(this.days)) this.arm(d);
  }
  get did() { return this.node.did; }
  private read<T>(name: string, none: T): T { const f = join(this.dir, `${name}.json`); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as T : none; }
  private write(name: string, v: unknown) { writeJson(join(this.dir, `${name}.json`), v); }
  private usedOf(day: string): Record<string, Used> { let u = this.used.get(day); if (!u) this.used.set(day, u = this.read(`used-${day}`, {} as Record<string, Used>)); return u; }
  private key(d: Day) { return tokenKey(this.opts.seed, `transit/${d.day}`); }
  pass(id: string): Pass | undefined { return this.passes[id]; }
  private savePass(id: string, p: Pass) { this.passes[id] = p; this.write('passes', this.passes); }

  /** Open a day: the tariff, the operators and the key are published in our journal once. */
  async openDay(day: string, ends_at: Date): Promise<Day> {
    if (this.days[day]) return this.days[day]!;
    const { currency, fare, day_max, rides } = this.opts.tariff;
    const d: Day = { day, ends_at: ends_at.toISOString(), key: tokenKey(this.opts.seed, `transit/${day}`).public, currency, fare, day_max, rides, operators: this.opts.operators.map(o => o.did) };
    if (!dayOk(d)) throw new Error('tariff: fare, day_max, rides');
    await this.node.note(RT.day, d as unknown as Json);
    this.days[day] = d; this.write('days', this.days); this.arm(d);
    return d;
  }
  /** One trigger at the end of the return period: whoever has not returned anything is billed for all their tokens. */
  private arm(d: Day) {
    const at = Date.parse(d.ends_at) + this.opts.timing.return_ms, left = at - Date.now();
    clearTimeout(this.timers.get(d.day));
    this.timers.set(d.day, setTimeout(() => { if (left > MAX_DELAY) { this.arm(d); return; } for (const [id, p] of Object.entries(this.passes)) if (p.day === d.day && p.paid && !p.billed) void this.bill(id as HashId, []).catch(e => this.opts.log?.((e as Error).message)); }, Math.max(0, Math.min(left, MAX_DELAY))));
  }
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const d = this.days[String((req.body as { day?: unknown } | null)?.day)], w = this.opts.timing;
        if (!d) throw new AccordError('not_found', 'we do not sell this day');
        const end = Date.parse(d.ends_at);
        if (Date.now() >= end) throw new AccordError('conflict', 'the day is over');
        const terms: TransitQuoteTerms = { day: d, plan: { return_by: end + w.return_ms, bill_by: end + w.return_ms + w.bill_ms, claim_ms: w.claim_ms },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (ctx.roles.join() !== 'network' || Object.keys(offer.roles).sort().join() !== 'arbiter,network,passenger') throw new AccordError('forbidden', 'roles: arbiter,network,passenger; we are only the network here');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'our quote is not in the offer');
        const qt = q.terms as unknown as TransitQuoteTerms, p = (offer.terms as unknown as { payment?: TransitPayment }).payment;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain) || p.currency !== qt.day.currency) throw new AccordError('forbidden', 'payment must go through a trusted Accord network');
        try { checkArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, transitPlan(qt.plan))) throw new AccordError('forbidden', `the payment plan does not follow profile ${PROFILE}`);
        if (p.keys?.network !== qt.deal_key || JSON.stringify(p.pay_to?.network) !== JSON.stringify(qt.pay_to) || !p.pay_to?.arbiter) throw new AccordError('forbidden', 'keys and addresses must be from the quotes');
      },
      concluded: async a => { const id = offerId(a.offer); if (!this.passes[id]) this.savePass(id, { day: this.termsOf(id)!.day.day }); },
      replay: true,
      escrow: async (e: DealEvent) => {
        const p = this.passes[e.escrow], t = this.termsOf(e.escrow);
        if (!p || !t || e.kind !== 'line' || e.line?.payout !== PAYOUT.fee || !e.line.opening || !this.node.paysUs(e.line.opening.recipient.owner)) return;
        if (e.line.opening.cap !== t.day.day_max) { this.opts.log?.(`the amount for ${e.escrow} is wrong — no tokens`); return; }
        if (!p.paid) this.savePass(e.escrow, { ...p, paid: true });
        if (this.node.hasLine(e.escrow, PAYOUT.arbiter, 'network')) return;
        const o = this.node.deals().deal(e.escrow as HashId)!.agreement.offer, pay = (o.terms as unknown as { payment: TransitPayment }).payment;
        const r = await this.node.deposit(e.escrow as HashId, 'network', pay.currency, [{ payout: PAYOUT.arbiter, cap: arbiterQuoteFee(((o.terms as Record<string, Json>).arbiter_quotes as unknown as Quote[]).find(q => q.issuer === o.roles.arbiter)!), to: pay.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
        if (!r.ok) this.opts.log?.(`arbiter guarantee not deposited: ${(r as { error?: string }).error}`);
      },
    };
  }
  private termsOf(id: string): TransitQuoteTerms | null {
    const o = this.node.deals().deal(id as HashId)?.agreement.offer;
    return o?.profile === PROFILE ? o.quotes.find(q => q.issuer === this.did)!.terms as unknown as TransitQuoteTerms : null;
  }
  private mine(env: Envelope): { id: HashId; p: Pass; d: Day } {
    const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId, p = this.passes[id];
    if (!p || this.node.deals().deal(id)?.agreement.offer.roles.passenger !== env.from) throw new AccordError('forbidden', 'this is not your day');
    return { id, p, d: this.days[p.day]! };
  }

  handlers(): Record<string, MessageHandler> {
    return {
      /** The batch of the day: once per deal; the same request again (a broken connection) — the same answer. */
      [MT.tokens]: async env => {
        const { id, p, d } = this.mine(env), blinded = (env.body as { blinded?: unknown }).blinded as string[];
        if (!p.paid) throw new AccordError('conflict', 'the day is not paid yet');
        if (!p.answer) {
          if (p.billed || Date.now() >= Date.parse(d.ends_at)) throw new AccordError('conflict', 'the day is over');
          if (!Array.isArray(blinded) || blinded.length !== d.rides) throw new AccordError('bad_request', `exactly ${d.rides} tokens`);
          let answer: TokenAnswer;
          try { answer = answerTokens(this.key(d), blinded); } catch (e) { throw new AccordError('bad_request', (e as Error).message); }
          this.savePass(id, { ...p, asked: blinded, answer });
        } else if (JSON.stringify(p.asked) !== JSON.stringify(blinded)) throw new AccordError('conflict', 'the tokens of this day are already issued');
        return replyTo(this.node.keys, env, { type: MT.tokens, body: this.passes[id]!.answer as unknown as Json });
      },
      /** A gate asks to use a token: once across all operators. The same ride again — the same answer. */
      [MT.ride]: async env => {
        const b = env.body as { day?: unknown; ride?: unknown; token?: Token } | null, d = this.days[String(b?.day)];
        if (!d || !d.operators.includes(env.from)) throw new AccordError('forbidden', 'only an operator of this day');
        if (Date.now() >= Date.parse(d.ends_at)) throw new AccordError('expired', 'the day is over');
        if (!tokenValid(this.key(d), b!.token)) throw new AccordError('forbidden', 'not our token for this day');
        const u = this.usedOf(d.day), was = u[b!.token!.t];
        if (was && !('by' in was && was.by === env.from && (was.ride as { body?: { ride?: unknown } }).body?.ride === b!.ride)) throw new AccordError('conflict', 'the token is already used');
        if (!was) { u[b!.token!.t] = { by: env.from, ride: env as unknown as Json, keys: keySetOf(env.from)! }; this.write(`used-${d.day}`, u); }
        return replyTo(this.node.keys, env, { type: MT.ride, body: { ok: true } });
      },
      /** The end of the passenger's day: the unused tokens come back, the bill goes out at once. */
      [MT.close]: async env => {
        const { id, p } = this.mine(env), tokens = (env.body as { tokens?: unknown }).tokens;
        if (!Array.isArray(tokens)) throw new AccordError('bad_request', '{ agreement, tokens }');
        const closing = await this.bill(id, tokens as Token[]);
        return replyTo(this.node.keys, env, { type: MT.close, body: closing as unknown as Json });
      },
    };
  }
  private billing = new Map<string, Promise<Closing>>();
  /** One bill per deal: the end-of-day trigger and the passenger may come at the same time. */
  private bill(id: HashId, back: Token[]): Promise<Closing> {
    const now = this.billing.get(id) ?? this.makeBill(id, back).finally(() => this.billing.delete(id));
    this.billing.set(id, now);
    return now;
  }
  /** used = issued − returned; the bill is min(day_max, fare × used). */
  private async makeBill(id: HashId, back: Token[]): Promise<Closing> {
    const closing = this.passes[id]!.closing ?? this.count(id, back);
    if (this.passes[id]!.billed) return closing;
    const day = this.passes[id]!.day;
    const r = await this.node.fact(id, 'billed', { day }, 'network', { fee: { value: closing.fee, to: [this.did, this.node.deals().deal(id)!.agreement.offer.roles.passenger!] } });
    if (!r.ok) throw new Error(`the bill was not accepted by the network: ${r.error}`);
    this.savePass(id, { ...this.passes[id]!, billed: true });
    return closing;
  }
  private count(id: HashId, back: Token[]): Closing {
    const p = this.passes[id]!, d = this.days[p.day]!, u = this.usedOf(d.day), k = this.key(d), spent: Closing['spent'] = [];
    let returned = 0;
    for (const x of new Map(back.slice(0, d.rides).map(x => [x?.t, x])).values()) {
      if (!tokenValid(k, x)) continue;
      const was = u[x.t];
      if (was) { if ('by' in was) spent.push({ t: x.t, ride: was.ride, keys: was.keys }); continue; }
      u[x.t] = { back: id }; returned++;
    }
    this.write(`used-${d.day}`, u);
    const used = p.answer ? d.rides - returned : 0, closing: Closing = { used, fee: billOf(d, used), spent };
    this.savePass(id, { ...p, closing });
    return closing;
  }

  /** Share the money of a day by the tokens collected; the counts are published — every operator compares them with its own. */
  async settle(day: string): Promise<{ total: number; shares: { did: Did; rides: number; amount: number }[] }> {
    const mine = Object.values(this.passes).filter(p => p.day === day && p.paid);
    if (Date.now() < Date.parse(this.days[day]!.ends_at) || mine.some(p => !p.billed)) throw new Error('the day is not closed yet');
    if (this.read<string[]>('settled', []).includes(day)) throw new Error('the day is already shared');
    const total = mine.reduce((s, p) => s + p.closing!.fee, 0), rides = (did: Did) => Object.values(this.usedOf(day)).filter(x => 'by' in x && x.by === did).length;
    const all = this.opts.operators.reduce((s, o) => s + rides(o.did), 0);
    // tokens neither shown nor returned have no operator: their money is shared in the same proportion
    const shares = this.opts.operators.map(o => ({ did: o.did, rides: rides(o.did), amount: all ? Math.floor(total * rides(o.did) / all) : 0 }));
    this.write('settled', [...this.read<string[]>('settled', []), day]);
    await this.node.note(RT.split, { day, rides: Object.fromEntries(shares.map(s => [s.did, s.rides])) });
    for (const s of shares) if (s.amount) { const r = await this.node.party!.wallet.send(this.opts.operators.find(o => o.did === s.did)!.pay_to, s.amount, this.days[day]!.currency); if (!r.ok) this.opts.log?.(`${s.did}: ${r.error}`); }
    return { total, shares };
  }
}
