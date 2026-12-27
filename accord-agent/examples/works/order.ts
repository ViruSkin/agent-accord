// Заказчик работ (ADR 0036, профиль works/v0): смета исполнителя с проверкой допуска, арбитр жребием, оплата этапов в
// эскроу сети, проверка акта и файлов результата до принятия этапа, остановка работы, спор по этапу. Длинная работа
// (больше 4 этапов): вся сумма заблокирована сразу; продолжение — своя сделка, строка переносится туда (ADR 0094).
import { seal, unseal, arbiterQuoteFee, commonArbiters, openDispute, verifyCredentialBundle, request, createEnvelope, HttpChannel, fromB64u,
  type Did, type Json, type Quote, type HashId, type ArbiterFeeCap, type MeetingToken, type ProximityLink } from 'accord-core';
import type { Agent } from '../../src/index.ts';
import { PROFILE, MAX_STAGES, LONG_HEAD, nextMax, continueTerms, PERMIT, DEFAULT_FEE_CAP, contractPlan, arbiterPayout, earnestOk, stageLines, drawArbiter, actHash, fileOk, ev, pricesOk,
  type Trade, type Act, type Money, type ContractorQuoteTerms, type PricePart } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface ArbiterChoice { trusted: { did: Did; url: string }[]; fee_cap?: ArbiterFeeCap }
export interface CheckedWorks {
  contractor: Did; url: string; quote: Quote; terms: ContractorQuoteTerms; price: PricePart; claims: Record<string, Json>;
  arbiter: { did: Did; url: string; quote: Quote; fee: number }; arbiter_pool: Did[]; arbiter_quotes: Quote[]; arbiter_fee_cap: ArbiterFeeCap;
}

/** Смета исполнителя: этапы, цены (запечатаны для нас), паспорт исполнителя с допуском; арбитр — жребием из общих. */
export async function quoteWorks(agent: Agent, c: { author: Did; url: string | null }, o: { trade: Trade; job: string; arbiters: ArbiterChoice; change_of?: HashId; continues?: HashId; preliminary?: boolean; tender?: { lot: string; price: number } }): Promise<CheckedWorks> {
  if (!c.url) throw new Error('у исполнителя неизвестен адрес');
  const pid = o.change_of ?? o.continues, parent = pid ? agent.deals.agreement(pid) : null;
  if (pid && (!parent || parent.offer.roles.contractor !== c.author)) throw new Error('доп. смета и продолжение — только к своей работе у этого исполнителя');
  const quote = await agent.deals.requestQuote(c.author, c.url, { trade: o.trade, job: o.job, ...(o.change_of ? { change_of: o.change_of } : {}), ...(o.continues ? { continues: o.continues } : {}),
    ...(o.preliminary ? { preliminary: true } : {}), ...(o.tender ? { lot: o.tender.lot } : {}) });
  const t = quote.terms as unknown as ContractorQuoteTerms;
  if ((t.tender ?? null) !== (o.tender?.lot ?? null)) throw new Error('смета — не по нашему тендеру');
  const head = t.next ? LONG_HEAD : MAX_STAGES - (t.warranty ? 1 : 0);
  if (t.trade !== o.trade || !Array.isArray(t.stages) || t.stages.length < 1 || t.stages.length > head) throw new Error('смета не на эту работу');
  if (t.next && (!Array.isArray(t.next) || t.next.length < 1 || t.next.length > nextMax(t.warranty) || t.tender || t.change_of)) throw new Error(`длинная работа — до ${nextMax(t.warranty)} этапов продолжения, не по тендеру`);
  if ((t.change_of ?? null) !== (o.change_of ?? null) || (t.continues ?? null) !== (o.continues ?? null)) throw new Error('смета не к той работе');
  const v = verifyCredentialBundle(t.credential, c.author, (await agent.trust()).view);
  if (!v.ok) throw new Error(`паспорт исполнителя: ${v.errors.join('; ')}`);
  const permit = PERMIT[o.trade];
  if (permit && v.claims[permit] !== true) throw new Error('у исполнителя нет допуска к этим работам');
  const price = await unseal(t.prices as never, agent.keys) as unknown as PricePart;
  if (!pricesOk(price, t.stages, t.next)) throw new Error('цены этапов не сходятся с итогом');
  if (o.tender && price.total.amount !== o.tender.price) throw new Error('итог сметы — не цена победившей ставки');
  if (!!o.preliminary !== !!t.earnest || !earnestOk(t, price)) throw new Error(o.preliminary ? 'исполнитель не предложил предварительный договор с понятным задатком' : 'задатка не просили');
  for (const ss of [t.stages, t.next ?? []]) for (let k = 1; k < ss.length; k++) if (ss[k]!.due_ms <= ss[k - 1]!.due_ms) throw new Error('сроки этапов должны расти');
  const mine = o.arbiters.trusted.map(a => a.did), myCap = o.arbiters.fee_cap ?? DEFAULT_FEE_CAP;
  const arbiter_quotes: Quote[] = [];
  for (const d of commonArbiters(t.arbiters, mine)) {
    const a = o.arbiters.trusted.find(x => x.did === d)!;
    try { arbiter_quotes.push(await agent.deals.requestArbiterQuote(a.did, a.url, PROFILE, price.total)); } catch { /* недоступен — без него */ }
  }
  const fees = new Map(arbiter_quotes.map(q => [q.issuer, arbiterQuoteFee(q, price.total.amount)] as const));
  // доп. смета и продолжение — у того же арбитра, что и основная работа
  const pick = parent ? (fees.has(parent.offer.roles.arbiter!) ? parent.offer.roles.arbiter! : null) : drawArbiter({ lists: [t.arbiters, mine], caps: [t.arbiter_fee_cap, myCap], fees, seed: quote.id }).pick;
  if (!pick) throw new Error('нет общего арбитра с подходящей платой — без арбитра работа невозможна');
  return { contractor: c.author, url: c.url, quote, terms: t, price, claims: v.claims,
    arbiter: { did: pick, url: o.arbiters.trusted.find(x => x.did === pick)!.url, quote: arbiter_quotes.find(q => q.issuer === pick)!, fee: fees.get(pick)! },
    arbiter_pool: mine, arbiter_quotes, arbiter_fee_cap: myCap };
}

