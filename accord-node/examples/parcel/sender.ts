// An organization sends a parcel itself: its node in the place of a person's agent for the sender's side of profile parcel/v0
// (accord-agent/examples/parcel/parcel.ts: quoteWay, sendParcel, handParcel, disputeParcel…). The delivery is the same for everybody.
import type { Node } from '../../src/node.ts';

export function nodeSender(node: Node) {
  return {
    get did() { return node.did; }, get keys() { return node.keys; }, get party() { return node.party; }, get deals() { return node.client(); },
    provided: () => node.deals(),
    connectChain: async (o: { url: string; chain: string }) => { if (!node.party) await node.connectChain(o); },
    payer: () => ({ pay_to: node.payTo(), fund: (id: Parameters<ReturnType<Node['client']>['fund']>[0], lines: Parameters<ReturnType<Node['client']>['fund']>[1]) => node.client().fund(id, lines) }),
    dealKey: node.dealKey.bind(node), paysUs: node.paysUs.bind(node), reach: node.reach.bind(node), arbiterSeat: node.arbiterSeat.bind(node), openDispute: node.openDispute.bind(node),
    meet: node.meet.bind(node), answerMeeting: node.answerMeeting.bind(node),
  };
}
