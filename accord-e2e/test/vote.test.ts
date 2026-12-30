// Secret ballot (spec 12 §Secret ballot, ADR 0100): the organizer opens a ballot, people with passports
// vote through their agents; the vote is secret, one person — one vote; the result is a network event at the deadline.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { Agent } from '../../accord-agent/src/index.ts';
import { startMediaWorld, type MediaWorld } from '../src/media-world.ts';

let w: MediaWorld;
beforeAll(async () => { w = await startMediaWorld({ dir: new URL('../.test-data/vote/', import.meta.url).pathname }); }, 240_000);
afterAll(() => w?.stop());

describe('secret ballot', () => {
  test('residents vote, a repeated vote is not accepted, the result arrives at the deadline', async () => {
    const [olga, petr, rita] = await Promise.all(['Olga', 'Petr', 'Rita'].map(n => w.person(n, 0, { passport: true })));
    await Promise.all([olga, petr, rita].map(p => p.enrollPassport()));          // the roll of voters is closed when the ballot is opened
    const closeAt = Date.now() + 40_000;
    const id = await olga.openBallot({ title: 'Yard renovation: what comes first?', options: ['lighting', 'benches', 'flower beds'], closeAt });
    const closed = new Promise<{ tally: number[] }>(r => { const off = petr.onBallotClosed(e => { if (e.ballot === id) { off(); r(e); } }); });
    expect((await olga.vote(id, 0)).error).toBe(null);
    expect((await petr.vote(id, 0)).error).toBe(null);
    expect((await rita.vote(id, 2)).error).toBe(null);
    expect((await rita.vote(id, 1)).error).toContain('already voted');
    // Rita has got another passport by the same document for another key: the network knows it is one person
    const rita2 = await w.person('Rita-2', 0, { passport: true, document: 'person-Rita' });
    await expect(rita2.vote(id, 1)).rejects.toThrow('was not on the network');
    expect(await rita.ballot(id)).toMatchObject({ tally: [2, 0, 1], voted: 3, closed: false });
    expect((await closed).tally).toEqual([2, 0, 1]);                 // without new operations — a one-shot trigger of the deadline
    expect((await olga.ballot(id))!.closed).toBe(true);
  });

  test('a ballot for a circle with hidden votes: the organizer checks the passports, the agents reveal by themselves, also one that was off at the deadline', async () => {
    const [org, ann, bob, eve] = await Promise.all(['Org', 'Ann', 'Bob', 'Eve'].map(n => w.person(n, 0, { passport: true })));
    org.addAccreditor(w.accreditor.did, w.accreditorUrl);
    const cards = await Promise.all([org, ann, bob].map(p => p.voterCard(['name'])));
    expect(cards[1]!.disclosures.map(d => d.name)).toEqual(['name']);
    const fits = (c: Record<string, unknown>) => ['Org', 'Ann', 'Bob'].includes(c.name as string), q = { title: 'Close the yard for cars?', options: ['yes', 'no'], revealMs: 60_000 };
    await expect(org.openBallot({ ...q, closeAt: Date.now() + 40_000, circle: { cards: [...cards, await eve.voterCard(['name'])], fits } })).rejects.toThrow('not of this circle');
    const id = await org.openBallot({ ...q, closeAt: Date.now() + 40_000, circle: { cards, fits } });
    for (const [p, c] of [[org, 0], [ann, 1], [bob, 0]] as const) expect((await p.vote(id, c)).error).toBe(null);
    expect((await ann.vote(id, 0)).error).toContain('already voted');
    await expect(eve.vote(id, 0)).rejects.toThrow('not in the circle');
    expect(await eve.ballot(id)).toMatchObject({ tally: [0, 0], voted: 3, hidden: true, unrevealed: 3, circle: 3, closed: false });
    const over = new Promise<{ tally: number[]; unrevealed: number }>(r => { const off = org.onBallotClosed(e => { if (e.ballot === id) { off(); r(e); } }); });
    // Bob's agent is off when the revealing begins
    const revealing = new Promise<void>(r => { const off = org.party!.client.on(e => { if (e.kind === 'ballot' && e.ballot === id && e.state === 'reveal') { off(); r(); } }) as unknown as () => void; });
    const dir = bob.dir; bob.close();
    await revealing;
    const again = await Agent.open(dir); await again.connectChain(w.chain);
    expect(await over).toMatchObject({ tally: [2, 1], unrevealed: 0 });
    again.close();
  });
});
