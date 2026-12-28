// Example: digital subscriptions and purchases (media/v0, ADR 0017) for AI agents through the gateway. The AI finds a service or an item
// (accord_search with the media schema), subscribes the person — with their consent "renew until cancelled, at no more than X" — buys
// or rents, plays a film or a track, reads a channel, cancels a subscription. The agent renews by itself at the end of a period;
// if the price has gone up, a media.renewal_problem event arrives: ask the person.
import { z } from 'zod';
import type { Json, Did } from 'accord-core';
import { subscribe, purchase, purchaseFor, cancelSubscription, play, readPosts, resumeSubscriptions, onRenewalProblem, fieldsOf, type ChainRef, type Service } from '../../../accord-agent/examples/media/media.ts';
import { ACCESS_TYPE } from '../../../accord-agent/examples/media/profile.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

const started = new WeakSet<Gateway>();
/** Together with the gateway: one-shot triggers for renewing subscriptions, and questions to the person about renewal. */
export function startMedia(gw: Gateway) {
  if (started.has(gw)) return;
  started.add(gw);
  resumeSubscriptions(gw.agent);
  onRenewalProblem(e => gw.push('media.renewal_problem', e as unknown as Json));
}

export const mediaSphere = (o: { chain: ChainRef }): Sphere => ({
  name: 'media', title: 'Digital subscriptions and purchases', schemas: ['media'], start: startMedia, tools: mediaTools(o),
  about: 'Online cinema, music, channels: a subscription renewed by consent, buying permanently and renting, watching, posts, cancelling.',
});

