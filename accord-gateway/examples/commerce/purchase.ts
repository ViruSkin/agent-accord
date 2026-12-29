// Example: the "purchase with delivery or pickup" tool (profile commerce/v1) for AI agents through the gateway. Payment is a private escrow on the Accord network.
import { z } from 'zod';
import { canonicalString, unseal, type Json, type Did, type HashId, type DocumentPresentation, type ProximityLink } from 'accord-core';
import { PROFILE, quotePurchase, executePurchase, disputeDeposit, type ArbiterChoice, type ChainRef } from '../../../accord-agent/examples/commerce/buy.ts';
import { RETURN_PROFILE, RETURN_COURIER_PROFILE, EXCHANGE_PROFILE, type PlanPolicy, type ReturnPolicy } from '../../../accord-agent/examples/commerce/plan.ts';
import { askReturn, askCourierReturn, startReturn, handBack, takeExchange, type CourierReturn, type ExchangeItem, type Refund, type ReturnItem, type ReturnOffer } from '../../../accord-agent/examples/commerce/returns.ts';
import { paidTo } from '../../src/claims.ts';
import { esc } from '../../src/html.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export interface CommerceOptions {
  /** Accord network: the network's did, node, name. */
  chain: ChainRef;
  /** Arbiters the person trusts; after a dispute the network draws one from those shared with the other parties. */
  arbiters: ArbiterChoice;
  schema?: string;
  policy?: PlanPolicy;
}

/** Returns the shop has locked the money for: the goods are still to be brought. */
const openReturns = (gw: Gateway) => gw.agent.deals.agreements().filter(d => [RETURN_PROFILE, RETURN_COURIER_PROFILE, EXCHANGE_PROFILE].includes(d.agreement.offer.profile)).flatMap(d => {
  const s = gw.agent.party?.deal(d.id), sum = s && !s.closed ? gw.agent.party!.myLines(d.id).find(l => l.payout === 0 && l.state === 'locked')?.opening : null;
  const { roles, quotes, profile } = d.agreement.offer, t = quotes.find(q => q.issuer === roles.seller)!.terms as unknown as { at: { name?: string; address?: string }; refund: unknown };
  // the goods are given back already: with an exchange the other ones are still to come, but that is one visit
  if (s?.facts.some(f => f.event === 'handed_back')) return [];
  return sum ? [{ id: d.id, courier: profile === RETURN_COURIER_PROFILE, exchange: profile === EXCHANGE_PROFILE, at: t.at, refund: t.refund, sum: { amount: sum.cap, currency: sum.currency } }] : [];
});
const placeOf = (at: { name?: string; address?: string }) => [at.name, at.address].filter(x => typeof x === 'string').join(', ');

/** Section of the person's page: what to bring back and where. */
export function returnsSection(gw: Gateway): string {
  const list = openReturns(gw);
  return list.length ? `<h2>Returns</h2><p>The shop has locked the money. At the counter (or to the courier) hold your phone to the terminal and confirm here.</p><ul>${list.map(r => `<li>${r.sum.amount / 100} ${esc(r.sum.currency)} · ${r.courier ? 'a courier will come' : esc(placeOf(r.at))}${r.exchange ? ' · exchange' : ''}</li>`).join('')}</ul>` : '';
}

/**
 * At the counter: the person holds the phone to the shop's terminal (near channel, ADR 0026), sees what they give back and for how much, and confirms on
 * their page. The AI sees only that it was asked. Without id — the only open return with this link.
 */
