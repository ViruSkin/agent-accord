// Films, music and channels for a device agent (ADR 0110): a player buys access itself (profile media/v0, ADR 0017). Access is issued to
// the device's own holder key, so it can play at once; the owner can collect the document too.
import { factsMatch, type Did, type Json } from 'accord-core';
import { purchaseFor, quoteMedia, type ChainRef, type Service } from './media.ts';
import { ACCESS_TYPE } from './profile.ts';
import type { DeviceService } from '../../src/device.ts';

/** want: { item } or { plan }, service? — the did of the service if it is sold by several. */
export const mediaForDevice = (o: { chain: ChainRef; services: Service[] }): DeviceService => ({
  name: 'media',
  async prepare({ agent, principal }, want) {
    const what: { item: string } | { plan: string } | null = typeof want.item === 'string' ? { item: want.item } : typeof want.plan === 'string' ? { plan: want.plan } : null;
    if (!what) throw new Error('want: { item } or { plan }');
    const holder = agent.holderKey(`media:${crypto.randomUUID()}`);
    const quoted = await Promise.allSettled(o.services.filter(s => !want.service || s.did === want.service as Did).map(async s => ({ s, ...await quoteMedia(agent, s, what, { holder }) })));
    const c = quoted.flatMap(r => r.status === 'fulfilled' ? [r.value] : []).sort((a, b) => a.price.amount - b.price.amount)[0];
    if (!c) throw new Error(`no service gave a quote: ${(quoted[0] as PromiseRejectedResult | undefined)?.reason ?? 'none is known'}`);
    const title = 'item' in what ? what.item : `subscription ${what.plan}`;
    return {
      service: 'media', seller: c.s.did, amount: c.price, title, details: { ...what, price: c.price } as unknown as Json,
      valid_until: Date.parse(c.quote.expires_at), matches: f => factsMatch({ ...what, price: c.price.amount } as Record<string, Json>, f),
      async run({ principal: _p, allowance }) {
        const { id } = await purchaseFor(agent, c.s, what, { chain: o.chain, principal, holder, allowance, quoted: c });
        await agent.fetchDocuments(c.s.did, c.s.url);
        if (!agent.documents.list(ACCESS_TYPE).some(h => h.document.holder === holder)) throw new Error('the service did not issue access');
        return { agreement: id };
      },
    };
  },
});