/** Заказ: соглашение по плану этапов, оплата всех этапов блокируется в эскроу сети сразу. */
export async function orderWorks(agent: Agent, w: CheckedWorks, o: { chain: ChainRef }): Promise<HashId> {
  const { id } = await proposeWorks(agent, w, o);
  // предварительный договор — сразу только задаток, этапы — остатком к сроку
  const f = await agent.deals.fund(id, w.terms.earnest ? [{ cap: w.terms.earnest.amount, to: w.terms.pay_to }] : stageLines(w.price).map(cap => ({ cap, to: w.terms.pay_to })));
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  return id;
}

/**
 * Продолжение длинной работы: смета продолжения у исполнителя — те же этапы и цены, что в первой сделке; соглашение;
 * исполнитель называет его фактом continue в первой сделке — сверяем хеш плана и ключей и переносим строку
 * продолжения туда целиком (ADR 0094). Деньги не выходят из эскроу.
 */
export async function continueWorks(agent: Agent, id: HashId, o: { arbiters: ArbiterChoice; chain: ChainRef }): Promise<HashId> {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого заказа');
  const pt = a.offer.quotes.find(q => q.issuer === a.offer.roles.contractor)!.terms as unknown as ContractorQuoteTerms;
  if (!pt.next) throw new Error('у этой работы нет продолжения');
  const pp = await unseal((a.offer.terms as Record<string, Json>).prices as never, agent.keys) as unknown as PricePart;
  const w = await quoteWorks(agent, { author: a.offer.roles.contractor!, url: String((a.offer.terms as Record<string, Json>).contractor_url) }, { trade: pt.trade, job: pt.job, arbiters: o.arbiters, continues: id });
  if (JSON.stringify(w.terms.stages) !== JSON.stringify(pt.next) || JSON.stringify(w.price.stages) !== JSON.stringify(pp.next)
    || JSON.stringify(w.terms.warranty ?? null) !== JSON.stringify(pt.warranty ?? null) || (w.price.retention?.amount ?? 0) !== (pp.retention?.amount ?? 0)) throw new Error('смета продолжения — не те этапы, цены и гарантия, что в первой сделке');
  const party = agent.party!;
  const line = (party.deal(id)?.lines ?? []).findIndex(l => l?.payout === arbiterPayout(pt) - 1 && l.state === 'locked' && !!l.opening);
  if (line < 0) throw new Error('строки продолжения нет');
  const { id: next, payment } = await proposeWorks(agent, w, o);
  // исполнитель называет продолжение фактом continue (событие сети; мог успеть до нашей подписки — смотрим и сразу)
  const m = await new Promise<{ escrow: string; terms: string }>(resolve => {
    const find = () => ((party.deal(id)?.facts ?? []).filter(x => x.event === 'continue' && x.role === 'contractor').at(-1)?.data as { moves?: { escrow: string; terms: string }[] } | undefined)?.moves?.[0];
    const off = agent.onDeals(e => { if (e.escrow !== id || e.kind !== 'fact') return; const x = find(); if (x) { off(); resolve(x); } });
    const x = find(); if (x) { off(); resolve(x); }
  });
  if (m.escrow !== next) throw new Error('исполнитель назвал не ту сделку продолжения');
  if (m.terms !== continueTerms(payment)) throw new Error('план или ключи продолжения в факте — не наши');
  const r = await party.move({ escrow: id, line }, { escrow: next, plan: payment.plan as never, keys: payment.keys }, stageLines(w.price).map((cap, k) => ({ payout: k, cap, to: w.terms.pay_to })));
  if (!r.ok) throw new Error(`перенос в продолжение: ${r.error}`);
  return next;
}