export async function bringBack(gw: Gateway, link: ProximityLink, id?: string) {
  const all = openReturns(gw), list = id ? all.filter(r => r.id === id) : all, r = list[0];
  if (!r || list.length > 1) throw new Error(r ? 'there are several returns: choose one' : 'there is no return with the money locked');
  const { items, swap } = await unseal(r.refund as never, gw.agent.keys) as unknown as Refund;
  return new Promise<Awaited<ReturnType<typeof handBack>> | null>((resolve, reject) => {
    gw.requestConfirmation(swap ? `Exchange at "${placeOf(r.at)}" for ${swap.map(s => `${s.title} × ${s.quantity}`).join(', ')}` : `Give the goods back ${r.courier ? 'to the courier' : `at "${placeOf(r.at)}"`} for ${r.sum.amount / 100} ${r.sum.currency}`, { agreement: r.id, items, ...(swap ? { instead: swap, pledge: r.sum } : { refund: r.sum }) } as unknown as Json, async () => {
      try { const x = await handBack(gw.agent, r.id, link); resolve(x); return { accepted: x.ok } as Json; } catch (e) { reject(e as Error); throw e; }
    }, () => resolve(null));
  });
}

/** The second half of an exchange, on the same visit: the person has the other goods in their hands and confirms it. */
export function takeInstead(gw: Gateway, link: ProximityLink, id: string) {
  return takeExchange(gw.agent, id as HashId, link, () => new Promise<boolean>(resolve => {
    gw.requestConfirmation('You have looked at the other goods and take them', { agreement: id } as unknown as Json, async () => { resolve(true); return { taken: true } as Json; }, () => resolve(false));
  }));
}

