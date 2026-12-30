// A family as one party (ADR 0127): a common purse, small things without asking, a child asks for more than the pocket money and one of the parents agrees.
import { proximityPair, serveParticipant, type HashId, type Json } from 'accord-core';
import { handOut, shopBehavior } from '../../../accord-node/examples/shop/shop-service.ts';
import { publishCatalog, type ShopFile } from '../../../accord-node/examples/shop/publish-catalog.ts';
import { worksRegistryPolicy } from '../../../accord-verifier/examples/works-registry/policy.ts';
import { buy } from '../../../accord-agent/examples/commerce/buy.ts';
import { familyCharter } from '../../../accord-agent/examples/family/family.ts';
import type { Agent } from '../../../accord-agent/src/index.ts';
import { areaByName } from '../phuket.ts';
import { purseScreen } from './purse-view.ts';
import { closed, DAY, must, readJson, type StartSphere } from './site.ts';

const NAME = 'Corner Light Shop';

export const family: StartSphere = async s => {
  const registry = await s.registry('family-registry', 'Registry of Families', worksRegistryPolicy(), ['person', 'organization']);
  await s.known(registry);
  const ix = await s.indexer('indexer-corner', 'Corner Shops Index', 'goods-indexer', { required_claims: ['organization', 'legal_name'] });
  const geo = areaByName('Kamala').geo, policy = { confirm_ms: 30_000, handover_ms: 10 * 60_000, pickup_ms: 20 * 60_000 }, money = (thb: number) => ({ amount: thb * 100, currency: s.currency });
  // the example shop, moved to the island
  const data = JSON.parse(JSON.stringify(readJson('accord-node', 'examples/shop/shop.json')).replaceAll('"RUB"', JSON.stringify(s.currency)).replaceAll(/"quantity":\d+/g, '"quantity":50000')) as ShopFile;
  Object.assign(data, { organization_claims: { legal_name: NAME }, disclose: ['organization', 'legal_name'], listings: data.listings.filter(l => (l as { category: string }).category === 'lighting.bulbs') });
  (data.shop as Record<string, Json>).name = NAME;
  data.locations = data.locations.map(l => ({ ...(l as Record<string, Json>), name: NAME, address: 'Rim Hat Road, Kamala', geo }));
  const shop = await s.member({ id: 'corner-shop', role: 'shop', name: NAME, from: s.notary, claims: { legal_name: NAME }, where: { profile: { description: 'Bulbs and lamps' } },
    serve: n => ({ behavior: shopBehavior(n, { chains: [s.chain.did], arbiters: s.accepted, policy, fulfillment: ['pickup'] }) }) });
  await shop.node.fetchSchemas(ix.did, ix.url);
  await publishCatalog(shop.node, ix.did, 'goods', data);
  await shop.node.register(ix.did, data.disclose);
  const [mom, dad, kid] = await Promise.all(([['mother', 'Mali Saetang'], ['father', 'Somchai Saetang'], ['daughter', 'Nok Saetang']] as const).map(async ([id, name]) => {
    const a = await s.person({ id, name, from: registry, area: 'Kamala', indexers: [ix], ...(id === 'daughter' ? {} : { cash: { [s.currency]: 100_000_000 } }) });
    await a.enrollPassport();
    const srv = serveParticipant({ keys: a.keys, handlers: a.purses.handlers(), port: 0, hostname: '127.0.0.1' }), url = `http://127.0.0.1:${srv.port}`;
    s.onStop(() => { srv.stop(true); });
    a.purses.online(url);
    return { a, member: { name, did: a.did, url } };
  })) as [{ a: Agent; member: { name: string; did: Agent['did']; url: string } }, { a: Agent; member: { name: string; did: Agent['did']; url: string } }, { a: Agent; member: { name: string; did: Agent['did']; url: string } }];
  const say = async (a: Agent, text: string) => { const q = (await a.purses.until(() => a.purses.questions().find(x => x.title.includes(text))))!; await a.purses.answer(q.id, true); };
  let id = '';
  const screen = purseScreen(s, { id: 'purse-family', name: 'The Saetang family', kind: 'family', about: 'Two parents and a daughter with pocket money', members: [mom, dad, kid].map(x => ({ a: x.a, name: x.member.name })), purse: () => id });
  const open = async () => {
    mom.a.purses.propose(familyCharter({ name: 'Home', adults: [mom.member, dad.member], children: [{ member: kid.member, pocket: money(100) }], freely: { max: money(3_000), per: { count: 50, ms: DAY } } }));
    await Promise.all([dad, kid].map(x => say(x.a, 'invites you')));
    [id] = await Promise.all([mom, dad, kid].map(x => x.a.purses.until(() => x.a.purses.ids()[0]))) as [string];
  };

  return { id: 'family', async story(t) {
    if (!id) await open();
    await screen.show();
    if (mom.a.purses.balance(id, s.currency) < 500_000) {
      for (const x of [mom, dad]) must(await x.a.purses.put(id, money(5_000), 'for the month'), 'the contribution');
      await Promise.all([mom, dad, kid].map(x => x.a.party!.purseWallet(id).waitUntil(() => x.a.purses.balance(id, s.currency) >= 500_000)));
      t.log('family: both parents put money into the common purse');
      await screen.show();
    }
    const child = t.r.chance(0.5), who = child ? kid.a : mom.a, title = child ? `a lamp for my room` : 'bulbs for the kitchen';
    const buying = buy(who, { query: { schema: 'goods', type: 'commerce.listing', filters: [{ path: 'category', op: 'eq', value: 'lighting.bulbs' }] }, quantity: 2, zone: geo, address: { city: 'Phuket', street: 'Kamala', name: '-', phone: '-' },
      chain: s.chain, arbiters: s.arbiters, policy, fulfillment: 'pickup', onBehalf: { purse: id, title } });
    if (child) { void say(dad.a, title).then(() => { screen.asked(kid.member.name, title, dad.member.name, true); t.log('family: the daughter asks, the father agrees'); }, () => {}); }
    const r = await buying;
    if (!r.ok) throw new Error((r.refusals ?? []).map(x => x.reason).join('; '));
    const deal = r.agreementId as HashId;
    t.log(`family: ${title}`);
    await screen.show();
    await t.pause(3, 6);
    must(await shop.node.fact(deal, 'ready'), 'ready');
    const [counter, hand] = proximityPair();
    must((await Promise.all([handOut(shop.node, deal, counter), who.answerMeeting(hand, q => q.escrow === deal)]))[0], 'handed out');
    await t.pause(2, 5);
    must(await who.deals.fact(deal, 'received'), 'received');
    await closed(who.party!, deal);
    await screen.show();
  } };
};
