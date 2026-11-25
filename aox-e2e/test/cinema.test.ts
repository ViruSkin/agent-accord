// Сквозные сценарии «кино» (tickets/v0, ADR 0016): билеты на компанию и подарок другу (передача в сети), вход по коду
// владельца, лимит в одни руки по якорю паспорта, именные билеты, возврат в кассу, отмена сеанса, выплата в начале сеанса.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import type { HashId } from '../../aox-core/src/index.ts';
import type { Party, DealEvent } from '../../aox-chain/src/index.ts';
import type { Agent } from '../../aox-agent/src/index.ts';
import { quoteTickets, buyTickets, fetchTickets, tickets, returnTickets } from '../../aox-agent/examples/cinema/tickets.ts';
import type { CinemaFile } from '../../aox-node/examples/cinema/cinema-service.ts';
import { startCinemaWorld, type CinemaWorld } from '../src/cinema-world.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let w: CinemaWorld;
let anna: Agent, boris: Agent, vera: Agent;
beforeAll(async () => {
  w = await startCinemaWorld({ dir: new URL('../.test-data/cinema/', import.meta.url).pathname });
  [anna, boris, vera] = [await w.viewer('Анна', '4500 000001', 2_000_000), await w.viewer('Борис', '4500 000002', 500_000), await w.viewer('Вера', '4500 000003', 0)];
}, 180_000);
afterAll(() => w?.stop());

const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const isFact = (id: string, ev: string) => (e: DealEvent) => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === ev;
const factOr = (p: Party, id: string, ev: string) => p.deal(id)?.facts.some(f => f.event === ev) ? Promise.resolve() : when(p, isFact(id, ev)).then(() => {});
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
async function balanceIs(p: Party, value: number, ms = 20_000) {
  await Promise.race([p.wallet.waitUntil(() => p.wallet.balance('RUB') === value), sleep(ms)]);
  expect(p.wallet.balance('RUB')).toBe(value);
}
const quiet = (...ps: Party[]) => Promise.all(ps.map(p => p.idle()));
const rules = (r: Partial<CinemaFile['sessions'][number]['rules']> = {}): CinemaFile['sessions'][number]['rules'] => ({ transfers: 1, per_person: 4, settle: 'after_start', return_before_min: 10, return_fee_pct: 10, ...r });
let n = 0;
/** Новый сеанс через startsIn «минут» мира (секунд) и находка по нему, как из поиска. */
async function session(startsIn: number, r: Partial<CinemaFile['sessions'][number]['rules']> = {}, price = 45_000) {
  const id = `t${++n}`;
  await w.cinema.addSession({ id, film: 'f-comedy', hall: 'h1', starts_in_min: startsIn, price: { amount: price, currency: 'RUB' }, rules: rules(r) }, w.eventsIndexer.ix.did);
  const { hits } = await anna.searchEverywhere({ schema: 'events', type: 'event.session', filters: [{ path: 'code', op: 'eq', value: id }] });
  if (!hits[0]) throw new Error('сеанса нет в поиске');
  return hits[0];
}
async function buy(a: Agent, hit: Awaited<ReturnType<typeof session>>, count: number) {
  const q = await quoteTickets(a, hit, { count });
  const id = await buyTickets(a, q, { chain: w.chain });
  await factOr(a.party!, id, 'issued');
  expect(await fetchTickets(a, id)).toBe(count);
  return { id, q };
}
const cinemaP = () => w.cinemaOrg.node.party!;

