// Wages at the worker's agent (profile payroll/v0, ADR 0123). The agent checks the contract, comes for the pay of each period itself by a
// one-shot trigger at the start of the period, recomputes it and sees in the network that the whole pay is locked before the work is done.
// Not locked — the person learns it at once, not on the payday. How much of the pay comes in shares is the person's choice.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atTime, createEnvelope, request, seal, seatParts, selectDisclosures, unseal, withSeat, writeJson, type Did, type HashId, type Json, type Quote } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { gatherLot, type DealEvent, type TrustedArbiters } from '../../../accord-chain/src/index.ts';
import { DEFAULT_FEE_CAP, MT_LEAVE, MT_NOTICE, PAYOUT, PROFILE, dayRate, jobErrors, lastAfter, payOf, payPlan, payday, payoutsOf, periodAt, periodStart, priceErrors, sameJson,
  type Ending, type JobTerms, type Money, type PayPart, type PeriodTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Place { did: Did; url: string }
export interface CheckedJob { employer: Place; quote: Quote; terms: JobTerms; salary: Money }

/** The employer's offer: the terms are complete, the salary is opened only by us. */
export async function quoteJob(agent: Agent, employer: Place): Promise<CheckedJob> {
  const quote = await agent.deals.requestQuote(employer.did, employer.url, {});
  const terms = quote.terms as unknown as JobTerms, e = jobErrors(terms);
  if (e.length) throw new Error(e.join('; '));
  return { employer, quote, terms, salary: await unseal(terms.salary as never, agent.keys) as unknown as Money };
}

/** What the agent keeps about a contract. shares_bp — the person's choice; deals — which deal pays a period. */
interface Job { employer: Place; terms: JobTerms; salary: Money; chain: ChainRef; shares_bp: number; leave_used: number; ending?: Ending; deals: Record<string, HashId> }
const file = (a: Agent) => join(a.dir, 'payroll.json');
const load = (a: Agent): Record<string, Job> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const update = (a: Agent, id: string, f: (j: Job) => Job) => { const all = load(a); all[id] = f(all[id]!); writeJson(file(a), all); return all[id]!; };
export const job = (a: Agent, id: HashId): Job | null => load(a)[id] ?? null;

/** Sign the contract: the passport (a person, the anchor) only for the employer. shares_bp — how much of the salary to take in shares. */
export async function signJob(agent: Agent, j: CheckedJob, o: { chain: ChainRef; shares_bp?: number }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('there is no passport');
  const res = await agent.deals.propose({ profile: PROFILE, roles: { employee: agent.did, employer: j.employer.did }, quotes: [j.quote], urls: { [j.employer.did]: j.employer.url },
    terms: { position: j.terms.position, credential: await seal({ credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) } as unknown as Json, [j.employer.did]) } as unknown as Json });
  if (!res.ok) throw new Error(`the employer did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  writeJson(file(agent), { ...load(agent), [res.id]: { employer: j.employer, terms: j.terms, salary: j.salary, chain: o.chain, shares_bp: 0, leave_used: 0, deals: {} } satisfies Job });
  if (o.shares_bp) chooseShares(agent, res.id, o.shares_bp);
  return res.id;
}
/** The person's choice for the next periods: from 0 to the largest share in the contract. */
export function chooseShares(agent: Agent, id: HashId, bp: number) {
  const max = job(agent, id)?.terms.shares?.max_bp ?? 0;
  if (!Number.isSafeInteger(bp) || bp < 0 || bp > max) throw new Error(`the contract allows from 0 to ${max} basis points in shares`);
  update(agent, id, j => ({ ...j, shares_bp: bp }));
}

// ---------- the pay of a period ----------

export interface PeriodPay { id: HashId; pay: PayPart; secured: Promise<void>; done: Promise<void> }

/** Check the employer's quote for a period: every number is recomputed from the contract and our own records. */
async function checkPay(agent: Agent, id: HashId, k: number, quote: Quote, shares_bp: number): Promise<{ terms: PeriodTerms; pay: PayPart }> {
  const j = job(agent, id)!, terms = quote.terms as unknown as PeriodTerms, pay = await unseal(terms.pay as never, agent.keys) as unknown as PayPart, e = terms.ending;
  if (terms.contract !== id || terms.period !== k) throw new Error('the quote is not for this period');
  if (!sameJson(e ?? null, j.ending ?? null)) {
    // the employer's notice counts from when we learn of it: the last period is no earlier than the notice term from the previous one
    if (j.ending || e?.by !== 'employer' || e.period < k - 1 + j.terms.notice_periods || e.period < k) throw new Error('the end of the work does not follow the contract');
    update(agent, id, x => ({ ...x, ending: e }));
  }
  if (pay.shares) {
    const bad = !j.terms.shares ? ['the contract has no shares'] : priceErrors(j.terms.shares, j.salary.currency, pay.shares.price);
    if (bad.length) throw new Error(bad.join('; '));
  }
  if (!Number.isSafeInteger(pay.bonus) || pay.bonus < 0) throw new Error('the bonus is not a number');
  const want = payOf(j.terms, { salary: j.salary, period: k, shares_bp, leave_used: j.leave_used, bonus: pay.bonus, ...(e ? { ending: e } : {}), ...(pay.shares ? { price: pay.shares.price, salt: pay.shares.salt } : {}) });
  if (!sameJson(want, pay)) throw new Error('the pay does not follow the contract');
  return { terms, pay };
}

/**
 * Come for the pay of period k. secured — the whole pay is locked in the network (secure_ms to wait for it); done — the deal is closed, the pay
 * is in the wallet. The employer has no shares or no price now — everything in money: the person does not lose the pay because of it.
 */
export async function claimPeriod(agent: Agent, id: HashId, k: number, o: { arbiters: TrustedArbiters; secure_ms?: number }): Promise<PeriodPay> {
  const j = job(agent, id);
  if (!j) throw new Error('no such contract');
  let shares_bp = j.shares_bp;
  const url = await agent.at(j.employer.did, j.employer.url, id);
  const ask = () => agent.deals.requestQuote(j.employer.did, url, { contract: id, period: k, shares_bp });
  const quote = await ask().catch(e => { if (!shares_bp || !/shares/.test((e as Error).message)) throw e; shares_bp = 0; return ask(); });
  const { terms: t, pay } = await checkPay(agent, id, k, quote, shares_bp);
  const { seat, terms: lot } = await gatherLot(agent.deals, PROFILE, { amount: pay.salary + pay.advance, currency: pay.currency }, o.arbiters, [t], DEFAULT_FEE_CAP);
  if (!seat) throw new Error('no common arbiter has a suitable fee');
  const parts = seatParts(seat), ref = `payroll:${quote.id}`, at = payoutsOf(pay);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { employee: agent.did, employer: j.employer.did }, quotes: [quote], urls: { [j.employer.did]: url },
    terms: { contract: id, period: k, ...lot,
      payment: { mode: 'chain-escrow', chain: j.chain.did, chain_url: j.chain.url, currency: pay.currency, plan: withSeat(payPlan(j.terms, k, pay), seat),
        keys: { employee: agent.dealKey(ref), employer: t.deal_key, ...parts.keys }, pay_to: { employee: agent.payTo(), employer: t.pay_to, ...parts.pay_to } } } as unknown as Json });
  if (!res.ok) throw new Error(`the employer did not accept: ${res.refusals.map(x => x.reason).join('; ')}`);
  const deal = res.id;
  agent.party!.bind(ref, deal);
  update(agent, id, x => ({ ...x, deals: { ...x.deals, [k]: deal } }));
  // the lines we were promised: ours, in full, in the right currency — the shares by the hidden condition of the plan
  const has = (payout: number, cap: number, currency: string) => (agent.party!.deal(deal)?.lines ?? []).some(l => l?.payout === payout && l.opening && !l.wrong && agent.paysUs(l.opening.recipient.owner) && l.opening.cap === cap && l.opening.currency === currency);
  const full = () => has(at.salary, pay.salary, pay.currency) && (!pay.advance || has(at.advance, pay.advance, pay.currency)) && (!pay.shares || has(at.shares, pay.shares.units, pay.shares.asset));
  const until = (test: () => boolean) => new Promise<void>(r => { let off = () => {}; const look = (e?: DealEvent) => { if ((!e || e.escrow === deal) && test()) { off(); r(); } }; off = agent.onDeals(look); look(); });
  const secured = new Promise<void>((ok, fail) => {
    const cancel = atTime(Date.now() + (o.secure_ms ?? 60_000), () => fail(new Error('the employer has not locked the pay')));
    void until(full).then(() => { cancel(); ok(); });
  });
  secured.catch(() => {});
  return { id: deal, pay, secured, done: until(() => !!agent.party?.deal(deal)?.closed) };
}

/** What the person needs to know at once: the pay for a period is not locked. */
export interface PayProblem { contract: HashId; period: number; reason: string }
const timers = new Map<string, () => void>();
/**
 * Come for the pay at the start of every period until the work ends — by one-shot triggers. Call again after the agent restarts. A period
 * already claimed is not claimed twice.
 */
export function watchPay(agent: Agent, id: HashId, o: { arbiters: TrustedArbiters; secure_ms?: number; onPay?: (k: number, p: PeriodPay) => void; onProblem: (p: PayProblem) => void }) {
  stopPay(agent, id);
  const j = job(agent, id)!, key = `${agent.did}|${id}`;
  const arm = (k: number) => {
    const now = job(agent, id)!;
    if (now.ending && k > now.ending.period) return;
    if (now.deals[k]) return arm(k + 1);
    timers.set(key, atTime(periodStart(now.terms, k), () => {
      void claimPeriod(agent, id, k, o).then(async p => { o.onPay?.(k, p); await p.secured; }).catch(e => o.onProblem({ contract: id, period: k, reason: (e as Error).message }));
      timers.set(key, atTime(payday(now.terms, k), () => arm(k + 1)));
    }));
  };
  arm(periodAt(j.terms, Date.now()));
}
export function stopPay(agent: Agent, id: HashId) { const k = `${agent.did}|${id}`; timers.get(k)?.(); timers.delete(k); }

/** Unpaid days in period k: only the worker can lower the pay; the hidden amount goes to both sides, the difference returns to the employer. */
export async function takeUnpaid(agent: Agent, id: HashId, k: number, days: number) {
  const j = job(agent, id)!, deal = j.deals[k], line = deal && agent.party?.deal(deal)?.lines.find(l => l?.payout === PAYOUT.salary)?.opening;
  if (!deal || !line) throw new Error('the pay for this period is not locked');
  const r = await agent.deals.fact(deal, 'less', { days }, 'employee', { salary: { value: Math.max(0, line.cap - days * dayRate(j.terms, j.salary.amount)), to: [agent.did, j.employer.did] } });
  if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
}
const tell = async (agent: Agent, j: Job, type: string, body: Json) => (await request(agent.reach(j.employer.did, j.employer.url), agent.keys, createEnvelope(agent.keys, { to: j.employer.did, type, body }), type)).body;
/** Paid leave: the pay does not change, the earned days are spent. */
export async function takeLeave(agent: Agent, id: HashId, days: number): Promise<number> {
  const j = job(agent, id)!, r = await tell(agent, j, MT_LEAVE, { contract: id, days }) as { leave_used?: unknown };
  if (r.leave_used !== j.leave_used + days) throw new Error('the employer counts the leave differently');
  return update(agent, id, x => ({ ...x, leave_used: x.leave_used + days })).leave_used;
}
/** Leave the job: the last period follows from the notice term; its pay includes the unused leave. */
export async function giveNotice(agent: Agent, id: HashId): Promise<Ending> {
  const j = job(agent, id)!, now = Date.now(), { ending: e } = await tell(agent, j, MT_NOTICE, { contract: id }) as unknown as { ending: Ending };
  if (e?.by === 'employee' ? e.period > lastAfter(j.terms, now, Math.max(-1, ...Object.keys(j.deals).map(Number))) + 1 || e.period < periodAt(j.terms, now) : e?.by !== 'employer') throw new Error('the end of the work does not follow the contract');
  update(agent, id, x => ({ ...x, ending: e }));
  return e;
}
/** We do not agree with something about this period: the payout stops, the case goes to the arbiter the network draws. Before the payday. */
export async function disputePay(agent: Agent, deal: HashId, reason: string) {
  const seat = agent.arbiterSeat(deal)!, f = await agent.deals.fact(deal, 'disputed', { reason }, 'employee');
  if (!f.ok) throw new Error(f.error ?? 'the network did not accept the dispute');
  const d = await agent.deals.deposit(deal, [{ payout: PAYOUT.arbiter, cap: seat.fee.amount, to: seat.pay_to }], 'employee');
  if (!d.ok) throw new Error(`the deposit was not put up: ${d.error}`);
  return agent.openDispute(deal, reason);
}
