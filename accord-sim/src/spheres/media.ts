// Films and music (ADR 0017): a rental, a track forever or a month of everything; access is a document of the person, a service gives content only to its holder.
import { MediaService, type MediaFile } from '../../../accord-node/examples/media/media-service.ts';
import { play, purchase } from '../../../accord-agent/examples/media/media.ts';
import { closed, must, type StartSphere } from './site.ts';

export const media: StartSphere = async s => {
  const ix = await s.indexer('indexer-media', 'Media Index', 'media-indexer', { required_claims: ['organization', 'legal_name'] });
  const price = (thb: number) => ({ amount: thb * 100, currency: s.currency });
  const files: { id: string; file: MediaFile }[] = [
    { id: 'films', file: { organization_claims: { legal_name: 'Lagoon Films' }, disclose: ['organization', 'legal_name'], card: { name: 'Lagoon Films', kind: 'video', description: 'Films by subscription; new ones for 48 hours' },
      plans: [{ id: 'base', title: 'A month of films', period_days: 30, price: price(199), includes: 'all' }],
      items: [{ code: 'f-tide', title: 'The Last Tide', kind: 'film', price: price(120), rental_hours: 48, in_subscription: false, content: 'stream of the film' }, { code: 'f-rain', title: 'Rain Season', kind: 'film', in_subscription: true, content: 'stream of the film' }] } },
    { id: 'music', file: { organization_claims: { legal_name: 'Sandbar Music' }, disclose: ['organization', 'legal_name'], card: { name: 'Sandbar Music', kind: 'music', description: 'Everything by subscription or a track forever' },
      plans: [{ id: 'music', title: 'A month of music', period_days: 30, price: price(99), includes: 'all' }],
      items: [{ code: 't-dawn', title: 'Dawn at Promthep', kind: 'track', price: price(35), rental_hours: null, in_subscription: true, content: 'the track' }] } },
  ];
  const services: { did: MediaService['did']; url: string; file: MediaFile }[] = [];
  for (const { id, file } of files) {
    let m!: MediaService;
    const x = await s.member({ id, role: 'media', name: file.card.name, from: s.notary, claims: file.organization_claims, where: { profile: { description: file.card.description ?? '' } }, serve: n => { m = new MediaService(n, file, { chains: [s.chain.did] }); return { behavior: m.behavior(), extra: m.handlers() }; } });
    must(await x.node.bindPassport(), file.card.name);
    await x.node.fetchSchemas(ix.did, ix.url);
    await m.publish(ix.did);
    await x.node.register(ix.did, file.disclose);
    services.push({ did: x.did, url: x.url, file });
  }
  const me = await s.person({ id: 'listener', name: 'Ploy Chan', from: s.notary, area: 'Kamala', indexers: [ix] });

  return { id: 'media', async story(t) {
    const { hits } = await me.searchEverywhere({ schema: 'media', type: 'media.item', filters: [] });
    if (!hits.length) return t.log('media: nothing is found');
    const hit = t.r.pick(hits), svc = services.find(x => x.did === hit.author)!, item = svc.file.items.find(i => i.code === (hit.record.body as { code: string }).code)!;
    const plan = !item.price || t.r.chance(0.3) ? svc.file.plans[0]! : null, watch = plan ? svc.file.items.find(i => i.in_subscription)! : item;
    const { id } = await purchase(me, svc, plan ? { plan: plan.id } : { item: item.code }, { chain: s.chain, maxPrice: 300_00 });
    t.log(`media: ${plan ? plan.title : item.title}`);
    await t.pause(2, 5);
    await play(me, svc, watch.code);
    await closed(me.party!, id);
  } };
};