describe('кино', () => {
  test('сеансы в поиске; билеты на компанию — каждый на свой ключ, зарегистрированы в сети', async () => {
    const { hits } = await anna.searchEverywhere({ schema: 'events', type: 'event.session', filters: [{ path: 'kind', op: 'eq', value: 'cinema' }] });
    expect(hits.map(h => (h.record.body as { title: string }).title)).toContain('Комедия выходного дня');
    const hit = await session(600);
    const { q } = await buy(anna, hit, 3);
    expect(q.terms.seats).toHaveLength(3);
    const mine = tickets(anna).filter(t => (t.disclosures.find(d => d.name === 'starts_at')?.value) === q.terms.session.starts_at);
    expect(mine).toHaveLength(3);
    for (const t of mine) expect(await anna.documentHolder(t.document.id)).toBe(t.document.holder);
  });

  test('подарить другу: передача в сети; друг дальше передать не может; вход по коду; второй раз не пройти', async () => {
    const hit = await session(600);
    const { q } = await buy(anna, hit, 2);
    const t = tickets(anna).find(x => x.disclosures.some(d => d.name === 'starts_at' && d.value === q.terms.session.starts_at))!;
    const key = boris.holderKey(`gift:${t.document.id}`);
    const pkg = await anna.giveDocument(t.document.id, key);
    await boris.acceptDocument(pkg);
    expect(anna.documents.get(t.document.id)).toBeNull();
    // лимит передач — 1: Борис уже не может передать Вере (так перепродать по цепочке нельзя)
    await expect(boris.giveDocument(t.document.id, vera.holderKey('x'))).rejects.toThrow(/дальше нельзя/);
    // на входе — код Бориса; Анна по этому билету уже не пройдёт, повтор кода не пройдёт
    const r = await w.cinema.admit(await boris.holderCode(t.document.id));
    expect(r.ok && r.ticket.title).toBe('Комедия выходного дня');
    const again = await w.cinema.admit(await boris.holderCode(t.document.id));
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error).toContain('уже прошли');
  });

  test('в одни руки — не больше лимита; второй аккаунт того же человека не помогает (якорь паспорта)', async () => {
    const hit = await session(600, { per_person: 4 });
    await buy(anna, hit, 3);
    await expect(quoteTickets(anna, hit, { count: 2 })).rejects.toThrow(/не больше 4/);
    const anna2 = await w.viewer('Анна-2', '4500 000001', 0);                 // тот же документ — тот же якорь
    await expect(quoteTickets(anna2, hit, { count: 2 })).rejects.toThrow(/не больше 4/);
    expect((await quoteTickets(anna2, hit, { count: 1 })).terms.seats).toHaveLength(1);
  });

  test('именной билет: передать нельзя; деньги кинотеатру — сразу при выдаче', async () => {
    const hit = await session(600, { transfers: 0, per_person: 1, settle: 'on_issue' }, 120_000);
    await quiet(boris.party!, cinemaP());
    const b0 = w.bal(boris.party), c0 = w.bal(cinemaP());
    const { id } = await buy(boris, hit, 1);
    await closed(boris.party!, id);
    await balanceIs(cinemaP(), c0 + 120_000);
    await balanceIs(boris.party!, b0 - 120_000);
    const t = tickets(boris).at(-1)!;
    expect(t.document.transfers).toBe(0);
    await expect(boris.giveDocument(t.document.id, vera.holderKey('y'))).rejects.toThrow(/не передаваемый/);
    expect((await w.cinema.admit(await boris.holderCode(t.document.id))).ok).toBe(true);
  });

  test('сдать в кассу до срока: билеты аннулированы, назад — всё, кроме удержания; переданный билет так не сдать', async () => {
    const hit = await session(600);
    await quiet(anna.party!, cinemaP());
    const a0 = w.bal(anna.party), c0 = w.bal(cinemaP());
    const { id, q } = await buy(anna, hit, 2);
    const done = closed(anna.party!, id);
    expect((await returnTickets(anna, id)).ok).toBe(true);
    await done;
    await balanceIs(anna.party!, a0 - 9_000);                          // удержание 10% от 900 ₽
    await balanceIs(cinemaP(), c0 + 9_000);
    const t = tickets(anna).find(x => x.disclosures.some(d => d.name === 'starts_at' && d.value === q.terms.session.starts_at))!;
    expect((await w.cinema.admit(await anna.holderCode(t.document.id))).ok).toBe(false);
    // покупка, где один билет уже подарен: вернуть нельзя
    const second = await buy(anna, hit, 2);
    const t2 = tickets(anna).find(x => x.document.holder === second.q.terms.holders[0])!;
    await boris.acceptDocument(await anna.giveDocument(t2.document.id, boris.holderKey('gift2')));
    const refused = when(anna.party!, isFact(second.id, 'return_refused'));
    await returnTickets(anna, second.id);
    await refused;
  });

  test('сеанс отменили — деньги назад; сеанс начался — деньги кинотеатру', async () => {
    const hitA = await session(600), hitB = await session(25);
    await quiet(anna.party!, cinemaP());
    const a0 = w.bal(anna.party), c0 = w.bal(cinemaP());
    const a = await buy(anna, hitA, 2);
    const b = await buy(anna, hitB, 1);
    const ca = closed(anna.party!, a.id);
    expect(await w.cinema.cancelSession(a.q.terms.session.id)).toBe(1);
    await ca;
    await closed(anna.party!, b.id);                                   // начало сеанса — разовый триггер сети
    await balanceIs(cinemaP(), c0 + 45_000);
    await balanceIs(anna.party!, a0 - 45_000);
  });
});
