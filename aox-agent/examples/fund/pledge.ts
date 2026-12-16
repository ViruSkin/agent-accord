// Взнос в сбор средств у агента участника (профиль fund/v0, ADR 0089): котировка организатора — сбор как в каталоге,
// группа сети в котировке; взнос — своя сделка со скрытым условием «не меньше суммы взноса в валюте сбора». Итог
// приходит из сети: набралось — деньги организатору; нет — всё назад само. До решения можно передумать.
// Подряд после сбора: когда набралось и организатор назвал исполнителя (award), агент сам сверяет его паспорт и
// общий договор сбора (план и ключи — по профилю) и скрыто переносит взнос туда (ADR 0094, 0095): сеть не видит, из
// каких взносов собран договор; организатору деньги не приходят. Award не по профилю — в срок переноса взнос себе.
import { verifyCredentialBundle, type Did, type Json, type Quote, type HashId } from 'aox-core';
import { hex, randomField, isFieldHex, moveCommit, decryptFor, type DealEvent } from '../../../aox-chain/src/index.ts';
import type { Agent, Hit } from '../../src/agent.ts';
import { PROFILE, pledgePlan, contractPlan, contractId, contractKeys, contractTerms, type Award, type AwardData, type AwardSecret, type FundQuoteTerms, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface CheckedCampaign { organizer: Did; url: string; quote: Quote; terms: FundQuoteTerms }
export type PledgeOutcome = { result: 'reached' } | { result: 'refunded'; reason: string };
/** Подряд: взнос перенесён в договор с исполнителем; исполнителя к сроку не назвали — назад; назвали не по профилю — не переносим. */
export type ContractOutcome = { result: 'moved'; contract: string; executor: Did } | { result: 'refunded' } | { result: 'rejected'; errors: string[] };

/** Котировка по находке (fund.campaign): цель, наименьший взнос и срок — как в каталоге. */
export async function quoteCampaign(agent: Agent, hit: Hit): Promise<CheckedCampaign> {
  if (!hit.url) throw new Error('у организатора неизвестен адрес');
  const listed = hit.record.body as unknown as { code: string; target: Money; min_pledge: Money; withdraw_until: string; decide_at: string; award_until?: string; finish_by?: string };
  const quote = await agent.deals.requestQuote(hit.author, hit.url, { campaign: listed.code } as unknown as Json);
  const t = quote.terms as unknown as FundQuoteTerms, c = t.campaign;
  if (c.code !== listed.code || c.target.amount !== listed.target.amount || c.target.currency !== listed.target.currency) throw new Error('котировка — не на этот сбор или не с той целью');
  if (c.min_pledge !== listed.min_pledge.amount) throw new Error('наименьший взнос не как в каталоге');
  if (Math.abs(c.decide_at - Date.parse(listed.decide_at)) > 60_000 || c.decide_at <= Date.now()) throw new Error('срок сбора не как в каталоге');
  if (Math.abs(c.withdraw_until - Date.parse(listed.withdraw_until)) > 60_000 || !(c.withdraw_until < c.decide_at)) throw new Error('срок отзыва не как в каталоге');
  const near = (a: number | undefined, b: string | undefined) => a === undefined ? b === undefined : b !== undefined && Math.abs(a - Date.parse(b)) <= 60_000;
  if (!near(c.award?.until, listed.award_until) || !near(c.award?.finish_by, listed.finish_by)) throw new Error('подряд после сбора не как в каталоге');
  if (c.award && !(c.decide_at < c.award.until && c.award.until < c.award.finish_by)) throw new Error('сроки подряда — после решения');
  if (!/^sha256:[0-9a-f]{64}$/.test(t.group)) throw new Error('в котировке нет группы сети');
  return { organizer: hit.author, url: hit.url, quote, terms: t };
}

/** Внести: соглашение и блокировка взноса со скрытым условием. outcome — итог сбора для этого взноса. */
export async function pledge(agent: Agent, c: CheckedCampaign, o: { amount: number; chain: ChainRef }): Promise<{ id: HashId; withdraw_until: number; outcome: Promise<PledgeOutcome>; contract: Promise<ContractOutcome> | null }> {
  const cp = c.terms.campaign;
  if (!Number.isSafeInteger(o.amount) || o.amount < cp.min_pledge) throw new Error(`взнос — не меньше ${cp.min_pledge}`);
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const ref = `fund:${c.quote.id}`, salt = hex(randomField());
  const terms = {
    campaign: cp.code, organizer_url: c.url, pledge: { amount: o.amount, salt },
    payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: cp.target.currency, plan: pledgePlan(c.terms.group, cp.withdraw_until, cp.award),
      keys: { backer: agent.dealKey(ref), organizer: c.terms.deal_key }, pay_to: { backer: agent.payTo(), organizer: c.terms.pay_to } },
  } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { backer: agent.did, organizer: c.organizer }, terms, quotes: [c.quote], urls: { [c.organizer]: c.url } });
  if (!res.ok) throw new Error(`взнос не принят: ${res.refusals.map(x => x.reason).join('; ')}`);
  const id = res.id;
  agent.party!.bind(ref, id);
  let cancelled = false;
  const outcome = new Promise<PledgeOutcome>(resolve => {
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== id) return;
      if (e.kind === 'fact' && (e.change.fact as { event?: string } | null)?.event === 'cancel') cancelled = true;
      if (e.kind === 'group') { off(); resolve(e.change.outcome === 'reached' ? { result: 'reached' } : { result: 'refunded', reason: 'не набралось' }); }
      else if (e.kind === 'closed' && (e.change.closure as { refunded?: boolean } | null)?.refunded) { off(); resolve({ result: 'refunded', reason: cancelled ? 'отказ до решения' : 'возврат' }); }
    }, { replay: true });
  });
  const contract = cp.award ? follow(agent, { id, ref, amount: o.amount, award: cp.award, group: c.terms.group }) : null;
  const f = await agent.deals.fund(id, [{ cap: o.amount, to: c.terms.pay_to }], { min: o.amount, salt });
  if (!f.ok) throw new Error(`взнос не заблокирован: ${f.error}`);
  return { id, withdraw_until: cp.withdraw_until, outcome, contract };
}

