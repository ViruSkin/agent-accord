// The common house (ADR 0130): owners with different shares, a board for small expenses, the assembly for large ones. The right the
// assembly gives is for one contractor, one sum, once; the works are paid by stages; a flat changes its owner.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(25_000);
import { serveParticipant, type HashId } from '../../accord-core/src/index.ts';
import { shutdownZk } from '../../accord-chain/src/index.ts';
import type { Agent, PurseQuestion } from '../../accord-agent/src/index.ts';
import type { Contractor, Estimate } from '../../accord-node/examples/works/contractor-service.ts';
import { quoteWorks, orderWorks, acceptStage, reported } from '../../accord-agent/examples/works/order.ts';
import { houseCharter, proposeWork, flatSold, dues, owing } from '../../accord-agent/examples/house/house.ts';
import { startWorksWorld, CUR, type WorksWorld } from '../src/works-world.ts';

const m = (amount: number) => ({ amount, currency: CUR }), near = { lat_e6: 7_892_000, lon_e6: 98_302_000 };
const roof: Estimate = ({ trade }) => trade === 'tiling' ? [{ title: 'Old covering off', price: m(100_000), days: 1 }, { title: 'New covering', price: m(200_000), days: 1 }] : null;
let w: WorksWorld, ann: Agent, bob: Agent, cat: Agent, dan: Agent, firm: Contractor, other: Contractor, id: string, order: HashId;
const servers = new Map<string, ReturnType<typeof serveParticipant>>();
const person = (a: Agent, name: string) => ({ name, did: a.did, url: `http://127.0.0.1:${servers.get(a.did)!.port}` });
const question = (a: Agent, text: string) => a.purses.until(() => a.purses.questions().find(q => q.title.includes(text))) as Promise<PurseQuestion>;
const answer = async (a: Agent, text: string, ok = true) => { const q = await question(a, text); await a.purses.answer(q.id, ok); return q; };
const decided = (a: Agent, motion: string) => a.purses.until(() => { const x = a.purses.motions(id).find(y => y.id === motion); return x && x.state !== 'open' && a.purses.questions().every(q => q.id !== `motion:${motion}`) ? x.state : undefined; });
const purseIs = (a: Agent, v: number) => a.party!.purseWallet(id).waitUntil(() => a.purses.balance(id, CUR) === v);
const quote = (c: Contractor) => quoteWorks(ann, { author: c.did, url: c.node.config().public_url! }, { trade: 'tiling', job: 'Repair the roof of the building', arbiters: w.arbiters });
const pay = async (c: Contractor) => orderWorks(ann, await quote(c), { chain: w.chain, onBehalf: { purse: id, title: 'the roof' } });

beforeAll(async () => {
  w = await startWorksWorld({ dir: new URL('../.test-data/house/', import.meta.url).pathname, timing: { day_ms: 60_000, grace_ms: 60_000, accept_ms: 60_000 } });
  const service = [{ trade: 'tiling' as const, title: 'Roofs', price_from: m(50_000), location: near, radius_m: 15_000, remote: false }];
  [firm, other] = await Promise.all([w.addContractor('Good Roofs', { kind: 'company', estimate: roof, services: service }), w.addContractor('Cousin Roofs', { kind: 'company', estimate: roof, services: service })]);
  [ann, bob, cat, dan] = await Promise.all(['ann', 'bob', 'cat', 'dan'].map(n => w.addClient(n, 500_000))) as [Agent, Agent, Agent, Agent];
  await w.acceptPassports();
  await Promise.all([ann, bob, cat, dan].map(a => a.enrollPassport()));
  for (const a of [ann, bob, cat, dan]) { const s = serveParticipant({ keys: a.keys, handlers: a.purses.handlers(), log: a.log, port: 0, hostname: '127.0.0.1' }); servers.set(a.did, s); a.purses.online(`http://127.0.0.1:${s.port}`); }
}, 90_000);
afterAll(async () => { for (const s of servers.values()) s.stop(true); w?.stop(); await shutdownZk(); });

