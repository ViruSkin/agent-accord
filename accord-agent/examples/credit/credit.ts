// Кредит у агента заёмщика (профиль credit/v0, ADR 0101): котировка кредитора с паспортом и лицензией, сверка
// графика и плана, блокировка залога. Взносы агент вносит сам разовым триггером перед каждым сроком (не опросом) —
// ровно суммы из графика, в ту же сделку. Сумму кредита, взносы кредитору и возврат залога освобождает сеть.
import { verifyCredentialBundle, type Did, type Json, type Quote, type HashId } from 'accord-core';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, LENDER_CLAIM, PAYOUT, MAX_INSTALLMENTS, creditPlan, commitsOf, installmentsOf, type Money, type CreditQuoteTerms } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedCredit { lender: Did; url: string; quote: Quote; terms: CreditQuoteTerms }

/** Котировка кредитора: лицензия, сумма и число взносов — как просили, взносы — по ставке, залог — не больше max_collateral. */
export async function quoteCredit(agent: Agent, lender: { did: Did; url: string }, o: { amount: Money; installments: number; max_total?: number; max_collateral?: number }): Promise<CheckedCredit> {
  const quote = await agent.deals.requestQuote(lender.did, lender.url, { amount: o.amount.amount, currency: o.amount.currency, installments: o.installments } as unknown as Json);
  const t = quote.terms as unknown as CreditQuoteTerms;
  const v = verifyCredentialBundle(t.credential, lender.did, (await agent.trust()).view);
  if (!v.ok) throw new Error(`паспорт кредитора: ${v.errors.join('; ')}`);
  if (v.claims[LENDER_CLAIM] !== true) throw new Error('у кредитора нет лицензии на кредиты');
  const s = t.schedule, n = s.installments.length;
  if (t.principal.amount !== o.amount.amount || t.principal.currency !== o.amount.currency || n !== o.installments || n > MAX_INSTALLMENTS) throw new Error('котировка — не на эту сумму или число взносов');
  if (JSON.stringify(s.installments) !== JSON.stringify(installmentsOf(t.principal.amount, t.rate_bp, n))) throw new Error('взносы не сходятся со ставкой');
  const total = s.installments.reduce((a, b) => a + b, 0);
  if (o.max_total !== undefined && total > o.max_total) throw new Error(`вернуть придётся ${total}, больше ${o.max_total}`);
  if (o.max_collateral !== undefined && t.collateral.amount > o.max_collateral) throw new Error(`залог ${t.collateral.amount}, больше ${o.max_collateral}`);
  if (!(s.period_ms > 0 && s.grace_ms >= 0 && s.fund_ms > 0 && s.fund_ms < s.period_ms)) throw new Error('сроки графика не годятся');
  if (t.salts.installments.length !== n) throw new Error('в котировке нет солей скрытых условий');
  return { lender: lender.did, url: lender.url, quote, terms: t };
}

interface Saved { id: HashId; currency: string; schedule: CreditQuoteTerms['schedule']; salts: string[]; pay_to: CreditQuoteTerms['pay_to']; paid: number[]; autopay: boolean }
const file = (a: Agent) => join(a.dir, 'credits.json');
const load = (a: Agent): Record<string, Saved> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const save = (a: Agent, x: Record<string, Saved>) => writeFileSync(file(a), JSON.stringify(x, null, 2));
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Внести взнос k (сумма и соль — из графика). Повтор безвреден: внесённый не вносится. */
export async function payInstallment(agent: Agent, id: HashId, k: number) {
  const c = load(agent)[id];
  if (!c) throw new Error('нет такого кредита');
  if (c.paid.includes(k)) return { ok: true, error: null };
  const amount = c.schedule.installments[k]!;
  const r = await agent.party!.deposit(id, 'borrower', c.currency, [{ payout: PAYOUT.installment(k), cap: amount, to: c.pay_to }], { min: amount, salt: c.salts[k]! });
  if (r.ok) { const all = load(agent); all[id]!.paid.push(k); save(agent, all); }
  return r;
}

/** Разовые триггеры взносов: за margin до каждого срока; после перезапуска — заново по графику и времени блокировки. */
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
/** Остановить триггеры (агент закрывается). */
export function stopCredits(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(`${agent.did}|`)) { clearTimeout(t); timers.delete(k); } }

/**
 * Взять кредит: соглашение, блокировка залога. autopay — агент вносит взносы сам (за margin_ms до срока); done — итог,
 * когда сделка закрыта: погашен (залог вернулся) или взыскан залог (взнос не внесён к сроку).
 */
export async function takeCredit(agent: Agent, c: CheckedCredit, o: { chain: ChainRef; autopay?: boolean; margin_ms?: number }): Promise<{ id: HashId; done: Promise<'repaid' | 'collateral_taken' | 'not_funded'> }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `credit:${c.quote.id}`, t = c.terms;
  const terms = { principal: t.principal, collateral: t.collateral, schedule: t.schedule, rate_bp: t.rate_bp, lender_url: c.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: t.collateral.currency, plan: creditPlan(t.schedule, commitsOf(t)),
      keys: { borrower: agent.dealKey(ref), lender: t.deal_key }, pay_to: { borrower: agent.payTo(), lender: t.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { borrower: agent.did, lender: c.lender }, terms, quotes: [c.quote], urls: { [c.lender]: c.url } });
  if (!res.ok) throw new Error(`кредит не выдан: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  save(agent, { ...load(agent), [id]: { id, currency: t.principal.currency, schedule: t.schedule, salts: t.salts.installments, pay_to: t.pay_to, paid: [], autopay: o.autopay !== false } });
  let principal = false, collateralBack: boolean | null = null;
  const done = new Promise<'repaid' | 'collateral_taken' | 'not_funded'>(resolve => {
    const off = agent.onDeals(e => {
      if (e.escrow !== id) return;
      if (e.kind === 'line' && e.line?.payout === PAYOUT.principal) principal = true;
      if (e.kind === 'locked' || e.kind === 'line') scheduleInstallments(agent, id, o.margin_ms);
      if (e.kind === 'refundable' && e.line?.payout === PAYOUT.collateral) collateralBack = true;
      if (e.kind === 'released' && e.line?.payout === PAYOUT.collateral) collateralBack = false;
      if (e.kind === 'closed') { off(); stopFor(agent, id); resolve(!principal ? 'not_funded' : collateralBack === false ? 'collateral_taken' : 'repaid'); }
    }, { replay: true });
  });
  const f = await agent.deals.fund(id, [{ cap: t.collateral.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`залог не заблокирован: ${f.error}`);
  return { id, done };
}
const stopFor = (agent: Agent, id: string) => { for (const [k, t] of timers) if (k.startsWith(`${agent.did}|${id}|`)) { clearTimeout(t); timers.delete(k); } };
/** После перезапуска агента: триггеры взносов по всем открытым кредитам. */
export function resumeCredits(agent: Agent, margin_ms = 0) { for (const id of Object.keys(load(agent))) scheduleInstallments(agent, id as HashId, margin_ms); }
export type { Money };
