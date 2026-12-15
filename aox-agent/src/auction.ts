// Участник торгов у агента (ADR 0084, профиль auction/v0): котировка лота, ставка — отпечаток в сделке и задаток
// участия, раскрытие разовым триггером в момент закрытия (не раньше: до закрытия организатор ставку не видит), проверка
// подписанного итога. Итог не сходится или «выиграл» не тот — человеку и арбитру.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUCTION_PROFILE, bidPlan, bidCommit, verifyAuctionResult, commonArbiters, toB64u, Auctioneer, type AuctionOptions, type AuctionDealEvent,
  type Did, type Json, type HashId, type Quote, type AuctionLot, type AuctionResult } from 'aox-core';
import type { ShieldedAddress } from '../../aox-chain/src/index.ts';
import type { Agent } from './agent.ts';

/**
 * Организатор торгов на агенте человека (продавец на доске объявлений и т. п.): общий организатор из ядра, хозяин —
 * агент; события своих сделок торгов агент передаёт ему сам по подписке на сеть.
 */
export function agentAuctioneer(agent: Agent, opts: AuctionOptions): Auctioneer {
  if (!agent.party) throw new Error('агент не подключён к сети AOX');
  const a = new Auctioneer({
    get did() { return agent.did; }, keys: agent.keys, dir: agent.dir,
    dealKey: ref => agent.dealKey(ref), payTo: () => agent.payTo() as never,
    deal: id => agent.provided().deal(id as HashId), fundedAt: id => agent.party?.deal(id)?.funded_at,
    fact: (id, event, data, role) => agent.party!.fact(id, role, event, data),
  }, opts);
  agent.party.on(e => { if (a.isDeal(e.escrow)) void a.escrow(e as unknown as AuctionDealEvent); });
  return a;
}

export interface LotTerms { lot: AuctionLot; arbiters: Did[]; deal_key: Did; pay_to: ShieldedAddress }
export interface CheckedLot { organizer: Did; url: string; quote: Quote; terms: LotTerms }
/** Что агент помнит о ставке: сумма и соль — только у него до раскрытия. */
export interface MyBid { lot: string; organizer: Did; amount: number; salt: string; commit: string; closes_at: string; reveal: boolean; revealed?: boolean; outcome?: 'won' | 'lost' }
const file = (a: Agent) => join(a.dir, 'bids.json');
const bids = (a: Agent): Record<string, MyBid> => existsSync(file(a)) ? JSON.parse(readFileSync(file(a), 'utf8')) : {};
const save = (a: Agent, b: Record<string, MyBid>) => writeFileSync(file(a), JSON.stringify(b, null, 2));
export const myBid = (a: Agent, id: HashId): MyBid | null => bids(a)[id] ?? null;

export async function quoteLot(agent: Agent, o: { organizer: Did; url: string; lot: string }): Promise<CheckedLot> {
  const quote = await agent.deals.requestQuote(o.organizer, o.url, { auction: o.lot });
  const t = quote.terms as unknown as LotTerms;
  if (quote.profile !== AUCTION_PROFILE || t.lot?.lot !== o.lot) throw new Error('котировка — не на этот лот');
  if (!(Date.parse(t.lot.closes_at) > Date.now())) throw new Error('приём ставок закрыт');
  return { organizer: o.organizer, url: o.url, quote, terms: t };
}

/**
 * Ставка: сделка с организатором и арбитром (жребий не нужен — первый общий доверенный), в условиях — только отпечаток;
 * задаток участия блокируется. reveal: false — не раскрывать (так проверяют, что нераскрытый задаток теряется).
 */
