// Example: taxi for AI agents through the gateway (profile taxi/v0, ADR 0012). The AI orders and chooses a car,
// but only the person pays, confirms the ride and confirms meeting the driver: the phones do it over the near channel
// (ADR 0026), the AI has nothing it could forward to the driver without a meeting.
import { z } from 'zod';
import { distanceM, type Json, type Did, type HashId } from 'accord-core';
import { orderRide, quoteRide, bookRide, carReputation, driverReputation, disputeRide, trackCar, type RideBid, type ChainRef, type ArbiterChoice } from '../../../accord-agent/examples/taxi/ride.ts';
import { fareCap, type TaxiPolicy, type Geo } from '../../../accord-agent/examples/taxi/profile.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

export interface TaxiOptions { chain: ChainRef; indexer: { did: Did; url: string }; policy?: TaxiPolicy; /** The person's arbiters — the "court" for disputes; the network draws one of those shared with the car if there is a dispute. */ arbiters?: ArbiterChoice }

const geo = z.object({ lat_e6: z.number().int(), lon_e6: z.number().int() }).describe('point: degrees × 10⁶, integers');

export function taxiTools(o: TaxiOptions) {
  // state is kept for the whole gateway service: tools are created anew for each MCP request
  const bids = new Map<string, { bid: RideBid; pickup: Geo; dropoff: Geo; route: { distance_m: number; duration_s: number } }>();
  let n = 0;
  let open: { close(): void } | null = null;
  return (gw: Gateway, _book: HitBook): Tool[] => {
    return [{
      name: 'taxi_order', title: 'Order a taxi',
      description: 'Order a taxi: from where and to where. The taxi indexer sends the request to free cars nearby (it receives only coarse points). The cars\' answers arrive as taxi.bid events (number b1, b2…, price, pickup ETA). mode: tariff — each car names a price by its tariff; bid — the person names their own price (offer), and cars agree or name theirs.',
      input: z.object({ pickup: geo, dropoff: geo, mode: z.enum(['tariff', 'bid', 'meter']).default('tariff'), at: z.string().datetime().optional().describe('pre-order: pick up at this time (ISO)'), offer: z.number().int().positive().optional().describe('when haggling: the person\'s price in minor units'), class: z.string().optional(), seats: z.number().int().positive().optional() }),
      async run(x) {
        const pickup = x.pickup as Geo, dropoff = x.dropoff as Geo;
        // in v0 the route is an estimate along a straight line with a correction for roads; the cars see the same one
        const distance_m = Math.round(distanceM(pickup, dropoff) * 1.3), route = { distance_m, duration_s: Math.round(distance_m / 8) };
        open?.close();
        const ord = orderRide(gw.agent, { indexer: o.indexer, pickup, dropoff, route, mode: x.mode as 'tariff' | 'bid' | 'meter', ...(x.at ? { at: new Date(String(x.at)) } : {}), ...(x.offer ? { offer: { amount: Number(x.offer), currency: 'RUB' } } : {}), ...(x.class ? { class: String(x.class) } : {}), ...(x.seats ? { seats: Number(x.seats) } : {}) },
          b => { const id = `b${++n}`; bids.set(id, { bid: b, pickup, dropoff, route }); gw.push('taxi.bid', { order: b.request, bid: id, price: b.price as unknown as Json, eta_min: Math.ceil(b.eta_s / 60), car: b.car }); });
        open = ord;
        const r = await ord.ready;
        return { order: r.id, cars_nearby: r.cars, route_m: distance_m, next: 'The cars\' answers will arrive as taxi.bid events. Show the person the prices and pickup ETAs; book the chosen answer with taxi_book.' } as unknown as Json;
      },
    }, {
      name: 'taxi_book', title: 'Ride in the chosen car',
      description: 'For a car\'s answer (b1…): the gateway takes the quote, checks the car\'s passport and the driver\'s shift (permit, medical check) and computes the car\'s reputation by its anchor (a new account does not reset the history). After the person confirms — the agreement, the payment and the no-show deposit.',
      input: z.object({ bid: z.string() }),
      async run(x) {
        const b = bids.get(String(x.bid));
        if (!b) throw new Error(`no answer ${String(x.bid)} — call taxi_order first`);
        const checked = await quoteRide(gw.agent, b.bid, o.arbiters ?? { trusted: [] });
        const rep = await carReputation(gw.agent, checked, gw.trustedChains).catch(() => null);
        const drv = await driverReputation(gw.agent, checked, gw.trustedChains).catch(() => null);
        const details = { price: b.bid.price, eta_min: Math.ceil(b.bid.eta_s / 60), plate: checked.vehicle.plate!, model: checked.vehicle.model ?? null, color: checked.vehicle.color ?? null,
          autonomous: checked.vehicle.autonomous === true, car_reviews: rep ? { deals: rep.reviewed_deals, rating: rep.rating } : null,
          driver_reviews: drv ? { deals: drv.reviewed_deals, rating: drv.rating } : null,
          arbiters: checked.arbiter?.candidates.map(c => c.did) ?? null, arbiter_fee_if_dispute: checked.arbiter?.fee.amount ?? null,
          // with a meter and with paid waiting the cap is locked, the remainder returns (ADR 0044)
          locked: fareCap(checked.fare), meter: checked.terms.meter === true, paid_wait: checked.fare.wait ?? null, preorder_at: checked.terms.at ?? null } as unknown as Json;
        return askHuman(gw, `Ride: ${String(checked.vehicle.plate)} for ${b.bid.price.amount / 100} ${b.bid.price.currency}, pickup in ~${Math.ceil(b.bid.eta_s / 60)} min`, details, async () => {
          open?.close(); open = null;
          const id = await bookRide(gw.agent, checked, { chain: o.chain, pickup: b.pickup, dropoff: b.dropoff, route: b.route, ...(o.policy ? { policy: o.policy } : {}) });
          // where the car is — as events at the moment it moves, until the ride is closed
          const t = trackCar(gw.agent, id, g => gw.push('taxi.car_position', { agreement: id, to_pickup_m: Math.round(distanceM(g, b.pickup)) }));
          const off = gw.agent.party!.on(e => { if (e.escrow === id && e.kind === 'closed') { t.close(); off(); } });
          return { agreement: id, next: 'The car is on its way. The "arrived" fact will come as an escrow.fact event — tell the person to go out; next to the car the driver calls their phone over the near channel, and the person confirms the meeting on their own page.' } as unknown as Json;
        }, { payee: { id: b.bid.car, name: String(checked.vehicle.plate) }, amount: { amount: fareCap(checked.fare), currency: b.bid.price.currency }, items: [{ id: b.bid.request, title: 'ride', quantity: 1 }] });
      },
    }, {
      name: 'taxi_report', title: 'Report on a ride',
      description: 'ok — arrived, all is well (the driver is paid out immediately); not_here — the car reported "arrived" but it is not there (everyone gets everything back); cancel — cancel before the pickup (free); disputed — a dispute after the ride.',
      input: z.object({ agreement: z.string(), event: z.enum(['ok', 'not_here', 'cancel', 'disputed']), reason: z.string().optional() }),
      async run(x) {
        const id = String(x.agreement) as HashId, ev = String(x.event);
        if (!gw.agent.deals.agreement(id)) throw new Error('no such ride');
        const titles: Record<string, string> = { ok: 'Arrived — pay the driver', not_here: 'The car is not there — return the money', cancel: 'Cancel the ride', disputed: 'Open a dispute about the ride' };
        return askHuman(gw, titles[ev]!, { agreement: id, event: ev }, async () => {
          if (ev === 'disputed' && gw.agent.arbiterSeat(id)) {
            const c = await disputeRide(gw.agent, id, String(x.reason ?? 'dispute about the ride'));
            return { case: c.status, next: 'The arbiter\'s ruling will arrive as an event (escrow.fact ruling, then payouts).' } as unknown as Json;
          }
          const r = await gw.agent.deals.fact(id, ev, x.reason ? { reason: String(x.reason) } : {});
          if (!r.ok) throw new Error(r.error ?? 'the network did not accept it');
          return { ok: true } as unknown as Json;
        });
      },
    }];
  };
}

export const taxiSphere = (o: TaxiOptions): Sphere => ({
  name: 'taxi', title: 'Taxi', tools: taxiTools(o),
  about: 'Ordering a taxi: answers from cars nearby (by tariff or at your own price), the ride, reporting on the ride and a dispute.',
});
