// Сквозные сценарии сферы «групповые туры» (ADR 0088, профиль tours/v0): тур в каталоге, запись — своя сделка
// туриста с гидом, группа сети с порогом: в момент решения сеть считает допущенные гидом оплаты. Набралась — оплата
// гиду по явке встречей, не пришедшему — назад к концу; не набралась — всем назад само; отказ до решения освобождает
// место; полная группа — котировки нет; отмена гидом — всем назад.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { proximityPair } from '../../aox-core/src/index.ts';
import type { Agent, Hit } from '../../aox-agent/src/index.ts';
import { quoteTrip, bookTrip, cancelBooking, arrive, moveBooking, onTurnedAway } from '../../aox-agent/examples/tours/tour.ts';
import { Guide, type TripSpec } from '../../aox-node/examples/tours/guide-service.ts';
import { startToursWorld, CUR, type ToursWorld } from '../src/tours-world.ts';
import { seal, selectDisclosures, type Json } from '../../aox-core/src/index.ts';
import { PROFILE, tourPlan } from '../../aox-agent/examples/tours/profile.ts';

let w: ToursWorld, guide: Guide, anna: Agent, boris: Agent, vera: Agent, gleb: Agent, dina: Agent;
const PRICE = 30_000, FUNDS = 100_000, FEE = 5_000, RENT = 2_000, MASK = ['маска с трубкой'];
const spec = (code: string, x: Partial<TripSpec>): TripSpec => ({ code, title: 'Каяки среди скал залива', place: 'Krabi', starts_in_ms: 50_000, duration_ms: 15_000, decide_before_ms: 15_000,
  price: { amount: PRICE, currency: CUR }, min: 3, max: 5, ...x });
const bal = (a: Agent) => a.party!.wallet.balance(CUR);
async function hit(code: string): Promise<Hit> {
  const { hits } = await anna.searchEverywhere({ schema: 'tours', type: 'tour.trip', filters: [{ path: 'place', op: 'eq', value: 'Krabi' }] });
  return hits.find(h => (h.record.body as { code: string }).code === code)!;
}
const book = async (a: Agent, code: string, gear?: string[], rent?: string[]) => bookTrip(a, await quoteTrip(a, await hit(code)), { chain: w.chain, gear, rent });
const settle = (...as: Agent[]) => Promise.all(as.map(a => a.party!.idle()));

beforeAll(async () => {
  w = await startToursWorld({ dir: new URL('../.test-data/tours/', import.meta.url).pathname });
  guide = await w.addGuide('Krabi Kayak Tours');
  anna = await w.addTourist('Анна', FUNDS); boris = await w.addTourist('Борис', FUNDS); vera = await w.addTourist('Вера', FUNDS); gleb = await w.addTourist('Глеб', FUNDS);
  dina = await w.addTourist('Дина', FUNDS, '2012-03-01');
}, 300_000);
afterAll(() => { w?.stop(); });

