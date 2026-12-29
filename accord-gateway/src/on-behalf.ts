// Purchases a representative has made with the person's money (spec 04 §What the principal is told, ADR 0148).
import { z } from 'zod';
import type { Json } from 'accord-core';
import type { DealForUs } from '../../accord-agent/src/index.ts';
import type { Gateway } from './gateway.ts';
import { esc } from './html.ts';
import type { Tool } from './tools.ts';

/** What the person needs of the terms: without keys, plans and the arbiters' quotes. */
const HIDE = ['payment', 'arbiter_quotes', 'arbiter_urls', 'arbiter_pool', 'arbiter_fee_cap', 'deal'];
export async function told(gw: Gateway, d: DealForUs): Promise<Record<string, Json>> {
  const { offer } = d.agreement, a = gw.agent, terms = await a.onBehalf.terms(d.id) as Record<string, Json>, purse = a.purses.byOwner(a.backTo(d.id).owner);
  return { agreement: d.id, made_by: gw.who(d.purse && !d.claim ? offer.roles[d.role!]! : d.by), ...(d.claim ? { claim: true } : {}), ...(purse ? { joint_purse: purse } : {}), ...(d.purse ? { told_by: gw.who(d.by), can_act: !!d.key } : {}), at: d.at, profile: offer.profile, parties: Object.fromEntries(Object.entries(offer.roles).map(([r, x]) => [r, gw.who(x)])),
    paid: a.party?.putIn(d.id) as unknown as Json ?? null, over: a.isOver(d.id), terms: Object.fromEntries(Object.entries(terms).filter(([k]) => !HIDE.includes(k))) };
}
/** The person learns of a purchase as soon as their money is spent. */
export function watchPurchases(gw: Gateway): () => void {
  return gw.agent.onBehalf.on(d => { void told(gw, d).then(x => gw.push('purchase.for_you', x)); });
}
/** For the person's page: also what nobody has told about. */
export function purchasesSection(gw: Gateway): string {
  const list = gw.agent.onBehalf.list(), lost = gw.agent.onBehalf.unexplained(), sum = (m: { amount: number; currency: string } | null | undefined) => m ? `${m.amount / 100} ${esc(m.currency)}` : '';
  return list.length || lost.length ? `<h2>Bought with your money or from a joint purse</h2><ul>${list.slice(-20).reverse().map(d => `<li><b>${sum(gw.agent.party?.putIn(d.id))}</b> · ${esc(d.agreement.offer.profile)} · ${esc(gw.who(d.by))} · ${esc(d.at)}</li>`).join('')}${
    lost.map(m => `<li><b>${sum(m)}</b> · nobody has told what for</li>`).join('')}</ul>` : '';
}
export function onBehalfTools(gw: Gateway): Tool[] {
  return [{
    name: 'accord_purchases_for_me', title: 'Purchases made for the person with their money',
    description: 'What representatives and devices have bought with the person\'s money, and common devices from a joint purse (joint_purse): what, from whom, for how much. can_act: false — another member of the purse decides about it, or the person will be able to when the deal is over. The person can give it back (the sphere\'s return tool) or complain (accord_claim) by themselves, without the representative. While such an order is open, they can cancel it before it is sent, confirm that it has come (accord_report: cancel, received) or open a dispute (the sphere\'s tool). unexplained — money spent into deals nobody has told about: tell the person, they can ask the representative or close the allowance (accord_allowance_close). A new purchase comes as the event purchase.for_you.',
    input: z.object({}),
    async run() { return { purchases: await Promise.all(gw.agent.onBehalf.list().map(d => told(gw, d))), unexplained: gw.agent.onBehalf.unexplained() } as unknown as Json; },
  }];
}