/** Соглашение по смете (без оплаты): ключ заказчика по ссылке на котировку. */
async function proposeWorks(agent: Agent, w: CheckedWorks, o: { chain: ChainRef }): Promise<{ id: HashId; ref: string; payment: { plan: unknown; keys: Record<string, Did> } }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `works:${w.quote.id}`;
  const at = w.arbiter.quote.terms as unknown as { deal_key: Did; pay_to: ContractorQuoteTerms['pay_to'] };
  const terms = {
    trade: w.terms.trade, job: w.terms.job, contractor_url: w.url, ...(w.terms.change_of ? { change_of: w.terms.change_of } : {}), ...(w.terms.continues ? { continues: w.terms.continues } : {}),
    prices: await seal(w.price as unknown as Json, [agent.did, w.contractor]),
    arbiter_pool: w.arbiter_pool, arbiter_quotes: w.arbiter_quotes as unknown as Json, arbiter_fee_cap: w.arbiter_fee_cap as unknown as Json, arbiter_url: w.arbiter.url,
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: w.price.total.currency, plan: contractPlan(w.terms, w.price.total.amount),
      keys: { client: agent.dealKey(ref), contractor: w.terms.deal_key, arbiter: at.deal_key }, pay_to: { client: agent.payTo(), contractor: w.terms.pay_to, arbiter: at.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { client: agent.did, contractor: w.contractor, arbiter: w.arbiter.did }, terms,
    quotes: [w.quote, w.arbiter.quote], urls: { [w.contractor]: w.url, [w.arbiter.did]: w.arbiter.url } });
  if (!res.ok) throw new Error(`исполнитель не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const pay = (terms as unknown as { payment: { plan: unknown; keys: Record<string, Did> } }).payment;
  return { id: res.id, ref, payment: { plan: pay.plan, keys: pay.keys } };
}

/** Предварительный договор: внести остаток — этапы (первый за вычетом задатка) и удержание, к сроку из сметы. */
export async function payWorksRest(agent: Agent, id: HashId) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого заказа');
  const t = a.offer.quotes.find(q => q.issuer === a.offer.roles.contractor)!.terms as unknown as ContractorQuoteTerms;
  if (!t.earnest) throw new Error('это не предварительный договор');
  const price = await unseal((a.offer.terms as Record<string, Json>).prices as never, agent.keys) as unknown as PricePart;
  const d = await agent.deals.deposit(id, stageLines(price, t.earnest).map((cap, k) => ({ payout: k, cap, to: t.pay_to })), 'client');
  if (!d.ok) throw new Error(`остаток не внесён: ${d.error}`);
}
/** Отказаться от предварительного договора до оплаты остатка: задаток останется у исполнителя. */
export async function withdrawWorks(agent: Agent, id: HashId, reason: string) {
  const r = await agent.deals.fact(id, 'withdraw', { reason });
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
}

/** Акты и файлы результата у исполнителя (только для заказчика этой сделки). */
export async function fetchActs(agent: Agent, id: HashId): Promise<{ acts: (Act | null)[]; files: Record<string, Uint8Array> }> {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого заказа');
  const url = String((a.offer.terms as Record<string, Json>).contractor_url);
  const r = await request(new HttpChannel(url), agent.keys, createEnvelope(agent.keys, { to: a.offer.roles.contractor!, type: 'works.act', body: { agreement: id } }), 'works.act');
  const b = r.body as unknown as { acts: (Act | null)[]; files: Record<string, string> };
  return { acts: b.acts, files: Object.fromEntries(Object.entries(b.files).map(([k, v]) => [k, fromB64u(v)])) };
}

/** Сдан ли этап и под какой акт (хеш из факта done_k). */
export function reported(agent: Agent, id: HashId, stage: number): string | null {
  const facts = agent.party?.deal(id)?.facts ?? [];
  const f = [...facts].reverse().find(x => x.event === ev('done', stage) && x.role === 'contractor');
  return f ? String((f.data as { about?: unknown } | null)?.about ?? '') : null;
}

/**
 * Принять этап: акт тот, что сдан в сеть (хеш), каждый файл результата сходится с актом. Иначе — отказ: принимать
 * не то, что сдано, агент не будет. Принятие освобождает выплату за этап.
 */
export async function acceptStage(agent: Agent, id: HashId, stage: number) {
  const about = reported(agent, id, stage);
  if (!about) throw new Error(`этап ${stage + 1} ещё не сдан`);
  const { acts, files } = await fetchActs(agent, id);
  const act = acts[stage];
  if (!act || actHash(act) !== about) throw new Error('акт у исполнителя не тот, что сдан в сеть');
  for (const f of act.files) if (!files[f.id] || !fileOk(act, f.name, files[f.id]!)) throw new Error(`файл ${f.name} не сходится с актом`);
  const r = await agent.deals.fact(id, ev('accepted', stage), { about });
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
  return { act, files: act.files.map(f => ({ name: f.name, data: files[f.id]! })) };
}

/**
 * Сдача на месте (ADR 0076): мастер рядом, акт этапа у него. Агент забирает акт, сверяет файлы и подтверждает встречу
 * по ближнему каналу только под хеш этого акта — этим этап принят. null — встреча не подтверждена.
 */
export async function acceptOnSite(agent: Agent, id: HashId, stage: number, link: ProximityLink): Promise<MeetingToken | null> {
  const a = agent.deals.agreement(id);
  const t = a?.offer.quotes.find(q => q.issuer === a.offer.roles.contractor)?.terms as unknown as ContractorQuoteTerms | undefined;
  if (!t?.stages[stage]?.on_site) throw new Error('этот этап сдаётся не на месте');
  const { acts, files } = await fetchActs(agent, id);
  const act = acts[stage];
  if (!act) throw new Error('акта этапа ещё нет');
  for (const f of act.files) if (!files[f.id] || !fileOk(act, f.name, files[f.id]!)) throw new Error(`файл ${f.name} не сходится с актом`);
  const h = actHash(act);
  return agent.answerMeeting(link, q => q.escrow === id && q.peerRole === 'contractor' && q.about === h);
}

/** Остановить работу: несданные этапы отменяются, деньги за них возвращаются. Сданные этапы оплачиваются как обычно. */
export async function stopWorks(agent: Agent, id: HashId, reason: string) {
  const r = await agent.deals.fact(id, 'stop', { reason });
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
}

/** Спор — к арбитру: факт «спор» замораживает невыплаченное, залог — плата арбитру (платит проигравший), заявление. */
export async function disputeWorks(agent: Agent, id: HashId, reason: string) {
  const a = agent.deals.agreement(id);
  if (!a) throw new Error('нет такого заказа');
  const t = a.offer.terms as Record<string, Json>, arb = a.offer.roles.arbiter!;
  const q = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === arb)!;
  const fee = ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
  const pay = (t.payment as unknown as { pay_to: Record<string, ContractorQuoteTerms['pay_to']> });
  const ct = a.offer.quotes.find(x => x.issuer === a.offer.roles.contractor)!.terms as unknown as ContractorQuoteTerms;
  const f = await agent.deals.fact(id, 'disputed', { reason });
  if (!f.ok) throw new Error(f.error ?? 'сеть не приняла спор');
  const d = await agent.deals.deposit(id, [{ payout: arbiterPayout(ct), cap: fee, to: pay.pay_to.arbiter! }], 'client');
  if (!d.ok) throw new Error(`залог не внесён: ${d.error}`);
  return openDispute(new HttpChannel(String(t.arbiter_url)), agent.keys, arb, id, reason);
}

/** Претензия в гарантийный срок: удержание замораживается, исполнитель должен исправить за fix_ms — иначе оно вернётся нам. */
export async function claimDefect(agent: Agent, id: HashId, what: string) {
  const r = await agent.deals.fact(id, 'defect', { what });
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
}
/** Исправление принято: удержание — исполнителю. */
export async function acceptFix(agent: Agent, id: HashId) {
  const r = await agent.deals.fact(id, 'fix_accepted');
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
}