describe('групповые туры', () => {
  test('группа набралась: явка — оплата гиду; не пришла, поздний отказ, не взят без снаряжения — неустойка гиду, остальное назад', async () => {
    await guide.addTrip(spec('KRB-ISL', { no_show: FEE, gear: MASK, rent: [{ item: MASK[0]!, price: RENT, stock: 2 }] }), w.indexer.ix.did);
    const g0 = guide.node.party!.wallet.balance(CUR);
    // маски напрокат — две: Анна и Вера взяли, Борису не хватило — берёт свою
    const [a, v] = [await book(anna, 'KRB-ISL', [], MASK), await book(vera, 'KRB-ISL', [], MASK)];
    await expect(book(boris, 'KRB-ISL', [], MASK)).rejects.toThrow('больше нет');
    const [b, gl] = [await book(boris, 'KRB-ISL', MASK), await book(gleb, 'KRB-ISL', MASK)];
    expect(guide.rentals('KRB-ISL')).toEqual({ [MASK[0]!]: 2 });
    // перезапуск службы гида: туры и обещанный прокат — из файла узла
    const again = new Guide(guide.node, guide.opts);
    expect(again.trips.get('KRB-ISL')?.group).toBe(guide.trips.get('KRB-ISL')!.group);
    expect(again.rentals('KRB-ISL')).toEqual({ [MASK[0]!]: 2 });
    for (const x of [a, b, v, gl]) expect(await x.outcome).toEqual({ result: 'reached', count: 4 });
    // Глеб передумал после решения: неустойка гиду, остальное назад сразу, не дожидаясь конца тура
    expect((await cancelBooking(gleb, gl.id)).ok).toBe(true);
    await gleb.party!.wallet.waitBalance(CUR, FUNDS - FEE);
    // Борис пришёл без маски, а подтвердил, что возьмёт свою: гид не взял — неустойка гиду, остальное назад сразу
    const told = new Promise<string[]>(r => onTurnedAway(boris, b.id, r));
    expect((await guide.turnAway(b.id, MASK)).ok).toBe(true);
    expect(await told).toEqual(MASK);
    await boris.party!.wallet.waitBalance(CUR, FUNDS - FEE);
    await expect(guide.turnAway(a.id, MASK)).rejects.toThrow('своё снаряжение');
    const [door, phone] = proximityPair();
    const [r] = await Promise.all([guide.checkIn(a.id, door), arrive(anna, a.id, phone)]);
    expect(r.ok).toBe(true);
    // Вера не пришла: к концу тура неустойка — гиду, остальное вернулось ей само
    await vera.party!.wallet.waitBalance(CUR, FUNDS - FEE);
    await guide.node.party!.wallet.waitBalance(CUR, g0 + PRICE + 3 * FEE + RENT);
    await settle(anna, boris, vera, gleb);
    // прокат Анны — гиду (пришла), Веры — назад вместе с ценой (не пришла)
    expect([bal(anna), bal(boris), bal(vera), bal(gleb)]).toEqual([FUNDS - PRICE - RENT, FUNDS - FEE, FUNDS - FEE, FUNDS - FEE]);
    expect(guide.node.party!.wallet.balance(CUR)).toBe(g0 + PRICE + 3 * FEE + RENT);
  });

  test('тур 18+ со снаряжением: младше — не записать, без согласия на список — не записать; не набралась — всем назад', async () => {
    const GEAR = ['фонарик', 'обувь для мокрых камней'];
    await guide.addTrip(spec('KRB-NIGHT', { title: 'Ночной планктон', starts_in_ms: 40_000, requires: ['age_over_18'], gear: GEAR }), w.indexer.ix.did);
    const v0 = bal(vera), gl0 = bal(gleb);
    // Дине 14: паспорт показывает только age_over_18 = false — агент не предлагает, гид тоже не принял бы
    await expect(book(dina, 'KRB-NIGHT', GEAR)).rejects.toThrow('age_over_18');
    await expect(book(gleb, 'KRB-NIGHT')).rejects.toThrow('снаряжения');
    // в обход своего агента: гид сам вскрывает паспорт и отказывает
    const c = await quoteTrip(dina, await hit('KRB-NIGHT')), t = c.terms, cred = dina.credentialState()!;
    const res = await dina.deals.propose({ profile: PROFILE, roles: { tourist: dina.did, guide: c.guide }, quotes: [c.quote], urls: { [c.guide]: c.url },
      terms: { trip: t.trip.code, gear_ack: GEAR, tourist_credential: await seal({ credential: cred.credential, disclosures: selectDisclosures(cred.disclosures!, ['age_over_18']) } as unknown as Json, [c.guide]),
        payment: { mode: 'chain-escrow', chain: w.chain.did, chain_url: w.chain.url, currency: CUR, plan: tourPlan({ group: t.group, end_at: t.trip.ends_at, no_show: false }),
          keys: { tourist: dina.dealKey('x'), guide: t.deal_key }, pay_to: { tourist: dina.payTo(), guide: t.pay_to } } } as unknown as Json });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.refusals.map(r => r.reason).join()).toContain('age_over_18');
    const [g, v] = [await book(gleb, 'KRB-NIGHT', GEAR), await book(vera, 'KRB-NIGHT', GEAR)];
    for (const x of [g, v]) expect(await x.outcome).toEqual({ result: 'refunded', reason: 'группа не набралась: 2 из 3' });
    await gleb.party!.wallet.waitBalance(CUR, gl0); await vera.party!.wallet.waitBalance(CUR, v0);
  });

  test('перенос в другую группу: сначала допуск в новую, потом отказ от старой — без потерь', async () => {
    await guide.addTrip(spec('KRB-SUN-1', { title: 'Закат на лонгтейле', no_show: FEE, min: 1, max: 4, starts_in_ms: 45_000, decide_before_ms: 15_000 }), w.indexer.ix.did);
    await guide.addTrip(spec('KRB-SUN-2', { title: 'Закат на лонгтейле', no_show: FEE, min: 1, max: 4, starts_in_ms: 50_000, decide_before_ms: 15_000 }), w.indexer.ix.did);
    const b0 = bal(boris);
    const old = await book(boris, 'KRB-SUN-1');
    await old.joined;
    const next = await moveBooking(boris, old, await quoteTrip(boris, await hit('KRB-SUN-2')), { chain: w.chain });
    expect(await old.outcome).toEqual({ result: 'refunded', reason: 'отказ до решения' });
    expect(await next.outcome).toEqual({ result: 'reached', count: 1 });
    await boris.party!.wallet.waitBalance(CUR, b0 - PRICE);
    // в старой группе Бориса нет: она не набралась
    await guide.node.party!.idle();
    expect(guide.trips.get('KRB-SUN-1')!.outcome).toBe('failed');
  });

  test('полная группа — котировки нет; отказ до решения — назад и место свободно; отмена гидом — всем назад', async () => {
    await guide.addTrip(spec('KRB-CAVE', { title: 'Пещеры на лодке', no_show: FEE, min: 2, max: 2, starts_in_ms: 60_000, decide_before_ms: 20_000 }), w.indexer.ix.did);
    const a0 = bal(anna), gl1 = bal(gleb), b1 = bal(boris);
    const a = await book(anna, 'KRB-CAVE'), b = await book(boris, 'KRB-CAVE');
    await settle(anna, boris); await guide.node.party!.idle();
    await expect(quoteTrip(gleb, await hit('KRB-CAVE'))).rejects.toThrow('мест');
    expect((await cancelBooking(boris, b.id)).ok).toBe(true);
    expect(await b.outcome).toEqual({ result: 'refunded', reason: 'отказ до решения' });
    await guide.node.party!.idle();
    const g = await book(gleb, 'KRB-CAVE');
    for (const x of [a, g]) expect(await x.outcome).toEqual({ result: 'reached', count: 2 });
    // гид отменил после решения, до встречи — всем всё назад, без неустойки
    expect(await guide.cancelTrip('KRB-CAVE')).toBe(3);
    await anna.party!.wallet.waitBalance(CUR, a0); await gleb.party!.wallet.waitBalance(CUR, gl1);
    await boris.party!.wallet.waitBalance(CUR, b1);
  });
});
