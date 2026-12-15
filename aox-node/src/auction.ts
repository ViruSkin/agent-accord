// Торги на узле организации (ADR 0084): организатор — общий, из ядра; узел — его хозяин (ключи, папка, сделки, факты).
import { Auctioneer, type AuctionOptions, type AuctionHost } from 'aox-core';
import type { Node } from './node.ts';

export function nodeAuctionHost(node: Node): AuctionHost {
  return {
    get did() { return node.did; }, keys: node.keys, dir: node.dir,
    dealKey: ref => node.dealKey(ref), payTo: () => node.payTo() as never,
    deal: id => node.deals().deal(id as never), fundedAt: id => node.party?.deal(id)?.funded_at,
    fact: (id, event, data, role) => node.fact(id as never, event, data, role),
  };
}
export const nodeAuctioneer = (node: Node, opts: AuctionOptions) => new Auctioneer(nodeAuctionHost(node), opts);
