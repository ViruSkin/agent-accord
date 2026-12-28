// Example: motorbike and car rental for AI agents through the gateway (profile rental/v0, ADR 0013). The AI searches (accord_search with the
// rental schema), books, shows the person the handover and return acts and checks the amounts. Only the person pays and signs acts:
// the gateway confirms a signed act at a meeting over the near channel (ADR 0026), with the person's consent on the spot.
import { z } from 'zod';
import { request, createEnvelope, HttpChannel, unseal, type Json, type HashId, type Quote, recordId } from 'accord-core';
import { quoteRental, bookRental, checkHandover, checkReturn, disputeRental, type CheckedRental, type ChainRef, type ArbiterChoice } from '../../../accord-agent/examples/rental/rent.ts';
import { actHash, type Act, type OwnerQuoteTerms, type PricePart } from '../../../accord-agent/examples/rental/profile.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, payeeOf, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export interface RentalOptions { chain: ChainRef; arbiters: ArbiterChoice }
export const RENTAL_PROFILES = ['rental/v0'];

export function rentalTools(o: RentalOptions) {
  // state is kept for the whole gateway service (tools are created anew for each MCP request)
  const rentals = new Map<string, CheckedRental>();
  return (gw: Gateway, book: HitBook): Tool[] => [{
    name: 'rental_prepare', title: 'Prepare a rental',
    description: 'For a find from accord_search (schema rental, type rental.vehicle): the owner\'s quote for the dates — price per day, total, deposit; the gateway checks the vehicle\'s passport (plate, category, owner) and puts together the arbiters\' lot. The person confirms the payment and the deposit; the deposit returns by itself after the return. A licence of the right category is required (A — scooters and motorcycles, B — cars).',
    input: z.object({ hit: z.string().describe('number of the find, for example h2'), days: z.number().int().min(1).max(60), from: z.string().optional().describe('start of the rental, ISO time; now by default') }),
    async run(x) {
      const hit = book.get(String(x.hit));
      const r = await quoteRental(gw.agent, hit, { from: x.from ? new Date(String(x.from)) : new Date(), days: Number(x.days), arbiters: o.arbiters });
      const details = { plate: r.terms.plate, model: r.unit.model ?? null, category: r.unit.category ?? null, days: r.terms.days, per_day: r.price.per_day, total: r.price.total, deposit: r.price.deposit,
        arbiter_fee_if_dispute: r.arbiter.fee, return_by_ms_after_payment: r.terms.plan.return_ms } as unknown as Json;
      return askHuman(gw, `Rent ${r.terms.plate} (${String(r.unit.model)}) for ${r.terms.days} days: ${r.price.total.amount / 100} ${r.price.total.currency} + deposit ${r.price.deposit.amount / 100}`, details, async () => {
        const id = await bookRental(gw.agent, r, { chain: o.chain });
        rentals.set(id, r);
        return { agreement: id, next: 'The payment and the deposit are locked. At the handover the owner will draw up an act — call rental_act and show the person the photos, mileage and fuel.' } as unknown as Json;
      }, { payee: payeeOf(hit), amount: { amount: r.price.total.amount + r.price.deposit.amount, currency: r.price.total.currency }, items: [{ id: recordId(hit.record), title: `${String(r.unit.model)} ${r.terms.plate}, day`, quantity: r.terms.days }] });
    },
  }, {
    name: 'rental_act', title: 'Handover or return act',
    description: 'Get from the owner the act that is waiting to be signed (handover or return): photos (their hashes), mileage, fuel; in a return act — days, charge and surcharge. The gateway recalculates the amounts itself: an incorrect act is not signed. The person signs in their gateway.',
    input: z.object({ agreement: z.string() }),
    async run(x) {
      const id = String(x.agreement) as HashId;
      const a = gw.agent.deals.agreement(id);
      if (!a) throw new Error('no such rental');
      // after a gateway restart, restore from the agreement: the owner's quote and the price (sealed for us)
      let r = rentals.get(id);
      if (!r) {
        const t = a.offer.terms as Record<string, Json>, q = a.offer.quotes.find(x => x.issuer === a.offer.roles.owner) as Quote;
        const price = await unseal(t.price as never, gw.agent.keys) as unknown as PricePart;
        r = { owner: a.offer.roles.owner!, url: String(t.owner_url), quote: q, terms: q.terms as unknown as OwnerQuoteTerms, price, unit: {}, unit_anchor: '' } as unknown as CheckedRental;
        rentals.set(id, r);
      }
      const res = await request(new HttpChannel(r.url), gw.agent.keys, createEnvelope(gw.agent.keys, { to: r.owner, type: 'rental.act', body: { agreement: id } }), 'rental.act');
      const b = res.body as { pending: Act | null; handover: Act | null };
      if (!b.pending) throw new Error('the owner has not drawn up an act yet');
      const act = b.pending;
      // check before asking the person: the act is for this vehicle, the return amounts are correct
      if (act.kind === 'handover') checkHandover(act, r);
      else { if (!b.handover) throw new Error('there is no handover act'); checkReturn(act, b.handover, r); }
      const title = act.kind === 'handover' ? `Sign the handover act ${act.plate}: mileage ${act.odometer_km} km, fuel ${act.fuel_pct}%, photos ${act.photos.length}`
        : `Sign the return act ${act.plate}: ${act.days_used} days, charge ${act.rent! / 100}, surcharge ${act.overtime! / 100}`;
      return askHuman(gw, title, act as unknown as Json, async () => {
        gw.approveAct(id, actHash(act), title);
        return { signed: act.kind, next: 'At the meeting the owner\'s device will request confirmation over the near channel — the person consents on their side; an escrow.fact event will arrive (handed or returned).' } as unknown as Json;
      });
    },
  }, {
    name: 'rental_report', title: 'Cancel or dispute a rental',
    description: 'cancel — cancel before the handover (free); disputed — a dispute (refusal to hand over or take back, disagreement with a damage claim).',
    input: z.object({ agreement: z.string(), event: z.enum(['cancel', 'disputed']), reason: z.string().optional() }),
    async run(x) {
      const id = String(x.agreement) as HashId, ev = String(x.event);
      if (!gw.agent.deals.agreement(id)) throw new Error('no such rental');
      return askHuman(gw, ev === 'cancel' ? 'Cancel the rental' : 'Open a dispute about the rental', { agreement: id, event: ev, reason: x.reason ?? null } as unknown as Json, async () => {
        if (ev === 'disputed') { const c = await disputeRental(gw.agent, id, String(x.reason ?? 'dispute about the rental')); return { case: c.status } as unknown as Json; }
        const r = await gw.agent.deals.fact(id, 'cancel');
        if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
        return { ok: true } as unknown as Json;
      });
    },
  }];
}

export const rentalSphere = (o: RentalOptions): Sphere => ({
  name: 'rental', title: 'Vehicle rental', schemas: ['rental'], tools: rentalTools(o),
  about: 'Renting motorbikes and cars for dates: payment and deposit, handover and return acts, cancelling and disputes.',
});
