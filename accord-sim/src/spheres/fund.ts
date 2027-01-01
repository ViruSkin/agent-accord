// Raising money together (ADR 0089): all or nothing. The network proves that the target is reached without telling who gave how much.
import { Organizer } from '../../../accord-node/examples/fund/organizer-service.ts';
import { pledge, quoteCampaign } from '../../../accord-agent/examples/fund/pledge.ts';
import { closed, must, listed, type StartSphere } from './site.ts';

const GOALS = [['Coral seedlings for the reef', 9_000], ['A playground in Kathu', 15_000], ['Mooring buoys instead of anchors', 12_000]] as const;

export const fund: StartSphere = async s => {
  const ix = await s.indexer('indexer-fund', 'Campaigns Index', 'fund-indexer', { require_credential: ['organization', 'person'] });
  let org!: Organizer;
  await s.member({ id: 'neighbours', role: 'organizer', name: 'Phuket Neighbours', from: s.notary, claims: { legal_name: 'Phuket Neighbours' }, where: { profile: { description: 'Raises money for common things' } }, serve: n => { org = new Organizer(n, { chains: [s.chain.did] }); return { behavior: org.behavior() }; } });
  must(await org.node.bindPassport(), 'the organizer');
  await org.node.fetchSchemas(ix.did, ix.url);
  await org.publishCard(ix.did, { name: 'Phuket Neighbours' });
  await org.node.register(ix.did, ['organization', 'legal_name']);
  const people = await Promise.all([['backer-1', 'Ines Costa'], ['backer-2', 'Arthit Wong'], ['backer-3', 'Paul Meyer']].map(([id, name]) => s.person({ id: id!, name: name!, from: s.notary, area: 'Kathu', indexers: [ix] })));
  let n = 0;

  return { id: 'fund', async story(t) {
    const [title, target] = t.r.pick(GOALS), code = `campaign-${++n}`, enough = !t.r.chance(0.3);
    await listed(ix.ix, org.node, () => org.addCampaign({ code, title, target: { amount: target * 100, currency: s.currency }, min_pledge: 100_00, decide_in_ms: 60_000 * (t.patience ?? 1), withdraw_before_ms: 20_000 }, ix.did));
    t.log(`fund: ${title}, the target is ฿${target}`);
    const given = [];
    for (const a of people) {
      const { hits } = await a.searchEverywhere({ schema: 'fund', type: 'fund.campaign', filters: [] }), hit = hits.find(h => (h.record.body as { code: string }).code === code);
      if (!hit) throw new Error('the campaign is not found');
      given.push({ a, ...await pledge(a, await quoteCampaign(a, hit), { amount: Math.round(target * (enough ? t.r.int(35, 50) : t.r.int(10, 30)) / 100) * 100, chain: s.chain }) });
      await t.pause(1, 3);
    }
    t.log(`fund: ${(await given[0]!.outcome).result === 'reached' ? 'the target is reached' : 'not enough, everybody gets the money back'}`);
    await Promise.all(given.map(g => closed(g.a.party!, g.id)));
  } };
};
