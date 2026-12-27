// Сквозные сценарии сферы «сбор средств» (ADR 0089, профиль fund/v0): сбор в каталоге, взнос — своя сделка
// участника с организатором со скрытым условием суммы; группа сети по сумме: организатор доказывает «не меньше цели»,
// сумм сеть не видит. Набралось — организатору; нет — всем назад; отзыв взноса из доказательства — нужно новое.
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
  // по одному взносу в пачке: доказательство цели — несколькими пачками (как у сбора больше чем на GROUP_N взносов)
  org = await w.addOrganizer('Patong Reef Restoration', { batch: 1 });
  anna = await w.addBacker('Анна', FUNDS); boris = await w.addBacker('Борис', FUNDS); vera = await w.addBacker('Вера', FUNDS);
}, 300_000);
afterAll(() => { w?.stop(); });

describe('сбор средств', () => {
  test('набралось к сроку — сумма взносов организатору; меньше наименьшего — не принят', async () => {
    await org.addCampaign({ code: 'REEF-1', title: 'Саженцы кораллов для рифа', target: { amount: 60_000, currency: CUR }, min_pledge: 1_000, decide_in_ms: 30_000, withdraw_before_ms: 10_000 }, w.indexer.ix.did);
    await expect(give(vera, 'REEF-1', 500)).rejects.toThrow('не меньше');
    const o0 = org.node.party!.wallet.balance(CUR);
    const [a, b] = [await give(anna, 'REEF-1', 30_000), await give(boris, 'REEF-1', 35_000)];
    // после срока отзыва передумать нельзя: организатор уже не успел бы доказать цель заново
    await Bun.sleep(Math.max(0, a.withdraw_until - Date.now() + 500));
    await expect(withdrawPledge(boris, b.id, b.withdraw_until)).rejects.toThrow('срок отзыва');
    // в обход агента: сеть факт примет, но по плану поздний отказ взнос не возвращает
    expect((await boris.deals.fact(b.id, 'cancel', {}, 'backer')).ok).toBe(true);
    for (const x of [a, b]) expect(await x.outcome).toEqual({ result: 'reached' });
    await org.node.party!.wallet.waitBalance(CUR, o0 + 65_000);
    await Promise.all([anna, boris].map(x => x.party!.idle()));
    expect([bal(anna), bal(boris)]).toEqual([FUNDS - 30_000, FUNDS - 35_000]);
    expect(org.campaigns.get('REEF-1')?.outcome).toBe('reached');
    expect(org.raised('REEF-1')).toBe(65_000);
  });

  test('цель была доказана, взнос отозвали — из оставшихся не набрать: всем назад', async () => {
    await org.addCampaign({ code: 'REEF-2', title: 'Буи для стоянки лодок', target: { amount: 50_000, currency: CUR }, min_pledge: 1_000, decide_in_ms: 30_000, withdraw_before_ms: 10_000 }, w.indexer.ix.did);
    const [a0, v0] = [bal(anna), bal(vera)];
    const [a, v] = [await give(anna, 'REEF-2', 20_000), await give(vera, 'REEF-2', 40_000)];
    await Promise.all([anna, vera].map(x => x.party!.idle())); await org.node.party!.idle();
    expect((await withdrawPledge(vera, v.id, v.withdraw_until)).ok).toBe(true);
    expect(await v.outcome).toEqual({ result: 'refunded', reason: 'отказ до решения' });
    expect(await a.outcome).toEqual({ result: 'refunded', reason: 'не набралось' });
    await anna.party!.wallet.waitBalance(CUR, a0); await vera.party!.wallet.waitBalance(CUR, v0);
  });

  test('подряд после сбора: набралось — исполнитель назван, взносы переносятся в один общий договор с ним; организатору ничего', async () => {
    await org.addCampaign({ code: 'REEF-3', title: 'Лодка для высадки кораллов', target: { amount: 60_000, currency: CUR }, min_pledge: 1_000, decide_in_ms: 30_000, withdraw_before_ms: 10_000,
      award: { within_ms: 30_000, finish_in_ms: 60_000 } }, w.indexer.ix.did);
    const yard = await w.addExecutor('Chalong Boat Yard');
    const [a0, b0, o0] = [bal(anna), bal(boris), org.node.party!.wallet.balance(CUR)];
    const [a, b] = [await give(anna, 'REEF-3', 30_000), await give(boris, 'REEF-3', 35_000)];
    for (const x of [a, b]) expect(await x.outcome).toEqual({ result: 'reached' });
    // до выбора исполнителя деньги не ушли никому
    await expect(org.award('REEF-0', executorOffer(yard, 'REEF-3'))).rejects.toThrow();
    const contract = await org.award('REEF-3', executorOffer(yard, 'REEF-3'));
    watchContract(yard, 'REEF-3', contract);
    for (const x of [a, b]) expect(await x.contract).toMatchObject({ result: 'moved', contract, executor: yard.did });
    // один общий договор: оба взноса в нём
    await new Promise<void>(r => { const ok = () => (org.node.party!.deal(contract)?.lines.length ?? 0) === 2; const off = org.node.party!.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
    // скрытый перенос: в договоре нет ссылок на сделки взносов
    for (const p of org.campaigns.get('REEF-3')!.joined.keys()) expect(JSON.stringify(org.node.party!.deal(contract))).not.toContain(p);
    // работа принята — исполнителю 65 000 из общего договора; организатор не получил ничего
    expect((await org.acceptWork('REEF-3')).error).toBe(null);
    await yard.party!.wallet.waitBalance(CUR, 65_000);
    expect(yard.party!.wallet.balance(CUR)).toBe(65_000);
    await Promise.all([anna, boris].map(x => x.party!.idle()));
    expect([bal(anna), bal(boris)]).toEqual([a0 - 30_000, b0 - 35_000]);
    expect(org.node.party!.wallet.balance(CUR)).toBe(o0);
  });

  test('подряд после сбора: исполнителя к сроку не назвали — всем назад; договор не по профилю агент не принимает', async () => {
    await org.addCampaign({ code: 'REEF-4', title: 'Причал для дайв-ботов', target: { amount: 20_000, currency: CUR }, min_pledge: 1_000, decide_in_ms: 25_000, withdraw_before_ms: 10_000,
      award: { within_ms: 12_000, finish_in_ms: 30_000, move_ms: 6_000 } }, w.indexer.ix.did);
    const v0 = bal(vera);
    const v = await give(vera, 'REEF-4', 25_000);
    expect(await v.outcome).toEqual({ result: 'reached' });
    // организатор подсовывает договор, где получатель — он сам, и хеш назначения без прообраза: агент не переносит
    const self = { ...executorOffer(org.node, 'REEF-4') };
    const st = org.campaigns.get('REEF-4')!;
    const pledgeId = [...st.joined.keys()][0]!;
    const backer = org.node.party!.deal(pledgeId)!.keys.backer!;
    const forged = { executor: self, organizer_key: self.key, escrow: 'sha256:' + '0'.repeat(64), terms: 'sha256:' + '1'.repeat(64), salt: hex(randomField()) };
    expect((await org.node.fact(pledgeId as never, 'award', { moves: [{ commit: hex(randomField()) }], sealed: await encryptFor(forged, backer) } as never, 'organizer')).ok).toBe(true);
    expect(await v.contract).toMatchObject({ result: 'rejected' });
    // строка ушла в дерево записей; в срок переноса агент забирает взнос себе
    await vera.party!.wallet.waitBalance(CUR, v0);
    expect(bal(vera)).toBe(v0);
  });
});
