// A loan at the borrower's agent (profile credit/v0, ADR 0101): the lender's quote with a passport and a license, a check of
// the schedule and the plan, locking the collateral. The agent pays the installments itself by a one-shot trigger before each due date (not by polling):
// exactly the amounts from the schedule, into the same deal. The network releases the loan amount, the installments to the lender and the collateral return.
import { verifyCredentialBundle, type Did, type Json, type Quote, type HashId } from 'accord-core';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, LENDER_CLAIM, PAYOUT, MAX_INSTALLMENTS, creditPlan, commitsOf, installmentsOf, type Money, type CreditQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedCredit { lender: Did; url: string; quote: Quote; terms: CreditQuoteTerms }

/** The lender's quote: license, amount and number of installments as requested, installments by the rate, collateral not above max_collateral. */
export async function quoteCredit(agent: Agent, lender: { did: Did; url: string }, o: { amount: Money; installments: number; max_total?: number; max_collateral?: number }): Promise<CheckedCredit> {
  const quote = await agent.deals.requestQuote(lender.did, lender.url, { amount: o.amount.amount, currency: o.amount.currency, installments: o.installments } as unknown as Json);
  const t = quote.terms as unknown as CreditQuoteTerms;
  const v = verifyCredentialBundle(t.credential, lender.did, (await agent.trust()).view);
  if (!v.ok) throw new Error(`lender's passport: ${v.errors.join('; ')}`);
  if (v.claims[LENDER_CLAIM] !== true) throw new Error('the lender has no lending license');
  const s = t.schedule, n = s.installments.length;
  if (t.principal.amount !== o.amount.amount || t.principal.currency !== o.amount.currency || n !== o.installments || n > MAX_INSTALLMENTS) throw new Error('the quote is not for this amount or number of installments');
  if (JSON.stringify(s.installments) !== JSON.stringify(installmentsOf(t.principal.amount, t.rate_bp, n))) throw new Error('the installments do not match the rate');
  const total = s.installments.reduce((a, b) => a + b, 0);
  if (o.max_total !== undefined && total > o.max_total) throw new Error(`${total} would have to be repaid, more than ${o.max_total}`);
  if (o.max_collateral !== undefined && t.collateral.amount > o.max_collateral) throw new Error(`collateral ${t.collateral.amount}, more than ${o.max_collateral}`);
  if (!(s.period_ms > 0 && s.grace_ms >= 0 && s.fund_ms > 0 && s.fund_ms < s.period_ms)) throw new Error('the schedule periods are not acceptable');
  if (t.salts.installments.length !== n) throw new Error('the quote lacks the salts of the hidden conditions');
  return { lender: lender.did, url: lender.url, quote, terms: t };
}

interface Saved { id: HashId; currency: string; schedule: CreditQuoteTerms['schedule']; salts: string[]; pay_to: CreditQuoteTerms['pay_to']; paid: number[]; autopay: boolean }
const file = (a: Agent) => join(a.dir, 'credits.json');
const load = (a: Agent): Record<string, Saved> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const save = (a: Agent, x: Record<string, Saved>) => writeFileSync(file(a), JSON.stringify(x, null, 2));
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Pay installment k (amount and salt come from the schedule). Repeating is harmless: a paid installment is not paid again. */
export async function payInstallment(agent: Agent, id: HashId, k: number) {
  const c = load(agent)[id];
  if (!c) throw new Error('no such loan');
  if (c.paid.includes(k)) return { ok: true, error: null };
  const amount = c.schedule.installments[k]!;
  const r = await agent.party!.deposit(id, 'borrower', c.currency, [{ payout: PAYOUT.installment(k), cap: amount, to: c.pay_to }], { min: amount, salt: c.salts[k]! });
  if (r.ok) { const all = load(agent); all[id]!.paid.push(k); save(agent, all); }
  return r;
}

/** One-shot triggers for installments: margin before each due date; after a restart, set again from the schedule and the locking time. */
export function scheduleInstallments(agent: Agent, id: HashId, margin_ms = 0) {
  const c = load(agent)[id], d = agent.party?.deal(id);
  if (!c || !c.autopay || !d?.funded_at || d.closed) return;
  c.schedule.installments.forEach((_, k) => {
    const key = `${agent.did}|${id}|${k}`;
    if (c.paid.includes(k) || timers.has(key)) return;
    const at = d.funded_at! + (k + 1) * c.schedule.period_ms - margin_ms;
    timers.set(key, setTimeout(() => { timers.delete(key); void payInstallment(agent, id, k).catch(() => {}); }, Math.max(0, at - Date.now())));
  });
}
/** Stop the triggers (the agent is shutting down). */
export function stopCredits(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(`${agent.did}|`)) { clearTimeout(t); timers.delete(k); } }

/**
 * Take a loan: agreement, locking the collateral. autopay — the agent pays the installments itself (margin_ms before the due date); done — the outcome
 * once the deal is closed: repaid (the collateral came back) or the collateral was seized (an installment was not paid on time).
 */
export async function takeCredit(agent: Agent, c: CheckedCredit, o: { chain: ChainRef; autopay?: boolean; margin_ms?: number }): Promise<{ id: HashId; done: Promise<'repaid' | 'collateral_taken' | 'not_funded'> }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `credit:${c.quote.id}`, t = c.terms;
  const terms = { principal: t.principal, collateral: t.collateral, schedule: t.schedule, rate_bp: t.rate_bp, lender_url: c.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.collateral.currency, plan: creditPlan(t.schedule, commitsOf(t)),
      keys: { borrower: agent.dealKey(ref), lender: t.deal_key }, pay_to: { borrower: agent.payTo(), lender: t.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { borrower: agent.did, lender: c.lender }, terms, quotes: [c.quote], urls: { [c.lender]: c.url } });
  if (!res.ok) throw new Error(`the loan was not granted: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  save(agent, { ...load(agent), [id]: { id, currency: t.principal.currency, schedule: t.schedule, salts: t.salts.installments, pay_to: t.pay_to, paid: [], autopay: o.autopay !== false } });
  let principal = false, collateralBack: boolean | null = null;
  const done = new Promise<'repaid' | 'collateral_taken' | 'not_funded'>(resolve => {
    const off = agent.onDeals(e => {
      if (e.escrow !== id) return;
      if (e.kind === 'released' && e.line?.payout === PAYOUT.principal) principal = true;      // put in too late, it goes back to the bank: not funded
      if (e.kind === 'locked' || e.kind === 'line') scheduleInstallments(agent, id, o.margin_ms);
      if (e.kind === 'refundable' && e.line?.payout === PAYOUT.collateral) collateralBack = true;
      if (e.kind === 'released' && e.line?.payout === PAYOUT.collateral) collateralBack = false;
      if (e.kind === 'closed') { off(); stopFor(agent, id); resolve(!principal ? 'not_funded' : collateralBack === false ? 'collateral_taken' : 'repaid'); }
    }, { replay: true });
  });
  const f = await agent.deals.fund(id, [{ cap: t.collateral.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`the collateral was not locked: ${f.error}`);
  return { id, done };
}
const stopFor = (agent: Agent, id: string) => { for (const [k, t] of timers) if (k.startsWith(`${agent.did}|${id}|`)) { clearTimeout(t); timers.delete(k); } };
/** After an agent restart: installment triggers for all open loans. */
export function resumeCredits(agent: Agent, margin_ms = 0) { for (const id of Object.keys(load(agent))) scheduleInstallments(agent, id as HashId, margin_ms); }
export type { Money };
