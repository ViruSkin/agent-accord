// Подписки и покупки у агента человека (профиль media/v0, ADR 0017): подписка с согласием «продлевать до отмены, не
// дороже X» — агент продлевает сам в конце периода (разовый триггер по сроку из договора, не опрос), подорожание —
// вопрос человеку; отмена; покупка навсегда и прокат; просмотр по коду владения; закрытые посты канала.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { unseal, request, createEnvelope, HttpChannel, fetchLog, holderProofFromQr, decryptWithKey, isKeyed, type Did, type Json, type HashId, type HeldDocument } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, ACCESS_TYPE, MT_PLAY, MT_KEY, mediaPlan, type MediaQuoteTerms, type AccessFields, type Money } from './profile.ts';

export interface ChainRef { did: Did; url: string; chain: string }
export interface Service { did: Did; url: string }
interface Sub { service: Service; plan: string; max: number; active: boolean; until: string; chain: ChainRef }

const subsFile = (a: Agent) => join(a.dir, 'media-subscriptions.json');
const subs = (a: Agent): Record<string, Sub> => existsSync(subsFile(a)) ? JSON.parse(readFileSync(subsFile(a), 'utf8')) as Record<string, Sub> : {};
const saveSubs = (a: Agent, s: Record<string, Sub>) => writeFileSync(subsFile(a), JSON.stringify(s, null, 2));
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Что делать, когда продлить самим нельзя (подорожало, сервис отказал): спросить человека. */
const listeners = new Set<(e: { service: Did; plan: string; reason: string; price?: Money }) => void>();
export const onRenewalProblem = (fn: (e: { service: Did; plan: string; reason: string; price?: Money }) => void) => { listeners.add(fn); return () => listeners.delete(fn); };

/** Купить доступ: подписку (plan) или вещь (item); after — продлить встык к прошлому периоду. Возвращает сделку и документ доступа. */
export async function purchase(agent: Agent, svc: Service, what: { plan: string } | { item: string }, o: { chain: ChainRef; after?: string; maxPrice?: number }): Promise<{ id: HashId; access: HeldDocument; price: Money }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const holder = agent.holderKey(`media:${crypto.randomUUID()}`);
  const { id, price } = await buy(agent, svc, what, { ...o, holder });
  await agent.fetchDocuments(svc.did, svc.url);
  const access = agent.documents.list(ACCESS_TYPE).find(h => h.document.holder === holder);
  if (!access) throw new Error('сервис не выдал доступ');
  return { id, access, price };
}

/**
 * Купить по доверенности (spec 04 §Сделка по доверенности): платит и ведёт сделку представитель, доступ выдаётся на
 * ключ владельца, который дал доверитель (holder); доверитель забирает документ у сервиса сам.
 */
/** allowance — платить из средств доверителя (ADR 0097), а не своими деньгами. */
export async function purchaseFor(agent: Agent, svc: Service, what: { plan: string } | { item: string }, o: { chain: ChainRef; principal: Did; holder: Did; maxPrice?: number; allowance?: string }): Promise<{ id: HashId; price: Money }> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  return buy(agent, svc, what, { ...o, principals: agent.actingFor(o.principal, PROFILE, 'buyer') });
}

