// The joint purse between agents (spec 01 §Joint purse, ADR 0127) without any sphere: opening, votes of a member who was offline,
// leaving with a share, a late refund, a stop in the middle of leaving.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(25_000);
import { join } from 'node:path';
import { serveParticipant, type PurseCharter } from '../../accord-core/src/index.ts';
import { shutdownZk } from '../../accord-chain/src/index.ts';
import { Agent, type PurseQuestion } from '../../accord-agent/src/index.ts';
import { startStocksWorld, CUR, type StocksWorld } from '../src/stocks-world.ts';

const m = (amount: number) => ({ amount, currency: CUR });
let w: StocksWorld, ann: Agent, bob: Agent, cat: Agent, id: string, next: string;
const servers = new Map<string, ReturnType<typeof serveParticipant>>();
const serve = (a: Agent, port = 0) => { const s = serveParticipant({ keys: a.keys, handlers: a.purses.handlers(), log: a.log, port, hostname: '127.0.0.1' }); servers.set(a.did, s); a.purses.online(`http://127.0.0.1:${s.port}`); };
const question = (a: Agent, text: string) => a.purses.until(() => a.purses.questions().find(q => q.title.includes(text))) as Promise<PurseQuestion>;
const yes = async (a: Agent, text: string) => { const q = await question(a, text); await a.purses.answer(q.id, true); return q; };
const leftIs = (a: Agent, v: number, p = id) => a.party!.purseWallet(p).waitUntil(() => a.purses.balance(p, CUR) === v);
const own = (a: Agent) => a.party!.wallet.balance(CUR);
async function again(a: Agent, name: string): Promise<Agent> { const port = servers.get(a.did)!.port!; servers.get(a.did)!.stop(true); a.disconnectChain(); const b = await Agent.open(join(w.dir, name)); await b.connectChain(w.chain); serve(b, port); return b; }

beforeAll(async () => {
  w = await startStocksWorld({ dir: new URL('../.test-data/purse/', import.meta.url).pathname, assets: [] });
  [ann, bob, cat] = await Promise.all(['ann', 'bob', 'cat'].map(n => w.addInvestor(n, { money: 1_000_000 }))) as [Agent, Agent, Agent];
  await w.acceptPassports();
  await Promise.all([ann, bob, cat].map(a => a.enrollPassport()));
  for (const a of [ann, bob, cat]) serve(a);
}, 60_000);
afterAll(async () => { for (const s of servers.values()) s.stop(true); for (const a of [ann, bob, cat]) a?.close(); w?.stop(); await shutdownZk(); });

describe('joint purse', () => {
  test('three flatmates open a purse; each puts money in and sees who did', async () => {
    const all = [ann, bob, cat].map(a => a.did), c: PurseCharter = { name: 'Flat', share: 'contributed', change: { of: all, votes: 2 },
      members: ([['Ann', ann], ['Bob', bob], ['Cat', cat]] as const).map(([name, a]) => ({ name, did: a.did, url: `http://127.0.0.1:${servers.get(a.did)!.port}` })),
      rules: [{ name: 'small', of: all, votes: 1, max: m(10_000), per: { count: 5, ms: 86_400_000 } }, { name: 'large', of: all, votes: 2 }] };
    ann.purses.propose(c);
    await Promise.all([bob, cat].map(a => yes(a, 'invites you')));
    [id] = await Promise.all([ann, bob, cat].map(a => a.purses.until(() => a.purses.ids()[0]))) as [string];
    for (const a of [ann, bob, cat]) expect((await a.purses.put(id, m(300_000))).error ?? '').toBe('');
    await Promise.all([ann, bob, cat].map(a => leftIs(a, 900_000)));
  });

  test('a large payment made of all the notes: the question waits for a member who was offline', async () => {
    servers.get(bob.did)!.stop(true); servers.get(cat.did)!.stop(true);
    const before = own(ann), paying = ann.purses.pay(id, ann.payTo(), m(600_001), 'the roof was repaired');
    bob = await again(bob, 'bob');
    const q = await yes(bob, 'the roof');
    expect(JSON.stringify(q.details)).toContain('"to":"Ann"');
    expect((await paying).error ?? '').toBe('');
    await ann.party!.wallet.waitBalance(CUR, before + 600_001);
    cat = await again(cat, 'cat');
    await Promise.all([ann, bob, cat].map(a => leftIs(a, 299_999)));
    await cat.purses.until(() => (cat.purses as any).s.purses[id].entries.some((e: { kind: string }) => e.kind === 'paid'));     // told as soon as Cat is online
    expect((await cat.purses.view(id)).unexplained).toBe(0);
  });

  test('Cat leaves: one question, a share by the rules, a new purse Cat does not see; Cat cannot spend any more', async () => {
    const before = own(cat);
    cat.purses.leave(id);
    // both confirm at once: one of them leads, the other is asked to vote
    const both = Promise.allSettled([ann, bob].map(a => yes(a, 'Cat leaves the purse')));
    await Promise.race([ann, bob].map(a => yes(a, 'Cat leaves with 999.99')));
    expect((await both).map(x => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    await cat.party!.wallet.waitBalance(CUR, before + 99_999);
    await cat.purses.until(() => !cat.purses.ids().length);
    const now = await Promise.all([ann, bob].map(a => a.purses.until(() => a.purses.ids().find(x => x !== id))));
    expect(now[0]).toBe(now[1]!);
    next = now[0]!;
    await Promise.all([ann, bob].map(a => leftIs(a, 200_000, next)));
    expect((await bob.purses.view(next)).members.map(x => x.name)).toEqual(['Ann', 'Bob']);
    expect(() => cat.party!.purseWallet(next)).toThrow('not a member');
    await expect(cat.purses.pay(id, cat.payTo(), m(1_000), 'x')).rejects.toThrow('not a member');
  });

  test('money that comes back to the former purse goes on to the new one by itself, also after a restart', async () => {
    expect((await cat.party!.transfer(ann.party!.purseWallet(id).address, 5_000, CUR)).error ?? '').toBe('');
    await Promise.all([ann, bob].map(a => leftIs(a, 205_000, next)));
    ann = await again(ann, 'ann');
    expect((await cat.party!.transfer(bob.party!.purseWallet(id).address, 7_000, CUR)).error ?? '').toBe('');
    await Promise.all([ann, bob].map(a => leftIs(a, 212_000, next)));
    await Promise.all([ann, bob].map(a => leftIs(a, 0)));
  });

  test('the one who leads stops right after the decision: on return the share is paid and the rest moves', async () => {
    const all = ann.purses.balance(next, CUR), before = own(bob), share = Math.floor(all / 2);
    const wallet = ann.party!.purseWallet(next);
    wallet.send = async () => { throw new Error('the power went out'); };
    const removing = ann.purses.remove(next, bob.did).then(() => 'done', e => (e as Error).message);
    await yes(bob, 'Bob leaves with');
    expect(await removing).toBe('the power went out');
    expect(own(bob)).toBe(before);
    ann = await again(ann, 'ann');
    await bob.party!.wallet.waitBalance(CUR, before + share);
    const last = await ann.purses.until(() => ann.purses.ids()[0]);
    await leftIs(ann, all - share, last);
  });
});
