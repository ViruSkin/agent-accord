// A common house (ADR 0130): the owners decide by their shares; the vote gives the right to pay one contractor, one sum, once; the works are paid by stages.
import { serveParticipant, type HashId } from 'accord-core';
import { worksRegistryPolicy } from '../../../accord-verifier/examples/works-registry/policy.ts';
import { Contractor } from '../../../accord-node/examples/works/contractor-service.ts';
import { acceptStage, orderWorks, quoteWorks, reported } from '../../../accord-agent/examples/works/order.ts';
import { dues, houseCharter } from '../../../accord-agent/examples/house/house.ts';
import type { Agent } from '../../../accord-agent/src/index.ts';
import { purseScreen } from './purse-view.ts';
import { closed, deposited, must, photos, until, type StartSphere } from './site.ts';

const WORKS = [['The roof over the stairs', [['The old covering off', 8_000], ['The new covering', 14_000]]], ['Tiles by the pool', [['The old tiles off', 5_000], ['The new tiles', 11_000]]]] as const;
const FOREVER = 100 * 365 * 86_400_000;

export const house: StartSphere = async s => {
  const registry = await s.registry('owners-registry', 'Registry of Homes', worksRegistryPolicy(), ['person', 'organization']);
  await s.known(registry);
  const money = (thb: number) => ({ amount: thb * 100, currency: s.currency });
  let firm!: Contractor;
  const m = await s.member({ id: 'crew-building', role: 'contractor', name: 'Good Hands Building', from: registry, claims: { legal_name: 'Good Hands Building', permits: [] }, where: { profile: { description: 'Repairs of apartment buildings' } },
    serve: n => { firm = new Contractor(n, { chains: [s.chain.did], trust: s.feed, arbiters: s.accepted, trades: ['tiling'], accept_ms: 30_000,
      estimate: r => { const w = WORKS.find(x => x[0] === r.job); return w ? w[1].map(([title, thb]) => ({ title, price: money(thb), days: 1 })) : null; } }); return { behavior: firm.behavior(), extra: firm.handlers() }; } });
  const flats = await Promise.all(([['owner-1', 'Orn Kittisak', 40], ['owner-2', 'James Reed', 35], ['owner-3', 'Lin Mei', 25]] as const).map(async ([id, name, share]) => {
    const a = await s.person({ id, name, from: registry, area: 'Cherng Talay', cash: { [s.currency]: 200_000_000 } });
    await a.enrollPassport();
    const srv = serveParticipant({ keys: a.keys, handlers: a.purses.handlers(), port: 0, hostname: '127.0.0.1' }), url = `http://127.0.0.1:${srv.port}`;
    s.onStop(() => { srv.stop(true); });
    a.purses.online(url);
    return { a, name, share, member: { name, did: a.did, url } };
  }));
  const say = async (a: Agent, text: string, ok: boolean) => { const q = (await a.purses.until(() => a.purses.questions().find(x => x.title.includes(text))))!; await a.purses.answer(q.id, ok); };
  const one = flats[0]!.a, rest = flats.slice(1);
  let id = '';
  const screen = purseScreen(s, { id: 'purse-house', name: 'Seaview House', kind: 'house', about: 'An apartment building: the owners pay and vote by their shares', members: flats, purse: () => id });
  const open = async () => {
    one.purses.propose(houseCharter({ name: 'Seaview House', board: [one.did], small: money(500), flats: flats.map(f => ({ owner: f.member, share: f.share })) }));
    await Promise.all(rest.map(f => say(f.a, 'invites you', true)));
    [id] = await Promise.all(flats.map(f => f.a.purses.until(() => f.a.purses.ids()[0]))) as [string];
  };

  return { id: 'house', async story(t) {
    if (!id) await open();
    await screen.show();
    const [title, stages] = t.r.pick(WORKS), total = stages.reduce((n, x) => n + x[1] * 100, 0), charter = one.purses.charter(id), left = one.purses.balance(id, s.currency), due = dues(charter, total);
    for (const f of flats) must(await f.a.purses.put(id, { amount: due[f.a.did]!, currency: s.currency }, title), 'the contribution');
    await one.party!.purseWallet(id).waitUntil(() => one.purses.balance(id, s.currency) >= left + total);
    t.log(`house: ${title}, everybody has paid by their share`);
    await screen.show();
    // the right is for this contractor, this sum and once; the rights that have been used are not kept
    const motion = await one.purses.motion(id, { title }, { charter: { ...charter, rules: [charter.rules[0]!, { name: `${title} ${Date.now()}`, of: flats.map(f => f.a.did), votes: 2, max: { amount: total, currency: s.currency }, per: { count: 1, ms: FOREVER }, only: firm.did }] } });
    await screen.show();
    await t.pause(3, 6);
    const against = t.r.chance(0.3);
    await say(rest[0]!.a, title, true);
    await say(rest[1]!.a, title, !against);
    await Promise.all(flats.map(f => f.a.purses.until(() => f.a.purses.motions(id).find(x => x.id === motion && x.state === 'adopted'))));
    await Promise.all(flats.map(f => f.a.purses.until(() => f.a.purses.charter(id).rules.some(r => r.only === firm.did && r.name.startsWith(title)) || undefined)));
    t.log(`house: the owners have decided${against ? ', one was against' : ''}`);
    await screen.show();
    const q = await quoteWorks(one, { author: firm.did, url: m.url }, { trade: 'tiling', job: title, arbiters: s.arbiters });
    const deal: HashId = await orderWorks(one, q, { chain: s.chain, onBehalf: { purse: id, title } });
    await deposited(firm.node.party!, deal, 'contractor');
    await firm.whenFunded(deal);
    await screen.show();
    for (let k = 0; k < stages.length; k++) {
      await t.pause(6, 12);
      firm.stageAct(deal, k, { summary: 'done as agreed', photos: photos(t.r, 2) });
      must(await firm.report(deal, k), 'the stage is reported');
      await until(one.party!, deal, () => !!reported(one, deal, k));
      await t.pause(3, 6);
      await acceptStage(one, deal, k);
      await until(one.party!, deal, d => d.lines.some(l => l?.payout === k && l.state !== 'locked'));
    }
    await closed(one.party!, deal);
    await screen.show();
  } };
};
