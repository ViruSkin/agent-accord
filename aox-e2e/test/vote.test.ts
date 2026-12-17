// Тайное голосование (spec 12 §Тайное голосование, ADR 0100): организатор открывает голосование, люди с паспортом
// голосуют через своих агентов; голос тайный, один паспорт — один голос; итог — событием сети в момент срока.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { startMediaWorld, type MediaWorld } from '../src/media-world.ts';

let w: MediaWorld;
beforeAll(async () => { w = await startMediaWorld({ dir: new URL('../.test-data/vote/', import.meta.url).pathname }); }, 240_000);
afterAll(() => w?.stop());

describe('тайное голосование', () => {
  test('жители голосуют, повторный голос — нет, итог приходит в момент срока', async () => {
    const [olga, petr, rita] = await Promise.all(['Ольга', 'Пётр', 'Рита'].map(n => w.person(n, 0, { passport: true })));
    const closeAt = Date.now() + 40_000;
    const id = await olga.openBallot({ title: 'Ремонт двора: что первым?', options: ['освещение', 'скамейки', 'клумбы'], closeAt });
    const closed = new Promise<{ tally: number[] }>(r => { const off = petr.onBallotClosed(e => { if (e.ballot === id) { off(); r(e); } }); });
    expect((await olga.vote(id, 0)).error).toBe(null);
    expect((await petr.vote(id, 0)).error).toBe(null);
    expect((await rita.vote(id, 2)).error).toBe(null);
    expect((await rita.vote(id, 1)).error).toContain('уже голосовал');
    expect(await rita.ballot(id)).toMatchObject({ tally: [2, 0, 1], voted: 3, closed: false });
    expect((await closed).tally).toEqual([2, 0, 1]);                 // без новых операций — разовый триггер срока
    expect((await olga.ballot(id))!.closed).toBe(true);
  });
});