export function mediaTools(o: { chain: ChainRef }) {
  return (gw: Gateway, book: HitBook): Tool[] => {
    startMedia(gw);
    const svcOf = (hit: string): Service => { const h = book.get(hit); if (!h.url) throw new Error('the service\'s address is unknown'); return { did: h.author as Did, url: h.url }; };
    const price = (m: { amount: number; currency: string }) => `${m.amount / 100} ${m.currency}`;
    return [{
      name: 'media_subscribe', title: 'Subscribe',
      description: 'For a media.service find: a subscription to a plan, paid at the start of the period. The person confirms the price and the consent: the gateway renews by itself at the end of each period while the price is not above max_price (the current price by default). If the price goes up, a media.renewal_problem event arrives.',
      input: z.object({ hit: z.string(), plan: z.string(), max_price: z.number().int().positive().optional().describe('price cap for renewals, in minor units') }),
      async run(x) {
        const svc = svcOf(String(x.hit));
        const rec = book.get(String(x.hit)).record.body as { name: string; plans: { id: string; title: string; period_days: number; price: { amount: number; currency: string } }[] };
        const plan = rec.plans.find(p => p.id === x.plan);
        if (!plan) throw new Error(`the service has no plan ${String(x.plan)}: ${rec.plans.map(p => p.id).join(', ')}`);
        const max = Number(x.max_price ?? plan.price.amount);
        return askHuman(gw, `Subscription "${plan.title}" at "${rec.name}": ${price(plan.price)} for ${plan.period_days} days; renew until cancelled, at no more than ${max / 100}`, { service: rec.name, plan: plan.id, price: plan.price, period_days: plan.period_days, renew_up_to: max } as unknown as Json, async () => {
          const r = await subscribe(gw.agent, svc, plan.id, { chain: o.chain, maxPrice: max });
          return { agreement: r.id, until: fieldsOf(r.access).until } as unknown as Json;
        }, { payee: { id: svc.did, name: rec.name }, amount: plan.price, items: [{ id: plan.id, title: plan.title, quantity: 1 }] });
      },
    }, {
      name: 'media_buy', title: 'Buy or rent',
      description: 'For a media.item find: buy permanently or rent (rental_hours in the record). for_principal — buy for a principal under the person\'s power of attorney (accord_powers): the principal gets the access; from_allowance — pay from their allowance rather than with the person\'s money.',
      input: z.object({ hit: z.string(), for_principal: z.string().optional(), from_allowance: z.string().optional() }),
      async run(x) {
        const h = book.get(String(x.hit)), rec = h.record.body as { code: string; title: string; price?: { amount: number; currency: string }; rental_hours?: number | null };
        if (!rec.price) throw new Error('this item is not sold separately — it comes with a subscription');
        const svc = svcOf(String(x.hit));
        const forP = x.for_principal ? String(x.for_principal) as Did : null;
        if (x.from_allowance && !forP) throw new Error('a principal\'s allowance can only pay for a purchase for them (for_principal)');
        if (forP && !gw.agent.powerFor(forP, 'media/v0', 'buyer')) throw new Error('no valid power of attorney from this principal for purchases here');
        const who = forP ? ` — for the principal ${forP.slice(0, 24)}…${x.from_allowance ? ', from their allowance' : ''}` : '';
        return askHuman(gw, `${rec.rental_hours ? `Rent for ${rec.rental_hours} h` : 'Buy permanently'}: "${rec.title}" — ${price(rec.price)}${who}`, { item: rec.code, title: rec.title, price: rec.price, rental_hours: rec.rental_hours ?? null, for_principal: forP, from_allowance: (x.from_allowance as string | undefined) ?? null } as unknown as Json, async () => {
          if (forP) {
            const r = await purchaseFor(gw.agent, svc, { item: rec.code }, { chain: o.chain, principal: forP, holder: gw.agent.takeHolderFor(forP), ...(x.from_allowance ? { allowance: String(x.from_allowance) } : {}) });
            return { agreement: r.id, price: r.price, note: 'the access was issued to the principal: they will collect it from the service' } as unknown as Json;
          }
          const r = await purchase(gw.agent, svc, { item: rec.code }, { chain: o.chain });
          return { agreement: r.id, until: fieldsOf(r.access).until } as unknown as Json;
        }, { payee: { id: svc.did, name: String((h.claims as Record<string, unknown> | undefined)?.legal_name ?? svc.did) }, amount: rec.price, items: [{ id: rec.code, title: rec.title, quantity: 1 }] });
      },
    }, {
      name: 'media_play', title: 'Watch or listen',
      description: 'Play a film or a track (a media.item find): the gateway shows the service a holder proof for the access, made out to that service (one forwarded from someone else will not work).',
      input: z.object({ hit: z.string() }),
      async run(x) {
        const rec = book.get(String(x.hit)).record.body as { code: string };
        return await play(gw.agent, svcOf(String(x.hit)), rec.code) as unknown as Json;
      },
    }, {
      name: 'media_posts', title: 'Read a channel',
      description: 'Posts of a channel (a media.service find of kind channel): those published before the end of the person\'s subscription open.',
      input: z.object({ hit: z.string() }),
      async run(x) { return { posts: await readPosts(gw.agent, svcOf(String(x.hit))) } as unknown as Json; },
    }, {
      name: 'media_cancel', title: 'Cancel a subscription',
      description: 'Cancel a subscription (a media.service find): there will be no next period, the paid one stays valid to its end.',
      input: z.object({ hit: z.string() }),
      async run(x) {
        const svc = svcOf(String(x.hit));
        return askHuman(gw, `Cancel the subscription at "${(book.get(String(x.hit)).record.body as { name: string }).name}"`, { service: svc.did } as unknown as Json, async () => { cancelSubscription(gw.agent, svc.did); return { cancelled: true } as unknown as Json; });
      },
    }, {
      name: 'media_list', title: 'My subscriptions and purchases',
      description: 'The person\'s access: subscriptions (until what date), rentals, purchases.',
      input: z.object({}),
      async run() { return { access: gw.agent.documents.list(ACCESS_TYPE).map(h => fieldsOf(h)) } as unknown as Json; },
    }];
  };
}
