// Погашение кредита на покупку у агента заёмщика (ADR 0082): график — в котировке банка, подписан в сделке покупки;
// отсчёт — от факта регистрации. Платит агент разовым триггером в момент платежа (spec 05 §Регулярные платежи) и только
// сумму из графика; каждый платёж — отдельное соглашение со ссылкой на сделку покупки, квитанция за платёж.
// Досрочно — остаток долга без процентов. Погашен — банк снимает залог в реестре.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Did, Json, HashId } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, installmentPlan, installmentDue, creditRest, type CreditQuoteTerms, type SellerQuoteTerms, type CreditSchedule, type InstallmentQuoteTerms, type SalePayment } from './profile.ts';

/** Что агент помнит о кредите: банк, график, что оплачено, платить ли самому (согласие человека). */
export interface Credit { bank: Did; url: string; chain: { did: Did; url: string }; currency: string; start: number; schedule: CreditSchedule; paid: number[]; autopay: boolean; done: boolean }
const file = (a: Agent) => join(a.dir, 'credits.json');
const credits = (a: Agent): Record<string, Credit> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const save = (a: Agent, all: Record<string, Credit>) => writeFileSync(file(a), JSON.stringify(all, null, 2));
export const credit = (a: Agent, id: HashId): Credit | null => credits(a)[id] ?? null;
const update = (a: Agent, id: HashId, f: (c: Credit) => Credit) => { const all = credits(a); if (all[id]) { all[id] = f(all[id]!); save(a, all); } };

export type CreditProblem = { credit: HashId; k: number; reason: string };
const listeners: ((p: CreditProblem) => void)[] = [];
/** Заплатить сам агент не смог — сказать человеку. */
export const onCreditProblem = (fn: (p: CreditProblem) => void) => { listeners.push(fn); };

/**
 * Кредит начался: переход записан (факт registered). График — из котировки банка в сделке покупки, отсчёт — от
 * времени факта. autopay — согласие человека платить по графику; без него агент только напомнит.
 */
export function startCredit(agent: Agent, id: HashId, o: { autopay: boolean }): Credit {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такой покупки');
  // кредитор — банк покупателя (ADR 0081) или сам продавец по рассрочке (ADR 0085)
  const st = a.offer.quotes.find(q => q.issuer === a.offer.roles.seller)?.terms as unknown as SellerQuoteTerms | undefined;
  const bank = a.offer.roles.creditor ?? (st?.installments ? a.offer.roles.seller : undefined);
  if (!bank) throw new Error('это не покупка в кредит или рассрочку');
  const reg = (agent.party?.deal(id)?.facts ?? []).find(f => f.event === 'registered' && f.role === 'registry');
  if (!reg) throw new Error('переход ещё не записан — кредит не начался');
  const ct = (a.offer.roles.creditor ? a.offer.quotes.find(q => q.issuer === bank)!.terms : st!.installments) as unknown as Pick<CreditQuoteTerms, 'amount' | 'schedule'>;
  const p = (a.offer.terms as Record<string, Json>).payment as unknown as SalePayment;
  const t = a.offer.terms as Record<string, Json>;
  const url = String(a.offer.roles.creditor ? t.creditor_url : t.seller_url);
  const c: Credit = { bank, url, chain: { did: p.chain, url: p.chain_url }, currency: ct.amount.currency, start: Date.parse(reg.at), schedule: ct.schedule, paid: [], autopay: o.autopay, done: false };
  save(agent, { ...credits(agent), [id]: c });
  arm(agent, id);
  return c;
}

/** Заплатить k-й платёж или остаток целиком ('rest'): котировка банка, соглашение со ссылкой на кредит, деньги банку сразу. */
export async function payInstallment(agent: Agent, id: HashId, k: number | 'rest'): Promise<HashId> {
  const c = credit(agent, id);
  if (!c || c.done) throw new Error('кредита нет или он погашен');
  const want = k === 'rest' ? creditRest(c.schedule, c.paid) : c.schedule.amounts[k];
  if (want === undefined) throw new Error('нет такого платежа');
  const q = await agent.deals.requestQuote(c.bank, c.url, { installment: { credit: id, k } } as unknown as Json);
  const t = q.terms as unknown as InstallmentQuoteTerms;
  // сумма — только по графику из договора: другую агент не платит
  if (t.credit !== id || t.k !== k || t.amount.amount !== want || t.amount.currency !== c.currency) throw new Error('банк просит не то, что в графике');
  const ref = `credit-pay:${q.id}`;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { borrower: agent.did, creditor: c.bank },
    terms: { credit: id, k, payment: { mode: 'chain-escrow', chain: c.chain.did, chain_url: c.chain.url, currency: c.currency, plan: installmentPlan(),
      keys: { borrower: agent.dealKey(ref), creditor: t.deal_key }, pay_to: { borrower: agent.payTo(), creditor: t.pay_to } } } as unknown as Json,
    quotes: [q], urls: { [c.bank]: c.url } });
  if (!res.ok) throw new Error(`банк не принял платёж: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: want, to: t.pay_to }]);
  if (!f.ok) throw new Error(`платёж не прошёл: ${f.error}`);
  const n = c.schedule.amounts.length;
  update(agent, id, x => { const paid = k === 'rest' ? Array.from({ length: n }, (_, i) => i) : [...new Set([...x.paid, k])].sort((a, b) => a - b); return { ...x, paid, done: paid.length === n }; });
  arm(agent, id);
  return res.id;
}

// ---------- разовый триггер в момент платежа ----------

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const MAX_DELAY = 2 ** 31 - 1;
const nextK = (c: Credit) => { for (let k = 0; k < c.schedule.amounts.length; k++) if (!c.paid.includes(k)) return k; return null; };
function arm(agent: Agent, id: HashId) {
  const key = agent.did + id;
  clearTimeout(timers.get(key)); timers.delete(key);
  const c = credit(agent, id);
  if (!c || c.done || !c.autopay) return;
  const k = nextK(c);
  if (k === null) return;
  const left = installmentDue(c.start, c.schedule, k) - Date.now();
  timers.set(key, setTimeout(() => { timers.delete(key); if (left > MAX_DELAY) arm(agent, id); else void due(agent, id, k); }, Math.max(0, Math.min(left, MAX_DELAY))));
}
async function due(agent: Agent, id: HashId, k: number) {
  const c = credit(agent, id);
  if (!c || c.done || !c.autopay || c.paid.includes(k)) return;
  try { await payInstallment(agent, id, k); }
  catch (e) { for (const fn of listeners) fn({ credit: id, k, reason: (e as Error).message }); }
}
/** Человек отозвал согласие платить самому. */
export function stopCreditAutopay(agent: Agent, id: HashId) { update(agent, id, c => ({ ...c, autopay: false })); arm(agent, id); }
export function resumeCredits(agent: Agent) { for (const id of Object.keys(credits(agent))) arm(agent, id as HashId); }
export function stopCreditTimers(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(agent.did)) { clearTimeout(t); timers.delete(k); } }
