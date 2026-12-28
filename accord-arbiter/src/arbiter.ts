// Arbiter framework: takes the arbiter role in agreements, runs dispute cases, issues a ruling
// as a signed fact 'ruling' — the ledger pays out on it at once. spec: 06
// An arbiter is an organization, so it is built on the node framework (accord-node): journal, passport, deals, ledger subscription.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  replyTo, AccordError, rolesOf, MT_ARBITER_DISPUTE, MT_ARBITER_EVIDENCE, MT_ARBITER_CASE, MT_ARBITER_WATCH, RULING_EVENT, ARBITER_ROLE,
  tariffFee, tariffErrors, arbiterRequestTotal, type DealTotal, HttpChannel, request, createEnvelope, subscribeStream, type ArbiterTariff,
  type TrustView,  type Did, type HashId, type Json, type MessageHandler, type StreamHandler, type Cond, type Offer, type ArbiterCase, seal,
} from 'accord-core';
import type { DealEvent, PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';

/** Payment in the agreement: shielded escrow of the Accord Network (a plan without amounts). */
interface ChainPayment { mode: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress>; currency: string }
const paymentOf = (offer: Offer) => (offer.terms as { payment?: ChainPayment } | null)?.payment;
import { Node, type DealBehavior } from '../../accord-node/src/index.ts';

const fname = (id: string) => id.replace(':', '-');

/** Whether the payout condition includes the arbiter's ruling — otherwise the ruling changes nothing. */
function hasRuling(c: Cond): boolean {
  if ('fact' in c && 'by' in c) return c.fact === RULING_EVENT && c.by === ARBITER_ROLE;
  if ('all' in c) return c.all.some(hasRuling);
  if ('any' in c) return c.any.some(hasRuling);
  return false;
}

export interface Ruling {
  /** How much to pay each role and other amounts from the plan (for example, indemnity — the insurance indemnity); the arbiter's fee is taken from the agreement. */
  amounts: Record<string, number>;
  /** Whose deposits to withhold: the losing party pays the arbiter. */
  forfeit?: string[];
  reason: string;
}

export interface ArbiterConfig { tariff: ArbiterTariff }
/** No tariff — free for any amount. */
const FREE_TARIFF: ArbiterTariff = { currency: 'RUB', brackets: [{ upto: null, fee: 0 }] };

export class Arbiter {
  private listeners = new Set<(c: ArbiterCase) => void>();
  private constructor(readonly node: Node) {}
  /** Whose passports we trust when checking powers of attorney in deals (ADR 0096); absent — such deals are refused. */
  trust?: () => TrustView;

  static async init(dir: string, config: { public_url?: string | null; name?: string; tariff?: ArbiterTariff } = {}): Promise<Arbiter> {
    const tariff = config.tariff ?? FREE_TARIFF;
    const bad = tariffErrors(tariff);
    if (bad.length) throw new Error(`tariff: ${bad.join('; ')}`);
    await Node.init(dir, { public_url: config.public_url ?? null, ...(config.name ? { name: config.name } : {}) });
    writeFileSync(join(dir, 'arbiter.json'), JSON.stringify({ tariff }, null, 2) + '\n');
    return Arbiter.open(dir);
  }

  /** The arbiter's tariff is brackets by deal amount: the fee for a particular deal is named in the quote. */
  config(): ArbiterConfig {
    const p = join(this.node.dir, 'arbiter.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as ArbiterConfig : { tariff: FREE_TARIFF };
  }
  static async open(dir: string): Promise<Arbiter> {
    const n = await Node.open(dir);
    mkdirSync(join(dir, 'cases'), { recursive: true });
    return new Arbiter(n);
  }
  get did(): Did { return this.node.did; }
  get casesDir() { return join(this.node.dir, 'cases'); }

  // ---------- accreditation ----------

  accreditation(): { accreditor: Did; url: string; application_id: string; status: string; stake: { id: string } } | null {
    const p = join(this.node.dir, 'accreditation.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  }

  /** Application to an accreditor: a stake in the Accord Network in its favor (an open transaction) and an application with the arbiter's address. */
  async applyForAccreditation(input: { accreditor: Did; url: string; stake: number; currency: string; name: string }) {
    const pub = this.node.config().public_url;
    if (!pub) throw new Error('the arbiter\'s public_url is not set');
    if (!this.node.party) throw new Error('the arbiter is not connected to the Accord Network');
    const r = await this.node.party.client.send('stake.lock', { beneficiary: input.accreditor, amount: input.stake, currency: input.currency, purpose: 'arbiter accreditation' });
    if (!r.ok) throw new Error(`the stake was not locked: ${r.error}`);
    const stake = { id: r.id };
    const res = await request(new HttpChannel(input.url), this.node.keys, createEnvelope(this.node.keys, { to: input.accreditor, type: 'accreditor.apply',
      body: { role: 'arbiter', name: input.name, url: pub, stake } as unknown as Json }), 'accreditor.application');
    const b = res.body as { id: string; status: string };
    const st = { accreditor: input.accreditor, url: input.url, application_id: b.id, status: b.status, stake };
    writeFileSync(join(this.node.dir, 'accreditation.json'), JSON.stringify(st, null, 2) + '\n');
    return st;
  }

  /** Wait for the accreditor's decision — it arrives by itself (accreditor.watch). */
  awaitAccreditation(): Promise<string> {
    const cur = this.accreditation();
    if (!cur) return Promise.reject(new Error('no application has been submitted'));
    return new Promise((resolve, reject) => {
      let done = false;
      const sub = subscribeStream(cur.url, this.node.keys, cur.accreditor, 'accreditor.watch', { id: cur.application_id }, {
        onEvent: env => {
          const s = (env.body as { status: string }).status;
          if (s === 'pending') return;
          writeFileSync(join(this.node.dir, 'accreditation.json'), JSON.stringify({ ...cur, status: s }, null, 2) + '\n');
          done = true; sub.close(); resolve(s);
        },
        onError: e => { if (!done) reject(e); },
        onClose: () => { if (!done) reject(new Error('the connection was closed before the decision')); },
      });
    });
  }

  // ---------- cases ----------

  case(id: HashId): ArbiterCase | null {
    const p = join(this.casesDir, `${fname(id)}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as ArbiterCase : null;
  }
  cases(): ArbiterCase[] { return readdirSync(this.casesDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(this.casesDir, f), 'utf8')) as ArbiterCase); }
  private save(c: ArbiterCase) { writeFileSync(join(this.casesDir, `${fname(c.agreement)}.json`), JSON.stringify(c, null, 2) + '\n', { mode: 0o600 }); this.emit(c.agreement); }

  /** A change of a case goes to subscribers at once. Changes from the command line arrive through watchCases. */
  onCase(fn: (c: ArbiterCase) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(id: HashId | string) { const c = this.case(id as HashId); if (c) for (const fn of this.listeners) { try { fn(c); } catch { /* */ } } }

  /** A concluded deal where we are the arbiter, and the requester's role in it. */
  private deal(id: HashId, from: Did): { offer: Offer; roles: string[] } {
    const d = this.node.deals().deal(id);
    if (!d || d.status !== 'concluded') throw new AccordError('not_found', 'there is no concluded deal with us as the arbiter');
    const roles = rolesOf(d.agreement.offer, from);
    if (!roles.length) throw new AccordError('forbidden', 'you are not a party to this deal');
    return { offer: d.agreement.offer, roles };
  }

  private blank(id: HashId): ArbiterCase { return { agreement: id, status: 'open', opened_by: null, statement: null, opened_at: null, evidence: [], ruling: null }; }

  dispute(from: Did, body: unknown): ArbiterCase {
    const b = body as { agreement?: HashId; statement?: string; data?: Json };
    if (typeof b?.agreement !== 'string' || typeof b.statement !== 'string' || !b.statement.trim()) throw new AccordError('bad_request', '{ agreement, statement }');
    this.deal(b.agreement, from);
    const c = this.case(b.agreement) ?? this.blank(b.agreement);
    if (c.status === 'ruled') throw new AccordError('conflict', 'the case has already been ruled on');
    if (!c.opened_by) Object.assign(c, { opened_by: from, statement: b.statement, opened_at: new Date().toISOString() });
    else c.evidence.push({ from, text: b.statement, data: b.data ?? null, at: new Date().toISOString() });
    this.save(c);
    return c;
  }

  evidence(from: Did, body: unknown): ArbiterCase {
    const b = body as { agreement?: HashId; text?: string; data?: Json };
    if (typeof b?.agreement !== 'string' || typeof b.text !== 'string') throw new AccordError('bad_request', '{ agreement, text }');
    this.deal(b.agreement, from);
    const c = this.case(b.agreement) ?? this.blank(b.agreement);
    if (c.status === 'ruled') throw new AccordError('conflict', 'the case has already been ruled on');
    c.evidence.push({ from, text: b.text, data: b.data ?? null, at: new Date().toISOString() });
    this.save(c);
    return c;
  }

  /**
   * Issue a ruling: how much to pay each role (in minor units). The remainder returns to the one who
   * deposited the line. The ruling is the fact ruling in the network; its amounts are hashes, and their openings go only to those
   * whom the amount concerns (the payout recipient and the one who secured it).
   */
  async rule(id: HashId, r: Ruling) {
    const d = this.node.deals().deal(id);
    if (!d) throw new Error('no such deal');
    if (this.case(id)?.status === 'ruled') throw new Error('the case has already been ruled on — the ruling is final');
    const offer = d.agreement.offer, plan = paymentOf(offer)?.plan;
    // the ruling's fields are those from which the plan takes amounts (payouts to roles, indemnity and so on); whom to open each amount to
    const allowed = new Map<string, Did[]>();
    for (const p of plan?.payouts ?? []) for (const s of p.amount_from === undefined ? [] : Array.isArray(p.amount_from) ? p.amount_from : [p.amount_from])
      if (s.fact === RULING_EVENT && s.by === ARBITER_ROLE) {
        const to = [offer.roles[p.to], offer.roles[p.from_deposit ?? plan!.payer]].filter((x): x is Did => !!x);
        allowed.set(s.field, [...new Set([...(allowed.get(s.field) ?? []), ...to])]);
      }
    for (const [role, amount] of Object.entries(r.amounts)) {
      if (!allowed.has(role)) throw new Error(`the payment plan has no amount "${role}" from the ruling`);
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`${role}: the amount must be an integer ≥ 0`);
    }
    if (r.forfeit?.some(x => !(x in offer.roles))) throw new Error('forfeit: roles from the agreement');
    const data: Record<string, Json> = { reason: r.reason, forfeit: (r.forfeit ?? []) as Json };
    const amounts: Record<string, { value: number; to: Did[] }> = {};
    for (const [field, to] of allowed) amounts[field] = { value: r.amounts[field] ?? 0, to };   // not specified — do not pay
    const view = await this.node.fact(id, RULING_EVENT, data, ARBITER_ROLE, amounts);
    if (!view.ok) throw new Error(`the network did not accept the ruling: ${view.error}`);
    const ruling: Record<string, Json> = { ...data, ...r.amounts };
    const c = this.case(id) ?? this.blank(id);
    this.save({ ...c, status: 'ruled', ruling });
    return view;
  }

  // ---------- behavior in deals and messages ----------

  /** We agree to be the arbiter only if the arbiter's ruling can really change the payouts. */
  behavior(extra: DealBehavior = {}): DealBehavior {
    const tariff = () => this.config().tariff;
    const self = this;
    return {
      ...extra,
      get powers() { return self.trust ? self.node.powerCheck(self.trust) : extra.powers; },
      // the arbiter's quote is the fee for the case for this deal under its tariff (if a dispute arises)
      async quote(req) {
        const t = tariff();
        let total: DealTotal;
        try { total = await arbiterRequestTotal(req.body, self.node.keys); } catch (e) { throw new AccordError('bad_request', `deal amount: ${(e as Error).message}`); }
        if (total.currency !== t.currency) throw new AccordError('bad_request', `the deal amount must be in the currency ${t.currency}`);
        const fee = tariffFee(t, total.amount);
        if (fee === null) throw new AccordError('forbidden', 'the deal amount is above our tariff');
        // the fee is open (all parties check it) and the same for the whole bracket — it reveals only the range of the amount;
        // the amount itself is only for the buyer and us
        return { profile: 'arbiter/v0', terms: { fee: { amount: fee, currency: t.currency }, total: await seal(total as unknown as Json, [req.from, self.node.did]) as unknown as Json, tariff: t as unknown as Json,
          deal_key: self.node.dealKey(`quote:${req.id}`), pay_to: self.node.payTo() as unknown as Json }, ttlMs: 10 * 60_000 };
      },
      async accept(offer, ctx) {
        if (!ctx.roles.includes(ARBITER_ROLE)) throw new AccordError('forbidden', 'in agreements we act only as the arbiter');
        const p = paymentOf(offer);
        if (!p?.plan || !p.plan.payouts.every(x => hasRuling(x.release))) throw new AccordError('forbidden', 'in the payment plan the arbiter\'s ruling must be able to release every payout');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'the offer does not contain our quote');
        const qt = q.terms as unknown as { fee: { amount: number; currency: string }; deal_key: Did; pay_to: ShieldedAddress };
        if (qt.fee.amount > 0 && (!p.plan.payouts.some(x => x.to === ARBITER_ROLE) || p.currency !== qt.fee.currency)) throw new AccordError('forbidden', 'the payment plan does not contain our fee');
        if (p.keys?.[ARBITER_ROLE] !== qt.deal_key || JSON.stringify(p.pay_to?.[ARBITER_ROLE]) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'the arbiter\'s key or address is not from our quote');
        if (extra.accept) await extra.accept(offer, ctx);
      },
      escrow: (e: DealEvent) => {
        // a dispute reported to the network opens a case even if there is no statement yet
        const f = e.change.fact as { event?: string } | undefined;
        if (e.kind === 'fact' && /disput/.test(f?.event ?? '') && this.node.deals().deal(e.escrow as HashId) && !this.case(e.escrow as HashId)) this.save(this.blank(e.escrow as HashId));
        if (extra.escrow) return extra.escrow(e);
      },
    };
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_ARBITER_DISPUTE]: async env => replyTo(this.node.keys, env, { type: MT_ARBITER_CASE, body: this.dispute(env.from, env.body) as unknown as Json }),
      [MT_ARBITER_EVIDENCE]: async env => replyTo(this.node.keys, env, { type: MT_ARBITER_CASE, body: this.evidence(env.from, env.body) as unknown as Json }),
    };
  }

  /** The arbiter.watch stream: a party gets the current state of the case at once, then every change. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_ARBITER_WATCH]: (env, send) => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        this.deal(id, env.from);
        send(MT_ARBITER_CASE, (this.case(id) ?? this.blank(id)) as unknown as Json);
        return this.onCase(c => { if (c.agreement === id) send(MT_ARBITER_CASE, c as unknown as Json); });
      },
    };
  }
}
