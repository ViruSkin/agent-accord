// Обратные торги заказчика работ (ADR 0084, работы — ADR 0036): человек объявляет, что нужно сделать, с потолком цены;
// исполнители делают закрытые ставки — цену всей работы — с задатком участия; выигрывает наименьшая раскрытая ставка.
// Смету по итогу даёт только победитель и только на свою ставку; заказ — обычный договор этапами. Победитель не взял
// работу к сроку — его задаток заказчику; взял — задаток назад.
import { hashId, AUCTION_PROFILE, AccordError, type Auctioneer, type Did, type Json, type DealBehavior } from 'accord-core';
import type { Agent } from '../../src/index.ts';
import { agentAuctioneer } from '../../src/auction.ts';
import type { Trade, TenderAbout } from './profile.ts';

const organizers = new WeakMap<Agent, Auctioneer>();
/** Организатор тендеров человека: общий из ядра; арбитры — свои доверенные. */
export function tenderOrganizer(agent: Agent, o: { chains: Did[]; arbiters: Did[] }): Auctioneer {
  let a = organizers.get(agent);
  if (!a) { a = agentAuctioneer(agent, { chains: o.chains, arbiters: o.arbiters }); organizers.set(agent, a); }
  return a;
}
/** Поведение агента для ставок: котировка лота и согласие на сделку участника (подключается к серверу агента). */
export function tenderBehavior(agent: Agent, o: { chains: Did[]; arbiters: Did[] }): DealBehavior<unknown> {
  const a = tenderOrganizer(agent, o);
  return {
    quote: async req => { if (!a.isQuote(req)) throw new AccordError('not_found', 'у человека — только тендеры'); return a.quote(req); },
    accept: async (offer, ctx) => { if (offer.profile !== AUCTION_PROFILE) throw new AccordError('forbidden', 'у человека — только ставки на тендер'); return a.accept(offer, ctx); },
  };
}
/** Объявить тендер: что сделать, потолок цены, задаток участия, сроки. Лот — отпечаток работы и времени. */
export function openTender(agent: Agent, o: { chains: Did[]; arbiters: Did[]; trade: Trade; job: string; currency: string; max_price: number; deposit: number; close_ms: number; reveal_ms: number; pay_ms: number }): string {
  const about: TenderAbout = { trade: o.trade, job: o.job };
  const lot = `works:${hashId({ ...about, at: Date.now() } as unknown as Json).slice(7, 23)}`;
  tenderOrganizer(agent, o).open({ lot, currency: o.currency, min_price: 1, max_price: o.max_price, reverse: true, deposit: o.deposit,
    closes_at: new Date(Date.now() + o.close_ms).toISOString(), reveal_ms: o.reveal_ms, pay_ms: o.pay_ms, about: about as unknown as Json });
  return lot;
}
/** Победитель тендера (после итога): исполнитель и его цена. */
export function tenderWinner(agent: Agent, lot: string): { contractor: Did; price: number } | null {
  const w = organizers.get(agent)?.winner(lot);
  return w ? { contractor: w.bidder, price: w.price } : null;
}
/** Работу взяли (договор заключён и оплачен) — задаток победителя ему назад. */
export async function settleTender(agent: Agent, lot: string) { await organizers.get(agent)?.settle(lot); }
