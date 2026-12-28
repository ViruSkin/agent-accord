// Secret ballot (spec 12 §Secret ballot, ADR 0100): the organizer opens a ballot, people with passports
// vote through their agents; the vote is secret, one passport — one vote; the result is a network event at the deadline.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { startMediaWorld, type MediaWorld } from '../src/media-world.ts';

let w: MediaWorld;
beforeAll(async () => { w = await startMediaWorld({ dir: new URL('../.test-data/vote/', import.meta.url).pathname }); }, 240_000);
afterAll(() => w?.stop());

describe('secret ballot', () => {
  test('residents vote, a repeated vote is not accepted, the result arrives at the deadline', async () => {
    const [olga, petr, rita] = await Promise.all(['Olga', 'Petr', 'Rita'].map(n => w.person(n, 0, { passport: true })));
    const closeAt = Date.now() + 40_000;
    const id = await olga.openBallot({ title: 'Yard renovation: what comes first?', options: ['lighting', 'benches', 'flower beds'], closeAt });
    const closed = new Promise<{ tally: number[] }>(r => { const off = petr.onBallotClosed(e => { if (e.ballot === id) { off(); r(e); } }); });
    expect((await olga.vote(id, 0)).error).toBe(null);
    expect((await petr.vote(id, 0)).error).toBe(null);
    expect((await rita.vote(id, 2)).error).toBe(null);
    expect((await rita.vote(id, 1)).error).toContain('already voted');
    expect(await rita.ballot(id)).toMatchObject({ tally: [2, 0, 1], voted: 3, closed: false });
    expect((await closed).tally).toEqual([2, 0, 1]);                 // without new operations — a one-shot trigger of the deadline
    expect((await olga.ballot(id))!.closed).toBe(true);
  });
});
