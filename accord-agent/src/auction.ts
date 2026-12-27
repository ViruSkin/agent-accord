// Торги у агента (ADR 0084): организатор и участник — общие, из ядра; агент — их хозяин (ключи, папка, сделки, сеть).
import { AUCTION_PROFILE, Auctioneer, Bidder, type AuctionOptions, type AuctionDealEvent, type BidOutcome, type CheckedLot, type MyBid, type Did, type HashId } from 'accord-core';
import type { Agent } from './agent.ts';

/**
 * Организатор торгов на агенте человека (продавец на доске объявлений и т. п.): общий организатор из ядра, хозяин —
 * агент; события своих сделок торгов агент передаёт ему сам по подписке на сеть.
 */
export function agentAuctioneer(agent: Agent, opts: AuctionOptions): Auctioneer {
  if (!agent.party) throw new Error('агент не подключён к сети Accord');
  const a = new Auctioneer({
    get did() { return agent.did; }, keys: agent.keys, dir: agent.dir,
    dealKey: ref => agent.dealKey(ref), payTo: () => agent.payTo() as never,
    deal: id => agent.provided().deal(id as HashId), fundedAt: id => agent.party?.deal(id)?.funded_at,
    fact: (id, event, data, role) => agent.party!.fact(id, role, event, data),
    deposit: (id, role, currency, lines) => agent.party!.deposit(id, role, currency, lines as never),
    deals: () => agent.provided().deals(), view: id => agent.party?.deal(id) as never,
  }, opts);
  agent.onDeals(e => { if (a.isDeal(e.escrow)) void a.escrow(e as unknown as AuctionDealEvent); }, { replay: true });
  void a.resume().catch(err => opts.log?.(`торги: восстановление: ${(err as Error).message}`));   // после перезапуска агента
  return a;
}

export type { LotTerms, CheckedLot, MyBid, BidOutcome } from 'accord-core';

// ---------- участник ----------

const bidders = new WeakMap<Agent, Bidder>();
const listeners: ((o: BidOutcome) => void)[] = [];
/** Исходы ставок всех агентов процесса (человеку — проверенный итог или ошибки для арбитра). */
export const onBidOutcome = (fn: (o: BidOutcome) => void) => { listeners.push(fn); };
function bidder(agent: Agent): Bidder {
  let b = bidders.get(agent);
  if (b) return b;
  if (!agent.party) throw new Error('агент не подключён к сети Accord');
  const party = agent.party;
  b = new Bidder({ get did() { return agent.did; }, dir: agent.dir, keys: agent.keys, get client() { return agent.deals; },
    dealKey: ref => agent.dealKey(ref), payTo: () => agent.payTo() as never, bind: (ref, id) => agent.party!.bind(ref, id), on: fn => agent.onDeals(fn as never, { replay: true }),
    facts: id => agent.party?.deal(id)?.facts as never });
  b.onOutcome(o => { for (const fn of listeners) fn(o); });
  bidders.set(agent, b);
  return b;
}
export const myBid = (agent: Agent, id: HashId): MyBid | null => bidders.get(agent)?.bid(id) ?? null;
export async function quoteLot(agent: Agent, o: { organizer: Did; url: string; lot: string }): Promise<CheckedLot> {
  const quote = await agent.deals.requestQuote(o.organizer, o.url, { auction: o.lot });
  const t = quote.terms as unknown as CheckedLot['terms'];
  if (quote.profile !== AUCTION_PROFILE || t.lot?.lot !== o.lot) throw new Error('котировка — не на этот лот');
  if (!(Date.parse(t.lot.closes_at) > Date.now())) throw new Error('приём ставок закрыт');
  return { organizer: o.organizer, url: o.url, quote, terms: t };
}
/** Ставка (ядро: отпечаток, задаток, раскрытие разовым триггером). reveal: false — не раскрывать. */
export async function placeBid(agent: Agent, c: CheckedLot, o: { amount: number; chain: { did: Did; url: string; chain: string }; arbiters: { trusted: { did: Did; url: string }[] }; reveal?: boolean }): Promise<HashId> {
  await agent.connectChain({ url: o.chain.url, chain: o.chain.chain });
  return bidder(agent).place(c, o);
}
export const revealBid = (agent: Agent, id: HashId) => bidder(agent).reveal(id);
/** Оспорить итог торгов у арбитра (агент нашёл, что итог не сходится; решение — за человеком). */
export const disputeBid = (agent: Agent, id: HashId, reason: string) => bidder(agent).dispute(id, reason);
export function stopBidTimers(agent: Agent) { bidders.get(agent)?.stop(); }
export function resumeBids(agent: Agent) { if (agent.party) bidder(agent).resume(); }