export async function placeBid(agent: Agent, c: CheckedLot, o: { amount: number; chain: { did: Did; url: string; chain: string }; arbiters: { trusted: { did: Did; url: string }[] }; reveal?: boolean }): Promise<HashId> {
  const lot = c.terms.lot;
  if (!Number.isSafeInteger(o.amount) || o.amount < lot.min_price) throw new Error(`ставка — не меньше ${lot.min_price}`);
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  const arb = commonArbiters(c.terms.arbiters, o.arbiters.trusted.map(a => a.did))[0];
  if (!arb) throw new Error('нет общего арбитра с организатором');
  const aUrl = o.arbiters.trusted.find(a => a.did === arb)!.url;
  const aq = await agent.deals.requestArbiterQuote(arb, aUrl, AUCTION_PROFILE, { amount: lot.deposit, currency: lot.currency });
  const at = aq.terms as unknown as { deal_key: Did; pay_to: ShieldedAddress };
  const salt = toB64u(crypto.getRandomValues(new Uint8Array(32)));
  const commit = bidCommit({ lot: lot.lot, amount: o.amount, salt });
  const reveal_ms = Date.parse(lot.closes_at) - Date.now() + lot.reveal_ms;
  const ref = `bid:${c.quote.id}`;
  const res = await agent.deals.propose({ profile: AUCTION_PROFILE, roles: { bidder: agent.did, organizer: c.organizer, arbiter: arb },
    terms: { lot: lot.lot, commit, reveal_ms, arbiter_url: aUrl, payment: { mode: 'chain-escrow', chain: o.chain.did, chain_url: o.chain.url, currency: lot.currency,
      plan: bidPlan({ reveal_ms, pay_ms: lot.pay_ms }), keys: { bidder: agent.dealKey(ref), organizer: c.terms.deal_key, arbiter: at.deal_key },
      pay_to: { bidder: agent.payTo(), organizer: c.terms.pay_to, arbiter: at.pay_to } } } as unknown as Json,
    quotes: [c.quote, aq], urls: { [c.organizer]: c.url, [arb]: aUrl } });
  if (!res.ok) throw new Error(`ставка не принята: ${res.refusals.map(x => x.reason).join('; ')}`);
  agent.party!.bind(ref, res.id);
  const f = await agent.deals.fund(res.id, [{ cap: lot.deposit, to: c.terms.pay_to }]);
  if (!f.ok) throw new Error(`задаток не заблокирован: ${f.error}`);
  save(agent, { ...bids(agent), [res.id]: { lot: lot.lot, organizer: c.organizer, amount: o.amount, salt, commit, closes_at: lot.closes_at, reveal: o.reveal !== false } });
  watch(agent);
  arm(agent, res.id);
  return res.id;
}

/** Раскрыть ставку фактом в сети: сумма и соль. Только после закрытия. */
export async function revealBid(agent: Agent, id: HashId) {
  const b = myBid(agent, id);
  if (!b || b.revealed) return;
  if (Date.parse(b.closes_at) > Date.now()) throw new Error('до закрытия торгов ставку не раскрывают');
  const r = await agent.deals.fact(id, 'reveal', { amount: b.amount, salt: b.salt });
  if (!r.ok) throw new Error(r.error ?? 'сеть не приняла раскрытие');
  save(agent, { ...bids(agent), [id]: { ...b, revealed: true } });
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
function arm(agent: Agent, id: HashId) {
  const b = myBid(agent, id);
  if (!b || b.revealed || !b.reveal) return;
  const key = agent.did + id;
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => { timers.delete(key); void revealBid(agent, id).catch(e => { for (const fn of listeners) fn({ deal: id, ok: false, errors: [(e as Error).message] }); }); }, Math.max(0, Date.parse(b.closes_at) - Date.now() + 200)));
}
export function stopBidTimers(agent: Agent) { for (const [k, t] of timers) if (k.startsWith(agent.did)) { clearTimeout(t); timers.delete(k); } }
export function resumeBids(agent: Agent) { watch(agent); for (const id of Object.keys(bids(agent))) arm(agent, id as HashId); }

/** Исход ставки: итог проверен (подпись, раскрытия, правило, наша ставка) — или ошибки, с которыми идти к арбитру. */
export type BidOutcome = { deal: HashId; ok: true; won: boolean; price: number | null; result: AuctionResult } | { deal: HashId; ok: false; errors: string[] };
const listeners: ((o: BidOutcome) => void)[] = [];
export const onBidOutcome = (fn: (o: BidOutcome) => void) => { listeners.push(fn); };
const watching = new WeakSet<object>();
function watch(agent: Agent) {
  if (!agent.party || watching.has(agent.party)) return;
  watching.add(agent.party);
  agent.party.on(e => {
    const f = e.change.fact as { event?: string; role?: string; data?: { result?: unknown } } | undefined;
    if (e.kind !== 'fact' || f?.role !== 'organizer' || (f.event !== 'won' && f.event !== 'lost')) return;
    const b = myBid(agent, e.escrow as HashId);
    if (!b) return;
    const v = verifyAuctionResult(f.data?.result, { organizer: b.organizer, lot: b.lot, mine: { deal: e.escrow, commit: b.commit, amount: b.revealed ? b.amount : null } });
    const won = v.ok && v.result.winner === e.escrow;
    const out: BidOutcome = !v.ok ? { deal: e.escrow as HashId, ok: false, errors: v.errors }
      : won !== (f.event === 'won') ? { deal: e.escrow as HashId, ok: false, errors: [`организатор отметил «${f.event}», а по итогу — ${won ? 'победа' : 'проигрыш'}`] }
      : { deal: e.escrow as HashId, ok: true, won, price: v.result.price, result: v.result };
    save(agent, { ...bids(agent), [e.escrow]: { ...b, outcome: f.event } });
    for (const fn of listeners) fn(out);
  });
}
