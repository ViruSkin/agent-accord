// Запись к врачу у агента пациента (профиль clinic/v0, ADR 0015): котировка клиники на время (правила клиники —
// в ней), гарантия страховой по полису (если есть), арбитр по жребию, запись с оплатой в эскроу, отмена, встреча
// на ресепшене по ближнему каналу, подтверждение приёма, спор. Записи о приёме приходят в медкарту (документы у владельца).
import { arbiterQuoteFee, unseal, commonArbiters, openDispute, HttpChannel, type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type DocumentPresentation, type ProximityLink } from 'aox-core';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, DEFAULT_FEE_CAP, clinicPlan, payoutIndex, drawArbiter, arbiterSeed, type ClinicQuoteTerms, type PricePart, type SharePart, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
/** Страховка: страховая, её адрес и полис (документ у владельца) — показываем только нужные поля. */
export interface InsuranceChoice { insurer: Did; url: string; policy: string }
export const POLICY_FIELDS = ['plan', 'covers', 'excludes', 'annual_limit', 'copay_pct'];

export interface CheckedVisit {
  clinic: Did; url: string; quote: Quote; terms: ClinicQuoteTerms; price: PricePart;
  insurance: { did: Did; url: string; quote: Quote; share: SharePart } | null;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
  /** Сколько платит сам пациент и сколько держится до приёма (доля + плата за неявку). */
  pay: { share: Money; no_show_fee: Money; locked: Money };
}

/** Котировка на приём по находке (clinic.service) и, если есть полис, — гарантия страховой. */
export async function quoteVisit(agent: Agent, hit: Hit, o: { at: Date; arbiters: ArbiterChoice; insurance?: InsuranceChoice | null; doctor?: string }): Promise<CheckedVisit> {
  if (!hit.url) throw new Error('у клиники неизвестен адрес');
  const code = (hit.record.body as { code: string }).code;
  const ins = o.insurance ?? null;
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { service: code, at: o.at.toISOString(), ...(o.doctor ? { doctor: o.doctor } : {}), ...(ins ? { insurer: ins.insurer } : {}) });
  const t = quote.terms as unknown as ClinicQuoteTerms;
  const price = await unseal(t.price as never, agent.keys) as unknown as PricePart;
  let insurance: CheckedVisit['insurance'] = null;
  if (ins) {
    const policy: DocumentPresentation = agent.documents.present(ins.policy, POLICY_FIELDS);
    const iq = await agent.deals.requestQuote(ins.insurer, ins.url, { policy: policy as unknown as Json, clinic_quote: quote as unknown as Json });
    const share = await unseal((iq.terms as Record<string, Json>).share as never, agent.keys) as unknown as SharePart;
    if (share.insured.amount + share.patient.amount !== price.price.amount) throw new Error('доли страховой и пациента не равны цене');
    insurance = { did: ins.insurer, url: ins.url, quote: iq, share };
  }
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestQuote(a.did, a.url, { profile: PROFILE, total: price.price as unknown as Json })); } catch { /* */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q)] as const));
  const { pick } = drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: arbiterSeed(quote.id) });
  if (!pick) throw new Error('нет общего арбитра с подходящей платой — без арбитра запись невозможна');
  const share = insurance ? insurance.share.patient : price.price;
  return { clinic: hit.author, url: hit.url, quote, terms: t, price, insurance,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap,
    pay: { share, no_show_fee: price.no_show_fee, locked: { amount: share.amount + price.no_show_fee.amount, currency: share.currency } } };
}

/** Записаться: соглашение (пациент, клиника, арбитр, страховая) и блокировка: своя доля и плата за неявку. */
export async function bookVisit(agent: Agent, v: CheckedVisit, o: { chain: ChainRef }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `visit:${v.quote.id}`;
  const me = agent.dealKey(ref);
  const at = v.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: ClinicQuoteTerms['pay_to'] };
  const it = v.insurance ? v.insurance.quote.terms as unknown as { deal_key: Did; pay_to: ClinicQuoteTerms['pay_to'] } : null;
  const insured = !!v.insurance;
  const terms = {
    service: v.terms.service.code, at: v.terms.at, clinic_url: v.url,
    arbiter_pool: v.arbiter_pool, arbiter_quotes: v.arbiter_quotes as unknown as Json, arbiter_fee_cap: v.arbiter_fee_cap as unknown as Json, arbiter_url: v.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: v.price.price.currency, plan: clinicPlan({ ...v.terms.plan, insured }),
      keys: { patient: me, clinic: v.terms.deal_key, arbiter: at.deal_key, ...(it ? { insurer: it.deal_key } : {}) },
      pay_to: { patient: agent.payTo(), clinic: v.terms.pay_to, arbiter: at.pay_to, ...(it ? { insurer: it.pay_to } : {}) } },
  } as unknown as Json;
  const roles: Record<string, Did> = { patient: agent.did, clinic: v.clinic, arbiter: v.arbiter.did, ...(v.insurance ? { insurer: v.insurance.did } : {}) };
  const res = await agent.deals.propose({ profile: PROFILE, roles, terms, quotes: [v.quote, v.arbiter.quote, ...(v.insurance ? [v.insurance.quote] : [])],
    urls: { [v.clinic]: v.url, [v.arbiter.did]: v.arbiter.url, ...(v.insurance ? { [v.insurance.did]: v.insurance.url } : {}) } });
  if (!res.ok) throw new Error(`запись не принята: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  // строки плательщика — по порядку его выплат в плане: доля пациента, плата за неявку
  const f = await agent.deals.fund(res.id, [{ cap: v.pay.share.amount, to: v.terms.pay_to }, { cap: v.pay.no_show_fee.amount, to: v.terms.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  return res.id;
}

/** Отменить запись. До срока бесплатной отмены — всё назад; позже — клиника получит плату за неявку. */
export const cancelVisit = (agent: Agent, id: HashId) => agent.deals.fact(id, 'cancel', {}, 'patient');
/** На ресепшене: ресепшен вызывает встречу по ближнему каналу (ADR 0026), устройство пациента подтверждает «пришёл». null — отказ. */
export const arrive = (agent: Agent, id: HashId, link: ProximityLink) => agent.answerMeeting(link, r => r.escrow === id && r.peerRole === 'clinic');
/** Приём был — подтвердить (выплата клинике сразу). */
export const confirmVisit = (agent: Agent, id: HashId) => agent.deals.fact(id, 'received', {}, 'patient');

/** Спор — к арбитру: о фактах (приняли ли, в срок ли), не о качестве лечения. Залог — плата арбитру. */
export async function disputeVisit(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такой записи');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, ClinicQuoteTerms['pay_to']> }).pay_to;
  const f = await agent.deals.fact(id, 'disputed', { reason }, 'patient');
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: payoutIndex(!!a.offer.roles.insurer).arbiter, cap: fee, to: pay.arbiter! }], 'patient');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}