describe('the common house', () => {
  test('owners agree on the charter and pay by their shares', async () => {
    const c = houseCharter({ name: 'Seaview 12', board: [ann.did], small: m(10_000), flats: [{ owner: person(ann, 'Ann'), share: 30 }, { owner: person(bob, 'Bob'), share: 45 }, { owner: person(cat, 'Cat'), share: 25 }] });
    ann.purses.propose(c);
    await Promise.all([bob, cat].map(a => answer(a, 'invites you')));
    [id] = await Promise.all([ann, bob, cat].map(a => a.purses.until(() => a.purses.ids()[0]))) as [string];
    const due = dues(ann.purses.charter(id), 300_000);
    expect(Object.values(due)).toEqual([90_000, 135_000, 75_000]);
    for (const a of [ann, bob]) expect((await a.purses.put(id, m(due[a.did]!), 'the roof')).error ?? '').toBe('');
    await purseIs(ann, 225_000);
    await ann.purses.until(() => (ann.purses as any).s.purses[id].entries.filter((e: { kind: string }) => e.kind === 'put').length === 2);
    expect(owing(await ann.purses.view(id), ann.purses.charter(id), 300_000, 'the roof')).toEqual({ Cat: 75_000 });
    expect((await cat.purses.put(id, m(75_000), 'the roof')).error ?? '').toBe('');
    await Promise.all([ann, bob, cat].map(a => purseIs(a, 300_000)));
  });

  test('the board cannot pay for a large work by itself; a motion without enough votes changes nothing', async () => {
    await expect(pay(firm)).rejects.toThrow(/no rule/);
    const no = await proposeWork(ann.purses, id, { title: 'A fountain', contractor: other.did, max: m(300_000) });
    const q = await answer(bob, 'A fountain', false);
    expect(JSON.stringify(q.details)).toContain('only once');
    await answer(cat, 'A fountain', false);
    expect(await decided(ann, no)).toBe('rejected');
    expect(ann.purses.charter(id).rules.length).toBe(1);
  });

  test('the owners choose a contractor; the money goes only there, once, and by stages', async () => {
    const yes = await proposeWork(ann.purses, id, { title: 'The roof: Good Roofs', contractor: firm.did, max: m(300_000) });
    await answer(cat, 'Good Roofs');                                          // 30 + 25 of 100: more than a half without Bob
    for (const a of [ann, bob, cat]) expect(await decided(a, yes)).toBe('adopted');
    for (const a of [ann, bob, cat]) await a.purses.until(() => a.purses.charter(id).rules.length === 2 || undefined);
    await expect(pay(other)).rejects.toThrow(/no rule/);
    // the check of Ann's own agent is switched off: the others' agents still see that the agreement is not with the one chosen
    const rule = ann.purses.charter(id).rules[1]!, saved = (ann.purses as any).s.purses[id].charter.rules[1];
    delete saved.only;
    await expect(pay(other)).rejects.toThrow(/another party/);
    saved.only = rule.only ?? firm.did;
    order = await pay(firm);                                                  // Cat was for it: the agent compares the agreement and votes by itself
    expect(cat.purses.questions()).toEqual([]);
    await Promise.all([ann, bob, cat].map(a => purseIs(a, 0)));
    const p = firm.node.party!;
    if (!p.deal(order)?.lines.some(l => l?.funder === 'contractor')) await new Promise<void>(r => { const off = p.on(e => { if (e.escrow === order && e.kind === 'deposit') { off(); r(); } }); });
    await p.idle();                                                          // the contractor has seen the payment and put up its own deposit
    const before = firm.node.party!.wallet.balance(CUR);
    firm.stageAct(order, 0, { summary: 'done', photos: [] });
    expect((await firm.report(order, 0)).ok).toBe(true);
    await ann.party!.wallet.waitUntil(() => reported(ann, order, 0) !== null);
    await acceptStage(ann, order, 0);
    await firm.node.party!.wallet.waitUntil(() => firm.node.party!.wallet.balance(CUR) >= before + 100_000);
  });

  test('a flat is sold: the new owner has the vote and the share; the money moves to a purse the former one cannot see', async () => {
    expect((await bob.purses.put(id, m(100_000), 'the elevator')).error ?? '').toBe('');
    await purseIs(ann, 100_000);
    const before = id;
    flatSold(ann.purses, id, cat.did, person(dan, 'Dan'));
    await answer(dan, 'invites you');
    await answer(bob, 'proposes');
    id = await dan.purses.until(() => dan.purses.ids()[0]) as string;
    expect(id).not.toBe(before);
    await cat.purses.until(() => !cat.purses.ids().length);
    for (const a of [ann, bob]) await a.purses.until(() => a.purses.ids().includes(id) && a.purses.ids().length === 1);
    await Promise.all([ann, bob, dan].map(a => purseIs(a, 100_000)));
    expect(cat.party!.purseWallet(before).balances()).toEqual({});
    // the contractor gives the second stage back: the refund comes to the former purse and goes on to the new one
    expect((await firm.node.fact(order, 'stop', { reason: 'no material' })).ok).toBe(true);
    await Promise.all([ann, bob, dan].map(a => purseIs(a, 300_000)));
    await expect(pay(firm)).rejects.toThrow(/no rule/);                       // the right to pay for the roof was used: it has not come back
    const c = dan.purses.charter(id);
    expect(c.members.map(x => x.name).sort()).toEqual(['Ann', 'Bob', 'Dan']);
    expect((c.change as { weights: Record<string, number> }).weights[dan.did]).toBe(25);
    const mo = await dan.purses.motion(id, { title: 'Quiet hours after ten' });
    await answer(bob, 'Quiet hours');                                         // ann may have used up her operations of this minute
    expect(await decided(dan, mo)).toBe('adopted');
  });
});