async function buy(agent: Agent, svc: Service, what: { plan: string } | { item: string }, o: { chain: ChainRef; holder: Did; after?: string; maxPrice?: number; principals?: Parameters<Agent['deals']['propose']>[0]['principals']; allowance?: string }): Promise<{ id: HashId; price: Money }> {
  const holder = o.holder;
  const quote = await agent.deals.requestQuote(svc.did, svc.url, { ...what, holder, ...(o.after ? { after: o.after } : {}) });
  const t = quote.terms as unknown as MediaQuoteTerms;
  if (t.holder !== holder) throw new Error('ключ владельца в котировке не наш');
  const { price } = await unseal(t.price as never, agent.keys) as unknown as { price: Money };
  if (o.maxPrice !== undefined && price.amount > o.maxPrice) throw Object.assign(new Error(`цена ${price.amount / 100} выше согласия ${o.maxPrice / 100}`), { price });
  const ref = `media:${quote.id}`;
  const terms = { what: t.what as unknown as Json, service_url: svc.url, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: price.currency, plan: mediaPlan({ issue_ms: 10 * 60_000 }),
    keys: { buyer: agent.dealKey(ref), provider: t.deal_key }, pay_to: { buyer: agent.payTo(), provider: t.pay_to } } } as unknown as Json;
  const res = await agent.deals.propose({ profile: PROFILE, roles: { buyer: agent.did, provider: svc.did }, terms, quotes: [quote], urls: { [svc.did]: svc.url }, ...(o.principals ? { principals: o.principals } : {}) });
  if (!res.ok) throw new Error(`сервис не согласился: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const issued = new Promise<void>(r => { const off = agent.party!.on(e => { if (e.escrow === res.id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'issued') { off(); r(); } }); });
  const f = o.allowance ? await agent.payFromAllowance(o.allowance, res.id, [{ payout: 0, cap: price.amount, to: t.pay_to }]) : await agent.deals.fund(res.id, [{ cap: price.amount, to: t.pay_to }]);
  if (!f.ok) throw new Error(`оплата не заблокирована: ${f.error}`);
  await issued;
  return { id: res.id, price };
}

/**
 * Подписаться: первый период сейчас, дальше агент продлевает сам — ровно в конце периода, если цена не выше maxPrice.
 * Это согласие человека; отменить — cancelSubscription.
 */
export async function subscribe(agent: Agent, svc: Service, plan: string, o: { chain: ChainRef; maxPrice: number }) {
  const r = await purchase(agent, svc, { plan }, { chain: o.chain, maxPrice: o.maxPrice });
  const all = subs(agent);
  all[svc.did] = { service: svc, plan, max: o.maxPrice, active: true, until: fieldsOf(r.access).until, chain: o.chain };
  saveSubs(agent, all);
  arm(agent, svc.did);
  return r;
}
/** Отменить подписку: следующего периода не будет; оплаченный период действует до конца. */
export function cancelSubscription(agent: Agent, service: Did) {
  const all = subs(agent); if (all[service]) { all[service]!.active = false; saveSubs(agent, all); }
  const t = timers.get(agent.did + service); if (t) { clearTimeout(t); timers.delete(agent.did + service); }
}
/** Поставить разовые триггеры продления по всем действующим подпискам (после запуска агента). */
export function resumeSubscriptions(agent: Agent) { for (const [d, s] of Object.entries(subs(agent))) if (s.active) arm(agent, d as Did); }
export function stopRenewals(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(agent.did)) { clearTimeout(t); timers.delete(k); } }

/** Наибольшая задержка setTimeout (~24,8 суток): дольше — таймер сработает сразу, поэтому длинный срок ставим частями. */
const MAX_DELAY = 2 ** 31 - 1;
/** Продлевать не раньше чем за минуту до конца периода — предохранитель от любых сбоев триггера. */
const RENEW_EARLY_MS = 60_000;

function arm(agent: Agent, service: Did) {
  const s = subs(agent)[service];
  if (!s?.active) return;
  const k = agent.did + service;
  const old = timers.get(k); if (old) clearTimeout(old);
  // срок из договора: ровно в конце периода — один раз (длинный срок — частями, каждая часть — тоже разовый триггер)
  const left = Date.parse(s.until) - Date.now();
  timers.set(k, setTimeout(() => { timers.delete(k); if (left > MAX_DELAY) arm(agent, service); else void renew(agent, service); }, Math.max(0, Math.min(left, MAX_DELAY))));
}
async function renew(agent: Agent, service: Did) {
  const s = subs(agent)[service];
  if (!s?.active) return;
  if (Date.parse(s.until) - Date.now() > RENEW_EARLY_MS) { arm(agent, service); return; }   // рано — период ещё идёт
  try {
    const r = await purchase(agent, s.service, { plan: s.plan }, { chain: s.chain, after: s.until, maxPrice: s.max });
    const all = subs(agent); all[service]!.until = fieldsOf(r.access).until; saveSubs(agent, all);
    arm(agent, service);
  } catch (e) {
    const all = subs(agent); all[service]!.active = false; saveSubs(agent, all);
    for (const fn of listeners) fn({ service, plan: s.plan, reason: (e as Error).message, ...((e as { price?: Money }).price ? { price: (e as { price: Money }).price } : {}) });
  }
}
export const subscription = (agent: Agent, service: Did): Sub | null => subs(agent)[service] ?? null;
export const fieldsOf = (h: HeldDocument) => Object.fromEntries(h.disclosures.map(d => [d.name, d.value])) as unknown as AccessFields;

/** Доступы человека к сервису, действующие сейчас. */
const accessNow = (agent: Agent, name?: string) => agent.documents.list(ACCESS_TYPE).filter(h => { const f = fieldsOf(h); return (!name || f.service === name) && Date.parse(f.from) <= Date.now() && Date.now() < Date.parse(f.until); });

/** Смотреть или слушать: перебрать свои доступы и показать сервису код владения. */
export async function play(agent: Agent, svc: Service, item: string): Promise<{ title: string; content: string }> {
  let last = 'нет действующего доступа';
  for (const h of accessNow(agent)) {
    try {
      const res = await request(new HttpChannel(svc.url), agent.keys, createEnvelope(agent.keys, { to: svc.did, type: MT_PLAY, body: { item, proof: holderProofFromQr(agent.holderCode(h.document.id, agent.did)) as unknown as Json } }), MT_PLAY);
      return res.body as { title: string; content: string };
    } catch (e) { last = (e as Error).message; }
  }
  throw new Error(last);
}

/** Посты канала: журнал канала открыт, посты зашифрованы ключом периода; ключи берём по своей подписке и храним у себя. */
export async function readPosts(agent: Agent, svc: Service): Promise<{ at: string; text: string | null }[]> {
  const kf = join(agent.dir, 'media-keys.json');
  const keys = existsSync(kf) ? JSON.parse(readFileSync(kf, 'utf8')) as Record<string, string> : {};
  const { records } = await fetchLog(new HttpChannel(svc.url), agent.keys, svc.did);
  const out: { at: string; text: string | null }[] = [];
  for (const r of records.filter(x => x.type === 'media.post')) {
    const b = r.body as { epoch: number; at: string; body: unknown };
    const kid = `${svc.did}#${b.epoch}`;
    if (!keys[kid]) for (const h of agent.documents.list(ACCESS_TYPE).filter(x => fieldsOf(x).kind === 'subscription')) {
      try {
        const res = await request(new HttpChannel(svc.url), agent.keys, createEnvelope(agent.keys, { to: svc.did, type: MT_KEY, body: { epoch: b.epoch, proof: holderProofFromQr(agent.holderCode(h.document.id, agent.did)) as unknown as Json } }), MT_KEY);
        keys[kid] = ((await agent.unsealForHolder((res.body as { key: unknown }).key, h.document.holder)) as { key: string }).key;
        writeFileSync(kf, JSON.stringify(keys), { mode: 0o600 });
        break;
      } catch { /* эта подписка не покрывает период */ }
    }
    out.push({ at: b.at, text: keys[kid] && isKeyed(b.body) ? ((await decryptWithKey(b.body, keys[kid]!)) as { text: string }).text : null });
  }
  return out;
}