export function commerceTools(o: CommerceOptions) {
  return (gw: Gateway, book: HitBook): Tool[] => [{
    name: 'commerce_prepare_purchase', title: 'Prepare a purchase with delivery or pickup',
    description: 'For a commerce.listing find: the shop\'s quote (price, availability, a 10-minute reservation) and the best delivery to the person\'s area — or, with fulfillment=pickup, the nearest pickup location. After the person confirms, the gateway concludes the agreement and locks the payment. For pickup the shop reports with a ready fact that the order is ready. Once received — accord_report received.',
    input: z.object({
      hit: z.string().describe('number of the find from accord_search, for example h3'),
      variant: z.number().int().min(0).optional().describe('index of the variant in the record; by default the first matching one from the find'),
      quantity: z.number().int().positive().describe('quantity; for goods sold by weight — in grams'),
      service: z.enum(['standard', 'express']).optional(),
      fulfillment: z.enum(['delivery', 'pickup']).optional().describe('delivery (default) or pickup — the person collects it themselves'),
      document: z.string().optional().describe('document number from docs_list (for example, a prescription), if the listing is sold on a document; the gateway shows the seller only the required fields'),
      purse: z.string().optional().describe('pay from this joint purse (accord_purses): by its rules, other members may have to agree'),
      for_principal: z.string().optional().describe('together with purse or from_allowance: buy in the name of this principal under the person\'s power of attorney from accord_powers'),
      from_allowance: z.string().optional().describe('pay from this allowance of the principal (accord_powers); refunds and returns go to the principal'),
    }),
    async run(x) {
      const owner = gw.owner();
      const pickup = x.fulfillment === 'pickup';
      if (!owner.zone || (!pickup && !owner.address)) throw new Error(pickup ? 'the person\'s area is not set — ask them to set up the gateway' : 'the person\'s area and delivery address are not set — ask them to set up the gateway');
      if (x.for_principal && !x.purse === !x.from_allowance) throw new Error('for_principal goes together with either purse or from_allowance');
      if (x.from_allowance && !x.for_principal) throw new Error('an allowance can only pay for a purchase for its principal (for_principal)');
      const principal = x.for_principal ? String(x.for_principal) as Did : null;
      if (principal && !gw.agent.powerFor(principal, 'commerce', 'buyer')) throw new Error('there is no valid power of attorney from this principal for purchases');
      const hit = book.get(String(x.hit));
      const variant = x.variant !== undefined ? Number(x.variant) : hit.variants[0] ?? 0;
      // a listing sold "on a document": the seller gets only the fields it requires (type, matching fields, quantity), not the diagnosis
      const need = (hit.record.body as { requires_document?: { type: string; fields?: Record<string, Json>; quantity_field?: string } }).requires_document;
      let documents: DocumentPresentation[] | undefined;
      if (need) {
        if (!x.document) throw new Error(`this listing is sold on a document of type ${need.type} — find it in docs_list and pass document`);
        const h = gw.agent.documents.get(String(x.document));
        if (!h || h.document.type !== need.type) throw new Error(`wrong type of document, expected ${need.type}`);
        documents = [gw.agent.documents.present(h.document.id, [...Object.keys(need.fields ?? {}), ...(need.quantity_field ? [need.quantity_field] : [])])];
      }
      const pq = await quotePurchase(gw.agent, { hit, variant, ...(documents ? { documents } : {}), quantity: Number(x.quantity), zone: owner.zone, schema: o.schema ?? 'goods', arbiters: o.arbiters, ...(x.service ? { service: x.service as 'standard' } : {}), ...(pickup ? { fulfillment: 'pickup' as const } : {}) });
      const s = pq.summary;
      const details = { seller: gw.who(hit.author), item: s.title, sku: s.sku, quantity: s.quantity, fulfillment: s.fulfillment, ship_from: s.ship_from, ...(s.pickup_at ? { pickup_at: s.pickup_at, pickup_distance_m: s.pickup_distance_m } : {}), goods_max: s.goods_max, delivery: s.delivery, total_max: s.total_max, eta_hours: s.eta_hours, reserved_until: s.reserved_until,
        returns: ((pq.seller.quote.terms as { returns?: ReturnPolicy }).returns ?? 'not accepted') as Json,
        ...(s.arbiters.length ? {} : { no_arbiter: 'if the seller breaks its promises (a return, a warranty), there will be nobody to complain to' }),
        arbiters: s.arbiters, arbiter_fee_if_dispute: s.arbiter_fee,
        // the shop insured the cargo: the buyer does not pay for that; if the cargo is lost, the insurer pays the shop
        cargo_insured_by_seller: s.insured, ...(x.purse ? { from_purse: String(x.purse) } : {}), ...(x.from_allowance ? { from_allowance: String(x.from_allowance) } : {}), ...(principal ? { in_the_name_of: gw.who(principal) } : {}) } as unknown as Json;
      const c = gw.requestConfirmation(`Pay: ${s.title} × ${s.quantity}, up to ${s.total_max.amount / 100} ${s.total_max.currency}`, details, async () => {
        const r = await executePurchase(gw.agent, pq, { address: gw.owner().address ?? {}, zone: owner.zone!, chain: o.chain, ...(o.policy ? { policy: o.policy } : {}), ...(x.purse ? { onBehalf: { purse: String(x.purse), title: s.title, ...(principal ? { principal } : {}) } } : x.from_allowance ? { onBehalf: { principal: principal!, allowance: String(x.from_allowance) } } : {}) });
        return r as unknown as Json;
      // AP2: the payee is the seller (the escrow itself splits the amount between the shop and the carrier)
      // (mandates are for the person's own money, a joint purse and an allowance have their own rules)
      }, undefined, x.purse || x.from_allowance ? undefined : { payee: payeeOf(hit), amount: s.total_max, items: [{ id: s.sku, title: s.title, quantity: s.quantity }] });
      return { confirmation: c.id, status: 'waiting for the person\'s confirmation', summary: details,
        next: 'Tell the person the amount and ask them to confirm in the gateway. Then call accord_next_event: confirmation.confirmed/declined will arrive, then action.done with the agreement id, then payment and delivery events. If the person has granted open AP2 mandates, it can be paid without them: ap2_checkout, then ap2_pay.' } as unknown as Json;
    },
  }, {
    name: 'commerce_return', title: 'Return a purchase or a part of it',
    description: 'A purchase of the person, or one made for them by a representative (accord_purchases_for_me). After the deal is closed, by the shop\'s rules of return: asks the shop how much comes back, where to bring the goods and by when; after the person confirms, the shop locks the money. by_courier — a courier comes for the goods to the person\'s address, the shop pays for it if its rules say so. items[].for — exchange for another variant (sku) of the same product at the same price. Before the order is handed over there is nothing to return — report "cancel" with accord_report. If the shop refuses against its own rules or does not answer — accord_claim.',
    input: z.object({ agreement: z.string(), items: z.array(z.object({ sku: z.string(), quantity: z.number().int().positive(), for: z.string().optional().describe('sku to get instead; then for all items') })).min(1).optional().describe('what to return; without it — everything that is left of the purchase'), by_courier: z.boolean().optional() }),
    async run(x) {
      const id = String(x.agreement) as HashId, items = x.items as ReturnItem[] | ExchangeItem[] | undefined, exchange = !!items?.some(i => 'for' in i), a = gw.agent.agreementOf(id), did = a.offer.roles.seller;
      if (!did || a.offer.profile !== PROFILE) throw new Error('no such purchase');
      const at = async () => { const url = await gw.agent.locate(id, did); if (!url) throw new Error('the shop\'s address is unknown'); return { did, url }; };
      let shop = await at();
      const from = gw.owner().zone;
      if (x.by_courier && exchange) throw new Error('an exchange is only at the counter');
      if (x.by_courier && !from) throw new Error('the person has not set where they live: the courier has nowhere to come');
      const goods = ((gw.agent.onBehalf.get(id) ? (await gw.agent.onBehalf.terms(id) as { goods: unknown }).goods : await unseal((a.offer.terms as { goods: unknown }).goods as never, gw.agent.keys)) as unknown as { items: { sku: string; title: string; quantity: number }[] }).items;
      const bought = goods.map(g => ({ sku: g.sku, title: g.title, quantity: g.quantity }));
      const ask = (): Promise<ReturnOffer | CourierReturn> => (x.by_courier ? askCourierReturn(gw.agent, shop, id, { from: from!, arbiters: o.arbiters, ...(items ? { items } : {}), ...(o.schema ? { schema: o.schema } : {}) }) : askReturn(gw.agent, shop, id, items)).catch(e => { throw new Error(`the shop did not arrange the return: ${(e as Error).message}. Bought: ${JSON.stringify(bought)}. If this is against its own rules, the person can make a claim: accord_claim`); });
      const terms = (r: ReturnOffer | CourierReturn) => ({ items: r.refund.items, ...(r.refund.swap ? { instead: r.refund.swap, pledge_until_you_get_it: { amount: r.refund.amount, currency: r.refund.currency } } : { refund: { amount: r.refund.amount, currency: r.refund.currency } }),
        ...('carrier' in r ? { courier: gw.who(r.carrier.did), courier_within_hours: Math.floor(r.rules.pickup_ms / 3_600_000), carriage: 'paid by the shop' } : { bring_to: r.at, bring_within_hours: Math.floor(r.bring_ms / 3_600_000) }) }) as unknown as Json;
      const o1 = await ask(), names = o1.refund.items.map(i => `${bought.find(b => b.sku === i.sku)?.title ?? i.sku} × ${i.quantity}`).join(', ');
      return askHuman(gw, o1.refund.swap ? `Exchange ${names} for ${o1.refund.swap.map(s => s.title).join(', ')}` : `Return ${names}${x.by_courier ? ' by courier' : ''}: ${o1.refund.amount / 100} ${o1.refund.currency} back`, { agreement: id, shop: gw.who(did), ...terms(o1) as object, ...paidTo(gw, id), bought } as unknown as Json, async () => {
        shop = await at();
        const now = await ask();                                    // the person may think longer than a quote lives
        if (canonicalString(terms(now)) !== canonicalString(terms(o1))) throw new Error('the shop\'s terms of the return have changed: ask again');
        const rid = await startReturn(gw.agent, shop, id, 'carrier' in now ? { ...now, address: (gw.owner().address ?? {}) as Json } : now, o.chain);
        return { return: rid, ...terms(now) as object, next: 'An escrow.opened event for this return means that the shop has locked the money; only then bring the goods or give them to the courier. At the counter (or to the courier) the person holds their phone to the terminal and confirms on their page; escrow.closed — the money is back with whoever paid for the purchase.' } as unknown as Json;
      });
    },
  }, {
    name: 'commerce_dispute', title: 'Open a dispute about a deal',
    description: 'Something is wrong with the order (wrong item, defect, not delivered), the person\'s own or one made for them (accord_purchases_for_me) — a dispute: payouts to the shop and the carrier are stopped and a statement goes to the arbiter; the ruling arrives as an escrow.fact ruling event. Without an arbiter only a settlement is possible (commerce_settle).',
    input: z.object({ agreement: z.string(), reason: z.string().describe('what is wrong, in the person\'s words') }),
    async run(x) {
      const id = String(x.agreement) as HashId;
      const a = gw.agent.agreementOf(id);
      const fee = gw.agent.arbiterSeat(id)?.fee, fee0 = fee?.amount ?? 0;
      // a dispute stops the payout and places a deposit from the person's money — only with their confirmation
      return askHuman(gw, `Open a dispute about deal ${id.slice(0, 18)}…${fee0 ? ` (deposit ${fee0 / 100} ${fee!.currency} — it returns if you are right)` : ''}`, { agreement: id, reason: String(x.reason), deposit: fee0 }, async () => {
      const e = await gw.agent.deals.fact(id, 'disputed', { reason: String(x.reason) });
      if (!e.ok) throw new Error(e.error ?? 'the network did not accept the dispute');
      if (!fee) return { payment: 'locked', arbiter: null, next: 'The deal has no arbiter: the automatic payout is stopped, agree with the shop and the carrier — commerce_settle.' } as unknown as Json;
      if (fee0 > 0) { const d = await disputeDeposit(gw.agent, id); if (!d.ok) throw new Error(`the deposit was not placed: ${d.error}`); }   // deposit: the arbiter's fee, the losing party pays
      const c = await gw.agent.openDispute(id, String(x.reason));   // the network has drawn the arbiter
      return { payment: 'locked', case: c.status, arbiter: (await gw.agent.drawnArbiter(id)).did, deposit: fee0, next: 'The arbiter\'s ruling will arrive as an event. If the person is right, the deposit returns.' } as unknown as Json;
      });
    },
  }, {
    name: 'commerce_settle', title: 'Settlement',
    description: 'Settlement: how much the shop and the carrier get, the rest returns to the person (for pickup, do not give carrier). It takes effect when the other parties sign the same; then the payout is immediate and the arbiter\'s fee is cancelled.',
    input: z.object({ agreement: z.string(), seller: z.number().int().min(0), carrier: z.number().int().min(0).optional() }),
    async run(x) {
      const id = String(x.agreement) as HashId, seller = Number(x.seller), carrier = Number(x.carrier ?? 0);
      const a = gw.agent.agreementOf(id);
      // the amounts are hidden: the three parties to the settlement receive their openings
      const withCarrier = !!a.offer.roles.carrier;
      const all = [...new Set([a.offer.roles.buyer!, gw.agent.did]), a.offer.roles.seller!, ...(withCarrier ? [a.offer.roles.carrier!] : [])];
      return askHuman(gw, `Settlement: to the shop ${seller / 100}${withCarrier ? `, to the carrier ${carrier / 100}` : ''}, the rest to you`, { agreement: id, seller, ...(withCarrier ? { carrier } : {}) }, async () => {
        const e = await gw.agent.deals.fact(id, 'settlement', {}, undefined, { seller: { value: seller, to: all }, ...(withCarrier ? { carrier: { value: carrier, to: all } } : {}) });
        if (!e.ok) throw new Error(e.error ?? 'the network did not accept the proposal');
        return { payment: 'locked', next: withCarrier ? 'Waiting for the shop and the carrier to sign the same — an escrow.closed event will arrive.' : 'Waiting for the shop to sign the same — an escrow.closed event will arrive.' } as unknown as Json;
      });
    },
  }];
}

export const commerceSphere = (o: CommerceOptions): Sphere => ({
  name: 'commerce', title: 'Purchases', schemas: ['goods', 'food'], tools: commerceTools(o),
  about: 'Goods and food: a purchase with delivery or pickup (including listings sold on a document, for example a prescription), a return, a dispute, a settlement.',
});