/**
 * Подряд: ждём «набралось» и award организатора; сверяем исполнителя (паспорт организации от доверенного реестра) и
 * договор (id, план и ключи — по профилю, хеш — как в award); переносим взнос целиком в договор. Не сходится — не
 * переносим: к сроку award.until взнос вернётся сам.
 */
function follow(agent: Agent, o: { id: HashId; ref: string; amount: number; award: Award; group: string }): Promise<ContractOutcome> {
  const party = agent.party!;
  return new Promise<ContractOutcome>(resolve => {
    let reached = false, award: AwardData | null = null, busy = false;
    const off = agent.onDeals((e: DealEvent) => {
      if (e.escrow !== o.id) return;
      const f = e.change.fact as { event?: string; role?: string; data?: unknown } | undefined;
      if (e.kind === 'group' && e.change.outcome === 'reached') reached = true;
      if (e.kind === 'fact' && f?.event === 'award' && f.role === 'organizer') award = f.data as AwardData;
      if (e.kind === 'closed') { off(); if (!busy) resolve({ result: 'refunded' }); return; }
      // по award сеть увела строку взноса в дерево записей: перенести в договор или, если award не по профилю, забрать себе
      if (e.kind !== 'hidden' || !e.line?.hidden || busy) return;
      busy = true;
      const line = e.line.index, until = e.line.hidden.until;
      void (async () => {
        const secret = award?.sealed ? await decryptFor<AwardSecret>(award.sealed, party.keyFor(o.id)) : null;
        const errs = !reached ? ['сбор не набрал цель'] : !secret ? ['award не для нас'] : await awardErrors(agent, o, secret, award!.moves?.[0]?.commit);
        if (errs.length) { off(); takeBack(agent, o.id, line, until); return resolve({ result: 'rejected', errors: errs }); }
        const x = secret!.executor;
        party.bind(o.ref, secret!.escrow);
        const r = await party.moveHidden({ escrow: o.id, line }, { escrow: secret!.escrow, terms: secret!.terms, salt: secret!.salt, plan: contractPlan(o.award.finish_by), keys: contractKeys(secret!.organizer_key, x.key) },
          [{ payout: 0, cap: o.amount, to: x.pay_to }]);
        off();
        if (!r.ok) takeBack(agent, o.id, line, until);
        resolve(r.ok ? { result: 'moved', contract: secret!.escrow, executor: x.did } : { result: 'rejected', errors: [`перенос: ${r.error}`] });
      })();
    }, { replay: true });
  });
}

/** Не перенесли — ровно в срок переноса (разовый триггер) забрать взнос себе записью кошелька. */
function takeBack(agent: Agent, id: HashId, line: number, until: number) {
  setTimeout(() => { void agent.party!.moveHidden({ escrow: id, line }, null, [], { back: true }); }, Math.max(0, until - Date.now()) + 1500);
}

/** Award по профилю: паспорт исполнителя (организация), договор — общий договор сбора, хеш условий и назначения сходятся, срок не прошёл. */
async function awardErrors(agent: Agent, o: { award: Award; group: string }, a: AwardSecret, commit: string | undefined): Promise<string[]> {
  const errs: string[] = [];
  if (Date.now() >= o.award.until) errs.push('срок выбора исполнителя прошёл');
  const x = a?.executor;
  if (!x?.did || !x.key || !x.pay_to) return [...errs, 'в award нет исполнителя'];
  const v = verifyCredentialBundle(x.credential, x.did, (await agent.trust()).view);
  if (!v.ok) errs.push(`паспорт исполнителя: ${v.errors.join('; ')}`);
  else if (typeof v.claims.legal_name !== 'string') errs.push('исполнитель — не организация');
  if (x.pay_to.did !== x.did) errs.push('адрес выплаты — не исполнителя');
  if (a.escrow !== contractId(o.group)) errs.push('договор в award — не общий договор этого сбора');
  else if (!a.organizer_key || a.terms !== contractTerms(o.award.finish_by, contractKeys(a.organizer_key, x.key))) errs.push('план или ключи договора — не по профилю');
  else if (!isFieldHex(a.salt) || commit !== hex(moveCommit(a.escrow, a.terms, BigInt(a.salt)))) errs.push('хеш назначения в факте — не этот договор');
  return errs;
}

/** Передумать до срока отзыва: взнос назад. Позже отказ взнос не вернёт — агент его и не отправляет. */
export async function withdrawPledge(agent: Agent, id: HashId, until: number) {
  if (Date.now() >= until) throw new Error('срок отзыва прошёл');
  return agent.deals.fact(id, 'cancel', {}, 'backer');
}
