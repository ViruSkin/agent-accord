// Auction on an organization's node (ADR 0084): the organizer is the shared one from the core; the node is its host (keys, folder, deals, facts).
import { Auctioneer, Bidder, type AuctionOptions, type AuctionHost } from 'accord-core';
import { addressOf } from '../../accord-chain/src/index.ts';
import type { Node } from './node.ts';

export function nodeAuctionHost(node: Node): AuctionHost {
  return {
    get did() { return node.did; }, keys: node.keys, dir: node.dir,
    dealKey: ref => node.dealKey(ref), payTo: () => node.payTo() as never, seatAddress: k => addressOf(k) as never,
    deal: id => node.deals().deal(id as never), fundedAt: id => node.party?.deal(id)?.funded_at,
    fact: (id, event, data, role) => node.fact(id as never, event, data, role),
    deposit: (id, role, currency, lines) => node.deposit(id as never, role, currency, lines as never),
    deals: () => node.deals().deals(), view: id => node.party?.deal(id) as never,
  };
}
export const nodeAuctioneer = (node: Node, opts: AuctionOptions) => new Auctioneer(nodeAuctionHost(node), opts);
/** An auction participant on a node (tender: the contractor bids the price of its work). The node is connected to the network. */
export function nodeBidder(node: Node): Bidder {
  const party = node.party;
  if (!party) throw new Error('the node is not connected to the Accord network');
  return new Bidder({ get did() { return node.did; }, dir: node.dir, keys: node.keys, get client() { return node.client(); },
    dealKey: ref => node.dealKey(ref), payTo: () => node.payTo() as never, seatAddress: k => addressOf(k) as never, dispute: (id, reason) => node.openDispute(id, reason), bind: (ref, id) => party.bind(ref, id), on: fn => party.on(fn as never),
    facts: id => party.deal(id)?.facts as never });
}
