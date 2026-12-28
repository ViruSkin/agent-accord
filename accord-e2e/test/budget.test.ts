// Budgets out of a joint purse (ADR 0129): a department has its own purse with a part of the enterprise's money for a period; one consent
// for all periods, the rest goes back, somebody else steps in for a manager who is offline, the end of a budget, a project of a family.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(30_000);
import { join } from 'node:path';
import { serveParticipant, type PurseMember } from '../../accord-core/src/index.ts';
import { shutdownZk } from '../../accord-chain/src/index.ts';
import { Agent, type PurseQuestion } from '../../accord-agent/src/index.ts';
import { enterpriseCharter, departmentCharter } from '../../accord-agent/examples/enterprise/enterprise.ts';
import { projectCharter } from '../../accord-agent/examples/family/family.ts';
import { startStocksWorld, CUR, type StocksWorld } from '../src/stocks-world.ts';

const m = (amount: number) => ({ amount, currency: CUR }), PERIOD = 14_000;
let w: StocksWorld, pim: Agent, krit: Agent, dao: Agent, id: string, kitchen: string;
const servers = new Map<string, ReturnType<typeof serveParticipant>>();
const serve = (a: Agent, port = 0) => { a.purses.stagger_ms = 1_000; const s = serveParticipant({ keys: a.keys, handlers: a.purses.handlers(), log: a.log, port, hostname: '127.0.0.1' }); servers.set(a.did, s); a.purses.online(`http://127.0.0.1:${s.port}`); };
const member = (name: string, a: Agent): PurseMember => ({ name, did: a.did, url: `http://127.0.0.1:${servers.get(a.did)!.port}` });
const yes = async (a: Agent, text: string) => { const q = await a.purses.until(() => a.purses.questions().find(x => x.title.includes(text))) as PurseQuestion; await a.purses.answer(q.id, true); return q; };
const leftIs = (a: Agent, v: number, p = id) => a.party!.purseWallet(p).waitUntil(() => a.purses.balance(p, CUR) === v);
const named = (a: Agent, name: string) => a.purses.until(() => a.purses.ids().find(x => a.purses.charter(x).name === name));

beforeAll(async () => {
  w = await startStocksWorld({ dir: new URL('../.test-data/budget/', import.meta.url).pathname, assets: [] });
  [pim, krit, dao] = await Promise.all(['pim', 'krit', 'dao'].map(n => w.addInvestor(n, { money: 1_000_000 }))) as [Agent, Agent, Agent];
  await w.acceptPassports();
  await Promise.all([pim, krit, dao].map(a => a.enrollPassport()));
  for (const a of [pim, krit, dao]) serve(a);
  pim.purses.propose(enterpriseCharter({ name: 'Cafes', directors: [member('Pim', pim)], accountants: [member('Krit', krit)], buyers: [], one_signature: m(30_000) }));
  await yes(krit, 'invites you');
  [id] = await Promise.all([pim, krit].map(a => named(a, 'Cafes'))) as [string];
  expect((await pim.purses.put(id, m(900_000))).error ?? '').toBe('');
}, 60_000);
afterAll(async () => { for (const s of servers.values()) s.stop(true); for (const a of [pim, krit, dao]) a?.close(); w?.stop(); await shutdownZk(); });

describe('budgets', () => {
  test('a department gets its part: the accountant agrees once; the head spends it and cannot spend more', async () => {
    pim.purses.propose(departmentCharter(pim, id, { name: 'Kitchen', managers: [member('Pim', pim)], head: member('Dao', dao), amount: m(50_000), period: PERIOD }));
    await yes(dao, 'invites you');
    const q = await yes(krit, 'asks for a budget "Kitchen"');
    expect(q.title).toContain('500 THB');
    kitchen = await named(dao, 'Kitchen') as string;
    await leftIs(dao, 50_000, kitchen);
    expect(dao.purses.ids()).toEqual([kitchen]);                             // the enterprise's purse is not seen from the department
    expect((await dao.purses.pay(kitchen, dao.payTo(), m(20_000), 'vegetables')).error ?? '').toBe('');
    await expect(dao.purses.pay(kitchen, dao.payTo(), m(40_000), 'a new stove')).rejects.toThrow('in the purse: 300 THB');
  });

  test('the next period: the rest goes back and a new part comes, nobody is asked', async () => {
    await leftIs(krit, 900_000 - 50_000 + 30_000 - 50_000);
    await leftIs(dao, 50_000, kitchen);
    expect(krit.purses.questions()).toEqual([]);
    await dao.purses.until(() => (dao.purses as any).s.purses[kitchen].entries.some((e: { round?: number }) => e.round === 1));
    expect((await pim.purses.view(kitchen)).unexplained).toBe(0);
    expect((await pim.purses.view(kitchen)).members.every(x => !x.put[CUR])).toBe(true);        // a budget is nobody's contribution
  });

  test('the budget is ended: everything goes back, also what comes later', async () => {
    await pim.purses.endBudget(kitchen);
    await leftIs(dao, 0, kitchen);
    await leftIs(krit, 880_000);
    expect((await dao.party!.transfer(dao.purses.address(kitchen), 4_000, CUR)).error ?? '').toBe('');       // a late refund
    await leftIs(krit, 884_000);
  });

  test('two managers, the first is offline at the beginning of a period: the second sends the part; a project ends by itself', async () => {
    pim.purses.propose(departmentCharter(pim, id, { name: 'Office', managers: [member('Pim', pim), member('Krit', krit)], head: member('Dao', dao), amount: m(30_000), period: PERIOD }));
    await Promise.all([krit, dao].map(a => yes(a, 'share the purse "Office"')));
    const office = await named(dao, 'Office') as string;
    await leftIs(dao, 30_000, office);
    await krit.purses.until(() => krit.purses.ids().includes(office));
    servers.get(pim.did)!.stop(true); pim.disconnectChain();
    await dao.purses.pay(office, dao.payTo(), m(10_000), 'paper');
    await krit.purses.until(() => (krit.purses as any).s.purses[office].entries.some((e: { round?: number; by: string }) => e.round === 1 && e.by === krit.did));
    await leftIs(dao, 30_000, office);
    await krit.purses.withdrawBudget((krit.purses as any).s.purses[office].ref);
    // a project of the one who is left: money for once, with an end
    krit.purses.propose(projectCharter(krit, id, { name: 'Trip', people: [member('Krit', krit)], amount: m(20_000), ends: new Date(Date.now() + 6_000) }));
    const trip = await named(krit, 'Trip') as string;
    await leftIs(krit, 20_000, trip);
    await leftIs(krit, 0, trip);
  });
});
