// End-to-end scenarios of the "fundraising" sphere (ADR 0089, profile fund/v0): a campaign in the catalog; a pledge is the backer's own deal
// with the organizer with a hidden amount condition; a network group by amount: the organizer proves "at least the target",
// the network does not see the amounts. Reached — to the organizer; not reached — back to everyone; a pledge withdrawn from the proof — a new proof is needed.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import type { Agent, Hit } from '../../accord-agent/src/index.ts';
import { quoteCampaign, pledge, withdrawPledge } from '../../accord-agent/examples/fund/pledge.ts';
import { executorOffer, watchContract } from '../../accord-node/examples/fund/executor.ts';
import type { Organizer } from '../../accord-node/examples/fund/organizer-service.ts';
import { startFundWorld, CUR, type FundWorld } from '../src/fund-world.ts';
import { hex, randomField, encryptFor } from '../../accord-chain/src/index.ts';

let w: FundWorld, org: Organizer, anna: Agent, boris: Agent, vera: Agent;
const FUNDS = 100_000;
const bal = (a: Agent) => a.party!.wallet.balance(CUR);
async function hit(code: string): Promise<Hit> {
  const { hits } = await anna.searchEverywhere({ schema: 'fund', type: 'fund.campaign', filters: [] });
  return hits.find(h => (h.record.body as { code: string }).code === code)!;
}
const give = async (a: Agent, code: string, amount: number) => pledge(a, await quoteCampaign(a, await hit(code)), { amount, chain: w.chain });

beforeAll(async () => {
  w = await startFundWorld({ dir: new URL('../.test-data/fund/', import.meta.url).pathname });
  // one pledge per batch: the target is proved in several batches (as for a campaign with more than GROUP_N pledges)
  org = await w.addOrganizer('Patong Reef Restoration', { batch: 1 });
  anna = await w.addBacker('Anna', FUNDS); boris = await w.addBacker('Boris', FUNDS); vera = await w.addBacker('Vera', FUNDS);
}, 300_000);
afterAll(() => { w?.stop(); });

