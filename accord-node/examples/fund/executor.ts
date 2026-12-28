// Executor of a post-campaign award (profile fund/v0, ADR 0089, move — ADR 0094): an organization with a passport. Gives
// the organizer the deal key, address and passport; watches the pooled deal named by the organizer — the money
// comes on the fact "work accepted".
import { selectDisclosures, type Json } from 'accord-core';
import type { Node } from '../../src/node.ts';
import type { Executor } from './profile.ts';

/** What the executor tells the organizer for award. */
export function executorOffer(node: Node, code: string): Executor {
  const c = node.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('the executor has no passport');
  return { did: node.did, key: node.dealKey(`award:${code}`), pay_to: node.payTo(), credential: { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization']) } as unknown as Json };
}
/** The campaign's pooled deal is watched with the deal key: lines and payout come as events. */
export function watchContract(node: Node, code: string, contract: string) { node.party!.bind(`award:${code}`, contract); }
