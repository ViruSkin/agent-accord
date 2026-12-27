// Торги на узле организации (ADR 0084): организатор — общий, из ядра; узел — его хозяин (ключи, папка, сделки, факты).
import { Auctioneer, Bidder, type AuctionOptions, type AuctionHost } from 'accord-core';
import type { Node } from './node.ts';

export function nodeAuctionHost(node: Node): AuctionHost {
  return {
    get did() { return node.did; }, keys: node.keys, dir: node.dir,
    dealKey: ref => node.dealKey(ref), payTo: () => node.payTo() as never,
    deal: id => node.deals().deal(id as never), fundedAt: id => node.party?.deal(id)?.funded_at,
    fact: (id, event, data, role) => node.fact(id as never, event, data, role),
    deposit: (id, role, currency, lines) => node.deposit(id as never, role, currency, lines as never),
    deals: () => node.deals().deals(), view: id => node.party?.deal(id) as never,
  };
}
export const nodeAuctioneer = (node: Node, opts: AuctionOptions) => new Auctioneer(nodeAuctionHost(node), opts);
/** Участник торгов на узле (обратные торги: исполнитель ставит цену своей работы). Узел подключён к сети. */
export function nodeBidder(node: Node): Bidder {
  const party = node.party;
  if (!party) throw new Error('узел не подключён к сети Accord');
  return new Bidder({ get did() { return node.did; }, dir: node.dir, keys: node.keys, get client() { return node.client(); },
    dealKey: ref => node.dealKey(ref), payTo: () => node.payTo() as never, bind: (ref, id) => party.bind(ref, id), on: fn => party.on(fn as never),
    facts: id => party.deal(id)?.facts as never });
}