describe('fundraising', () => {
  test('reached by the deadline — the sum of the pledges goes to the organizer; less than the minimum is not accepted', async () => {
    await org.addCampaign({ code: 'REEF-1', title: 'Coral seedlings for the reef', target: { amount: 60_000, currency: CUR }, min_pledge: 1_000, decide_in_ms: 30_000, withdraw_before_ms: 10_000 }, w.indexer.ix.did);
    await expect(give(vera, 'REEF-1', 500)).rejects.toThrow('at least');
    const o0 = org.node.party!.wallet.balance(CUR);
    const [a, b] = [await give(anna, 'REEF-1', 30_000), await give(boris, 'REEF-1', 35_000)];
    // after the withdrawal deadline there is no changing one's mind: the organizer would not have time to prove the target again
    await Bun.sleep(Math.max(0, a.withdraw_until - Date.now() + 500));
    await expect(withdrawPledge(boris, b.id, b.withdraw_until)).rejects.toThrow('withdrawal deadline');
    // bypassing the agent: the network accepts the fact, but under the plan a late withdrawal does not return the pledge
    expect((await boris.deals.fact(b.id, 'cancel', {}, 'backer')).ok).toBe(true);
    for (const x of [a, b]) expect(await x.outcome).toEqual({ result: 'reached' });
    await org.node.party!.wallet.waitBalance(CUR, o0 + 65_000);
    await Promise.all([anna, boris].map(x => x.party!.idle()));
    expect([bal(anna), bal(boris)]).toEqual([FUNDS - 30_000, FUNDS - 35_000]);
    expect(org.campaigns.get('REEF-1')?.outcome).toBe('reached');
    expect(org.raised('REEF-1')).toBe(65_000);
  });

  test('the target was proved, a pledge was withdrawn — the rest cannot reach it: back to everyone', async () => {
    await org.addCampaign({ code: 'REEF-2', title: 'Mooring buoys for boats', target: { amount: 50_000, currency: CUR }, min_pledge: 1_000, decide_in_ms: 30_000, withdraw_before_ms: 10_000 }, w.indexer.ix.did);
    const [a0, v0] = [bal(anna), bal(vera)];
    const [a, v] = [await give(anna, 'REEF-2', 20_000), await give(vera, 'REEF-2', 40_000)];
    await Promise.all([anna, vera].map(x => x.party!.idle())); await org.node.party!.idle();
    expect((await withdrawPledge(vera, v.id, v.withdraw_until)).ok).toBe(true);
    expect(await v.outcome).toEqual({ result: 'refunded', reason: 'withdrawn before the decision' });
    expect(await a.outcome).toEqual({ result: 'refunded', reason: 'target not reached' });
    await anna.party!.wallet.waitBalance(CUR, a0); await vera.party!.wallet.waitBalance(CUR, v0);
  });

  test('award after the campaign: reached — the executor is named, the pledges are transferred into one common contract with them; nothing to the organizer', async () => {
    await org.addCampaign({ code: 'REEF-3', title: 'Boat for planting corals', target: { amount: 60_000, currency: CUR }, min_pledge: 1_000, decide_in_ms: 30_000, withdraw_before_ms: 10_000,
      award: { within_ms: 30_000, finish_in_ms: 60_000 } }, w.indexer.ix.did);
    const yard = await w.addExecutor('Chalong Boat Yard');
    const [a0, b0, o0] = [bal(anna), bal(boris), org.node.party!.wallet.balance(CUR)];
    const [a, b] = [await give(anna, 'REEF-3', 30_000), await give(boris, 'REEF-3', 35_000)];
    for (const x of [a, b]) expect(await x.outcome).toEqual({ result: 'reached' });
    // until the executor is chosen, the money has gone to nobody
    await expect(org.award('REEF-0', executorOffer(yard, 'REEF-3'))).rejects.toThrow();
    const contract = await org.award('REEF-3', executorOffer(yard, 'REEF-3'));
    watchContract(yard, 'REEF-3', contract);
    for (const x of [a, b]) expect(await x.contract).toMatchObject({ result: 'moved', contract, executor: yard.did });
    // one common contract: both pledges are in it
    await new Promise<void>(r => { const ok = () => (org.node.party!.deal(contract)?.lines.length ?? 0) === 2; const off = org.node.party!.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
    // hidden transfer: the contract has no links to the pledge deals
    for (const p of org.campaigns.get('REEF-3')!.joined.keys()) expect(JSON.stringify(org.node.party!.deal(contract))).not.toContain(p);
    // the work is accepted — 65 000 to the executor from the common contract; the organizer received nothing
    expect((await org.acceptWork('REEF-3')).error).toBe(null);
    await yard.party!.wallet.waitBalance(CUR, 65_000);
    expect(yard.party!.wallet.balance(CUR)).toBe(65_000);
    await Promise.all([anna, boris].map(x => x.party!.idle()));
    expect([bal(anna), bal(boris)]).toEqual([a0 - 30_000, b0 - 35_000]);
    expect(org.node.party!.wallet.balance(CUR)).toBe(o0);
  });

  test('award after the campaign: the executor was not named by the deadline — back to everyone; the agent does not accept a contract that does not follow the profile', async () => {
    await org.addCampaign({ code: 'REEF-4', title: 'Pier for dive boats', target: { amount: 20_000, currency: CUR }, min_pledge: 1_000, decide_in_ms: 25_000, withdraw_before_ms: 10_000,
      award: { within_ms: 12_000, finish_in_ms: 30_000, move_ms: 6_000 } }, w.indexer.ix.did);
    const v0 = bal(vera);
    const v = await give(vera, 'REEF-4', 25_000);
    expect(await v.outcome).toEqual({ result: 'reached' });
    // the organizer slips in a contract where the recipient is themselves, and a hash of the award without a preimage: the agent does not transfer
    const self = { ...executorOffer(org.node, 'REEF-4') };
    const st = org.campaigns.get('REEF-4')!;
    const pledgeId = [...st.joined.keys()][0]!;
    const backer = org.node.party!.deal(pledgeId)!.keys.backer!;
    const forged = { executor: self, organizer_key: self.key, escrow: 'sha256:' + '0'.repeat(64), terms: 'sha256:' + '1'.repeat(64), salt: hex(randomField()) };
    expect((await org.node.fact(pledgeId as never, 'award', { moves: [{ commit: hex(randomField()) }], sealed: await encryptFor(forged, backer) } as never, 'organizer')).ok).toBe(true);
    expect(await v.contract).toMatchObject({ result: 'rejected' });
    // the line has gone into the note tree; within the transfer period the agent takes the pledge back
    await vera.party!.wallet.waitBalance(CUR, v0);
    expect(bal(vera)).toBe(v0);
  });
});
