// Сквозные сценарии «доска объявлений» (board/v0, ADR 0018): человек размещает объявление из своего шлюза (залог
// площадке), площадка принимает по своим правилам (лимит по якорю паспорта, дубли объекта), покупатель — другой человек —
// покупает безопасно (эскроу до встречи, передача — встречей телефонов по ближнему каналу) или напрямую. Своих узлов у людей нет.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, principalsOf, type HashId, type Json } from '../../accord-core/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import { complain, bondEvidence } from '../../accord-agent/examples/bond/bond.ts';
import { quoteLot, placeBid, onBidOutcome, stopBidTimers, type BidOutcome } from '../../accord-agent/src/auction.ts';
import { startAuction } from '../../accord-agent/examples/board/board.ts';
import { saleFor } from '../../accord-agent/examples/board/board.ts';
import { postListing, withdrawListing, quoteListing, buyListing, handOver, mySales, disputeSale, saleEvidence } from '../../accord-agent/examples/board/board.ts';
import { SCHEMA, LISTING } from '../../accord-agent/examples/board/profile.ts';
import { HitBook } from '../../accord-gateway/src/tools.ts';
import { boardTools } from '../../accord-gateway/examples/board/board.ts';
import { startBoardWorld, type BoardWorld, type Person } from '../src/board-world.ts';

let w: BoardWorld;
beforeAll(async () => {
  w = await startBoardWorld({ dir: new URL('../.test-data/board/', import.meta.url).pathname, tune: f => { f.rules.max_active = 2; } });
}, 180_000);
afterAll(() => w?.stop());

const post = (p: Person, title: string, extra: Record<string, unknown> = {}) =>
  postListing(p.gw.agent, w.boardRef, { title, price: { amount: 150_000, currency: 'RUB' }, deals: ['safe', 'direct'], ...extra }, { chain: w.chain, publicUrl: p.url });
/** Передача на встрече: телефон продавца вызывает, телефон покупателя (answer) подтверждает. */
async function meet(seller: Agent, id: HashId, answer: (l: ReturnType<typeof proximityPair>[0]) => Promise<unknown>) {
  const [a, b] = proximityPair();
  const [r] = await Promise.all([handOver(seller, id, a), answer(b)]);
  return r;
}
const visible = async (p: Person, text: string) => (await p.gw.agent.searchEverywhere({ schema: SCHEMA, type: LISTING, text })).hits;

describe('доска объявлений', () => {
  test('объявление: с залогом площадка показывает; снял — пропало, залог вернулся', async () => {
    const ann = await w.person('Аня', 'D-100', 100_000), bob = await w.person('Боря', 'D-200', 0);
    const before = w.bal(ann.gw.agent.party);
    const r = await post(ann, 'Велосипед горный');
    expect(r.accepted).toBe(true);
    expect(w.bal(ann.gw.agent.party)).toBe(before - 1000);
    expect((await visible(bob, 'велосипед')).map(h => h.author)).toEqual([ann.gw.agent.did]);
    await withdrawListing(ann.gw.agent, w.boardRef, r.code);
    await ann.gw.agent.party!.wallet.waitUntil(() => w.bal(ann.gw.agent.party) === before);
    expect(await visible(bob, 'велосипед')).toHaveLength(0);
  });

  test('без залога площадка не принимает', async () => {
    const cat = await w.person('Катя', 'D-300', 0);
    await cat.gw.agent.publish(w.boardRef.did, SCHEMA, LISTING, { code: 'fake-1', title: 'Без залога', price: { amount: 100, currency: 'RUB' }, deals: ['direct'], deposit: 'sha256:' + '0'.repeat(64), status: 'active', until: new Date(Date.now() + 86_400_000).toISOString() } as unknown as Json);
    const receipt = await cat.gw.agent.registerAt(w.boardRef.did, cat.url, ['human', 'anchor_board']);
    expect(receipt.rejected.flatMap(x => x.errors).join(' ')).toMatch(/нет залога/);
  });

  test('лимит — на человека, а не на аккаунт: второй аккаунт с тем же документом упирается в тот же лимит', async () => {
    const one = await w.person('Дима-1', 'D-400', 100_000), two = await w.person('Дима-2', 'D-400', 100_000);
    expect((await post(one, 'Гитара')).accepted).toBe(true);
    expect((await post(two, 'Усилитель')).accepted).toBe(true);
    const third = await post(two, 'Педаль эффектов');
    expect(third.accepted).toBe(false);
    expect(third.errors.join(' ')).toMatch(/не больше 2/);
    // отказ — залог не нужен: снимаем, он возвращается
    await withdrawListing(two.gw.agent, w.boardRef, third.code);
  });

  test('якорь объекта: у одного человека — одно объявление о вещи; у разных продавцов — одна карточка', async () => {
    const eva = await w.person('Ева', 'D-500', 100_000), fil = await w.person('Филипп', 'D-600', 100_000), buyer = await w.person('Гоша', 'D-700', 0);
    expect((await post(eva, 'Ноутбук', { object: 'serial:NB-778' })).accepted).toBe(true);
    const again = await post(eva, 'Ноутбук почти новый', { object: 'serial:NB-778' });
    expect(again.errors.join(' ')).toMatch(/тем же object/);
    expect((await post(fil, 'Продаю ноутбук', { object: 'serial:NB-778' })).accepted).toBe(true);
    const tools = boardTools({ chain: w.chain })(buyer.gw, new HitBook());
    const found = await tools.find(t => t.name === 'board_search')!.run({ text: 'ноутбук' }) as { items: { object: string | null; offers: unknown[] }[] };
    expect(found.items).toHaveLength(1);
    expect(found.items[0]!.object).toBe('serial:NB-778');
    expect(found.items[0]!.offers).toHaveLength(2);
  });

  test('безопасная сделка: деньги в эскроу, на встрече — телефон покупателя рядом, продавец получает', async () => {
    const seller = await w.person('Женя', 'D-800', 100_000), buyer = await w.person('Зина', 'D-900', 500_000);
    const l = await post(seller, 'Кресло');
    const s0 = w.bal(seller.gw.agent.party), b0 = w.bal(buyer.gw.agent.party);
    const q = await quoteListing(buyer.gw.agent, { did: seller.gw.agent.did, url: seller.url }, l.code, 'safe');
    const deal = await buyListing(buyer.gw.agent, { did: seller.gw.agent.did, url: seller.url }, q, { chain: w.chain });
    await buyer.gw.agent.party!.wallet.waitUntil(() => w.bal(buyer.gw.agent.party) === b0 - 150_000);
    expect(mySales(seller.gw.agent).map(d => d.id)).toContain(deal.id);
    // встреча: чужой телефон рядом сделку не знает — передачи нет; телефон покупателя подтверждает
    const stranger = await w.person('Посторонний', 'D-950', 0);
    await expect(meet(seller.gw.agent, deal.id as HashId, l => stranger.gw.agent.answerMeeting(l, () => true))).rejects.toThrow(/нет такой сделки/);
    await meet(seller.gw.agent, deal.id as HashId, l => buyer.gw.agent.answerMeeting(l, q => q.escrow === deal.id && q.peerRole === 'seller'));
    const r = await buyer.gw.agent.deals.fact(deal.id as HashId, 'received');
    expect(r.ok).toBe(true);
    await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s0 + 150_000);
    expect(w.bal(seller.gw.agent.party)).toBe(s0 + 150_000);
  });

  test('напрямую: договорённость подписана, денег в сети нет', async () => {
    const seller = await w.person('Ира', 'D-1000', 100_000), buyer = await w.person('Костя', 'D-1100', 0);
    const l = await post(seller, 'Стол письменный', { deals: ['direct'] });
    const peer = { did: seller.gw.agent.did, url: seller.url };
    await expect(quoteListing(buyer.gw.agent, peer, l.code, 'safe')).rejects.toThrow(/не предлагает/);
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code), { chain: w.chain });
    expect(deal.deal).toBe('direct');
    expect(buyer.gw.agent.deals.agreement(deal.id)).not.toBeNull();
    expect(seller.gw.agent.provided().deal(deal.id)?.status).toBe('concluded');
  });

  test('через шлюз: ИИ продавца размещает, ИИ покупателя находит и покупает, на встрече — телефоны, деньги продавцу', async () => {
    const sel = await w.person('Лиза', 'D-1200', 100_000), buy = await w.person('Миша', 'D-1300', 500_000);
    const ai = (p: Person) => {
      const tools = boardTools({ chain: w.chain })(p.gw, new HitBook());
      let seq = p.gw.lastSeq();
      const run = (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
      const confirm = async (c: string) => {
        await p.gw.decide(c, true);
        for (;;) { const e = await p.gw.nextEvent(seq); seq = e.seq; const d = e.data as { id?: string; result?: any; error?: string }; if ((e.kind === 'action.done' || e.kind === 'action.failed') && d.id === c) { expect(d.error ?? null).toBeNull(); return d.result; } }
      };
      return { run, confirm };
    };
    const s = ai(sel), b = ai(buy);
    const posted = await s.confirm((await s.run('board_post', { title: 'Палатка трёхместная', price: 90_000, deals: ['safe'] })).confirmation);
    expect(posted.accepted).toBe(true);
    const found = await b.run('board_search', { text: 'палатка' });
    const offer = found.items[0].offers[0];
    expect(offer.seller).toBe(sel.gw.agent.did);
    const s0 = w.bal(sel.gw.agent.party);
    const bought = await b.confirm((await b.run('board_buy', { hit: offer.id })).confirmation);
    expect(bought.deal).toBe('safe');
    expect((await s.run('board_mine', {})).sales.map((x: { agreement: string }) => x.agreement)).toContain(bought.agreement);
    // встреча: телефон продавца вызывает, покупатель соглашается на странице своего шлюза (ИИ видит лишь запрос)
    let seq = buy.gw.lastSeq();
    await meet(sel.gw.agent, bought.agreement as HashId, async l => {
      const answered = buy.gw.answerMeeting(l);
      for (;;) { const e = await buy.gw.nextEvent(seq); seq = e.seq; if (e.kind === 'confirmation.requested' && String((e.data as { title: string }).title).startsWith('Встреча по сделке')) { await buy.gw.decide((e.data as { id: string }).id, true); break; } }
      expect(await answered).not.toBeNull();
    });
    expect((await buy.gw.agent.deals.fact(bought.agreement as HashId, 'received')).ok).toBe(true);
    await sel.gw.agent.party!.wallet.waitUntil(() => w.bal(sel.gw.agent.party) === s0 + 90_000);
    await s.confirm((await s.run('board_withdraw', { code: posted.code })).confirmation);
    expect((await b.run('board_search', { text: 'палатка' })).items).toHaveLength(0);
  });

  test('жалоба на объявление: спор открывает площадка своим залогом за арбитра; неправ автор — залог площадке и объявления нет, прав — залог ему', async () => {
    const liar = await w.person('Олег-К', 'D-1100', 100_000), honest = await w.person('Ирина', 'D-1200', 100_000), buyer = await w.person('Павел', 'D-1300', 0);
    const fake = await post(liar, 'Квадрокоптер почти даром');
    const fair = await post(honest, 'Байдарка туристическая');
    expect([fake.accepted, fair.accepted]).toEqual([true, true]);
    const hostBefore = w.bal(w.board.party), liarAfterPost = w.bal(liar.gw.agent.party), honestAfterPost = w.bal(honest.gw.agent.party);
    const idOf = async (text: string) => (await visible(buyer, text))[0]!.id;
    const c1 = await complain(buyer.gw.agent, w.boardRef, { about: await idOf('квадрокоптер'), text: 'Просит предоплату на карту, квадрокоптера нет', evidence: ['https://example.org/chat-1'] });
    const c2 = await complain(buyer.gw.agent, w.boardRef, { about: await idOf('байдарка'), text: 'Мне не понравилась цена', evidence: ['https://example.org/chat-2'] });
    expect([c1.bond, c2.bond]).toEqual([fake.deposit, fair.deposit]);
    const arbiterOf = (id: string) => { const did = w.board.bonds.deals.deal(id as HashId)!.agreement.offer.roles.arbiter!; return w.arbiters.find(x => x.a.did === did)!; };
    for (const [c, why] of [[c1, 'Объявление-приманка'], [c2, 'Покупатель недоволен ценой']] as const) await w.board.bonds.dispute(c.id, why);
    const a1 = arbiterOf(fake.deposit);
    const ev = await bondEvidence(liar.gw.agent, { did: a1.a.did, url: a1.url }, fake.deposit, 'Квадрокоптер есть, просто дешёвый');
    expect(ev.evidence.map(e => e.text)).toContain('Квадрокоптер есть, просто дешёвый');
    const ruled = new Promise<void>(res => { let n = 0; const off = w.board.bonds.onRuling(() => { if (++n === 2) { off(); res(); } }); });
    await a1.a.rule(fake.deposit, { amounts: { host: 1000 }, forfeit: ['author'], reason: 'вещи нет, просил предоплату вне сделки' });
    await arbiterOf(fair.deposit).a.rule(fair.deposit, { amounts: { host: 0 }, forfeit: ['host'], reason: 'цена — не нарушение' });
    await ruled;
    expect(w.board.bonds.complaints().filter(c => [c1.id, c2.id].includes(c.id)).map(c => c.status).sort()).toEqual(['rejected', 'upheld']);
    expect(await visible(buyer, 'квадрокоптер')).toHaveLength(0);
    await honest.gw.agent.party!.wallet.waitUntil(() => w.bal(honest.gw.agent.party) === honestAfterPost + 1000);   // прав — залог вернулся
    await w.board.party.wallet.waitUntil(() => w.bal(w.board.party) !== hostBefore);
    expect(w.bal(liar.gw.agent.party)).toBe(liarAfterPost);                       // неправ — залог не вернулся
  });

  test('спор в безопасной сделке: арбитр — жребием; продавец сам вносит плату арбитру; решение делит цену, платит проигравший', async () => {
    const seller = await w.person('Роман', 'D-1400', 100_000), buyer = await w.person('Света', 'D-1500', 500_000);
    const l = await post(seller, 'Пылесос моющий');
    const peer = { did: seller.gw.agent.did, url: seller.url };
    const b0 = w.bal(buyer.gw.agent.party);
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
    expect(w.arbiters.map(x => x.a.did)).toContain(deal.arbiter!);
    const fee = deal.arbiter_fee!;
    await buyer.gw.agent.party!.wallet.waitUntil(() => w.bal(buyer.gw.agent.party) === b0 - 150_000);
    await meet(seller.gw.agent, deal.id as HashId, l => buyer.gw.agent.answerMeeting(l, q => q.escrow === deal.id));
    const s1 = w.bal(seller.gw.agent.party), b1 = w.bal(buyer.gw.agent.party);
    await disputeSale(buyer.gw.agent, deal.id, 'Пылесос не включается');
    await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s1 - fee);     // продавец внёс свою плату арбитру сам
    const c = await saleEvidence(seller.gw.agent, deal.id, 'При мне работал');
    expect(c.statement).toBe('Пылесос не включается');
    expect(c.evidence.map(e => e.text)).toContain('При мне работал');
    const arb = w.arbiters.find(x => x.a.did === deal.arbiter)!;
    await arb.a.rule(deal.id, { amounts: { seller: 50_000 }, forfeit: ['seller'], reason: 'неисправен; продавцу — треть за запчасти' });
    await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s1 - fee + 50_000);
    await buyer.gw.agent.party!.wallet.waitUntil(() => w.bal(buyer.gw.agent.party) === b1 + 100_000);     // остаток цены и своя плата арбитру — назад
  });
  const step = <T,>(label: string, p: Promise<T>, ms = 40_000) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`торг: не дождались — ${label}`)), ms))]);
  test('торг: ИИ продавца отвечает сам по правилу человека — встречная цена, последняя цена; покупка по цене после торга', async () => {
    const sel = await w.person('Нина', 'D-2400', 100_000), buy = await w.person('Олег', 'D-2500', 500_000);
    const peer = { did: sel.gw.agent.did, url: sel.url };
    // без правила торга — цена объявления
    const plain = await post(sel, 'Глобус настольный');
    const q0 = await quoteListing(buy.gw.agent, peer, plain.code, 'direct', { offer: 100_000 });
    expect(q0.terms.bargain?.answer).toBe('no_haggle');
    expect(q0.terms.what.price.amount).toBe(150_000);
    // правило: не ниже 1 600 ₽, две встречные цены; порог в объявление не попадает
    const l = await postListing(sel.gw.agent, w.boardRef, { title: 'Самокат электрический', price: { amount: 200_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: sel.url, haggle: { floor: 160_000, rounds: 2 } });
    expect(JSON.stringify(l.record.body)).not.toContain('160000');
    const tools = boardTools({ chain: w.chain })(buy.gw, new HitBook());
    const run = (nm: string, x: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(x) as Promise<Record<string, any>>;
    const offer = (await run('board_search', { text: 'самокат' })).items[0].offers[0];
    expect(offer.haggle).toBe(true);
    let seq = sel.gw.lastSeq();
    const answers = [];
    for (let i = 0; i < 3; i++) { const r = await run('board_offer', { hit: offer.id, price: 150_000 }); answers.push([r.answer, r.price.amount]); }
    expect(answers).toEqual([['counter', 175_000], ['counter', 162_500], ['last', 162_500]]);
    // о каждом предложении человек-продавец узнаёт событием
    const seen = [];
    while (seen.length < 3) { const e = await step('событие board.offer у продавца', sel.gw.nextEvent(seq)); seq = e.seq; if (e.kind === 'board.offer') seen.push((e.data as { offered: number }).offered); }
    expect(seen).toEqual([150_000, 150_000, 150_000]);
    // покупка — по последнему ответу продавца
    const b0 = w.bal(buy.gw.agent.party);
    const ask = await run('board_buy', { hit: offer.id });
    expect(ask.summary.what.price.amount).toBe(162_500);
    await buy.gw.decide(ask.confirmation, true);
    let bseq = 0, bought: any;
    for (;;) { const e = await step('покупка после подтверждения', buy.gw.nextEvent(bseq), 80_000); bseq = e.seq; const d = e.data as { id?: string; result?: any; error?: string }; if ((e.kind === 'action.done' || e.kind === 'action.failed') && d.id === ask.confirmation) { expect(d.error ?? null).toBeNull(); bought = d.result; break; } }
    await step('блокировка цены', buy.gw.agent.party!.wallet.waitUntil(() => w.bal(buy.gw.agent.party) === b0 - 162_500));
    expect(w.bal(buy.gw.agent.party)).toBe(b0 - 162_500);
    expect(mySales(sel.gw.agent).map(d => d.id)).toContain(bought.agreement);
  });
});

describe('доска объявлений: торги (ADR 0084)', () => {
  test('человек продаёт с торгов: закрытые ставки, победитель покупает безопасной сделкой по своей цене, задаток победителя зачтён в цену, нераскрывший теряет свой', async () => {
    const seller = await w.person('Торги-продавец', 'D-990', 100_000);
    const [ira, kim, lev] = await Promise.all([['Торги-Ира', 'D-991'], ['Торги-Ким', 'D-992'], ['Торги-Лев', 'D-993']].map(([n, d]) => w.person(n!, d!, 500_000)));
    const r = await post(seller, 'Винтажная плёночная камера', { deals: ['safe'] });
    expect(r.accepted).toBe(true);
    const lot = await startAuction(seller.gw.agent, w.boardRef, r.code, { chains: [w.chain.did], min_price: 100_000, deposit: 10_000, close_ms: 15_000, reveal_ms: 5_000, pay_ms: 60_000 });
    const sellerRef = { did: seller.gw.agent.did, url: seller.url };
    // до итога купить нельзя
    await expect(quoteListing(ira!.gw.agent, sellerRef, r.code)).rejects.toThrow('с торгов');
    await Promise.all([seller, ira, kim, lev].map(p => p!.gw.agent.party!.idle()));
    const [s0, i0, k0, l0] = [seller, ira, kim, lev].map(p => w.bal(p!.gw.agent.party));
    const outcomes = new Map<string, BidOutcome>();
    const done = new Promise<void>(res => onBidOutcome(o => { outcomes.set(o.deal, o); if (outcomes.size === 2) res(); }));
    const bid = async (p: Person, amount: number, reveal = true) => {
      const a = p.gw.agent;
      return placeBid(a, await quoteLot(a, { organizer: sellerRef.did, url: sellerRef.url, lot }), { amount, chain: w.chain, arbiters: { trusted: (await a.trust()).arbiters().map(x => ({ did: x.did, url: x.url })) }, reveal });
    };
    const iraBid = await bid(ira!, 180_000), kimBid = await bid(kim!, 150_000);
    await bid(lev!, 300_000, false);                                   // не раскрыл — задаток продавцу
    await done;
    expect(outcomes.get(iraBid)).toMatchObject({ ok: true, won: true, price: 180_000 });
    expect(outcomes.get(kimBid)).toMatchObject({ ok: true, won: false });
    await expect(quoteListing(kim!.gw.agent, sellerRef, r.code, 'safe', { auction: lot })).rejects.toThrow('выиграл другой');
    const q = await quoteListing(ira!.gw.agent, sellerRef, r.code, 'safe', { auction: lot, credit: 10_000 });
    expect(q.terms.what.price.amount).toBe(170_000);                   // задаток зачтён в цену
    const sale = await buyListing(ira!.gw.agent, sellerRef, q, { chain: w.chain });
    await meet(seller.gw.agent, sale.id, l => ira!.gw.agent.answerMeeting(l, x => x.escrow === sale.id));
    await ira!.gw.agent.deals.fact(sale.id, 'received');
    const wait = (p: Person, v: number) => p.gw.agent.party!.wallet.waitUntil(() => w.bal(p.gw.agent.party) === v);
    await Promise.all([wait(ira!, i0 - 180_000), wait(kim!, k0), wait(lev!, l0 - 10_000), wait(seller, s0 + 180_000 + 10_000)]);
    expect([w.bal(ira!.gw.agent.party), w.bal(kim!.gw.agent.party), w.bal(lev!.gw.agent.party), w.bal(seller.gw.agent.party)]).toEqual([i0 - 180_000, k0, l0 - 10_000, s0 + 190_000]);
    for (const p of [ira, kim, lev]) stopBidTimers(p!.gw.agent);
  });
});

describe('доска: продавец не на связи', () => {
  test('покупатель открыл спор, пока агент продавца был не на связи: после подключения — плата арбитру внесена сама, один раз', async () => {
    const seller = await w.person('Тимур', 'D-3400', 100_000), buyer = await w.person('Вика', 'D-3500', 500_000);
    const l = await post(seller, 'Кофемашина рожковая');
    const peer = { did: seller.gw.agent.did, url: seller.url };
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
    await meet(seller.gw.agent, deal.id as HashId, x => buyer.gw.agent.answerMeeting(x, q => q.escrow === deal.id));
    const s1 = w.bal(seller.gw.agent.party);
    seller.gw.agent.disconnectChain();
    await disputeSale(buyer.gw.agent, deal.id, 'Не держит давление');
    await buyer.gw.agent.party!.idle();
    const fee = deal.arbiter_fee!;
    const own = (p: NonNullable<Agent['party']>) => (p.deal(deal.id)?.lines ?? []).filter(x => x?.funder === 'seller');
    const party = await seller.gw.agent.connectChain(w.chain);
    await new Promise<void>(r => { const check = () => { if (own(party).length) r(); }; party.on(check); check(); });
    expect(own(party)).toHaveLength(1);
    await party.wallet.waitUntil(() => w.bal(party) === s1 - fee);
    seller.gw.agent.disconnectChain();
    const again = await seller.gw.agent.connectChain(w.chain);
    await Bun.sleep(1_000); await again.idle();
    expect(own(again)).toHaveLength(1);
    expect(w.bal(again)).toBe(s1 - fee);
  });

  test('продажа по доверенности: сын продаёт вещь матери — доверенность в его согласии, деньги матери; отозвала — продажи нет', async () => {
    const mom = await w.person('Ксения', 'D-3000', 0), son = await w.person('Фёдор', 'D-3100', 100_000), buyer = await w.person('Эльвира', 'D-3200', 500_000);
    const power = mom.gw.agent.grantPower(son.gw.agent.did, { profiles: ['board'], roles: ['seller'] }, { ttlMs: 86_400_000 });
    expect(son.gw.agent.acceptPower(power)).toBe(true);
    await expect(postListing(son.gw.agent, w.boardRef, { title: 'Чужое', price: { amount: 1000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: son.url, for: { principal: buyer.gw.agent.did, pay_to: buyer.gw.agent.payTo() } })).rejects.toThrow('нет действующей доверенности');
    // то же объявление — за мать: деньги на её адрес
    const l2 = await postListing(son.gw.agent, w.boardRef, { title: 'Сервант', price: { amount: 150_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: son.url, for: { principal: mom.gw.agent.did, pay_to: mom.gw.agent.payTo() } });
    expect(saleFor(son.gw.agent, l2.code)?.principal).toBe(mom.gw.agent.did);
    const peer = { did: son.gw.agent.did, url: son.url };
    const q = await quoteListing(buyer.gw.agent, peer, l2.code, 'safe');
    expect(q.terms.for).toBe(mom.gw.agent.did);
    const deal = await buyListing(buyer.gw.agent, peer, q, { chain: w.chain });
    const ag = buyer.gw.agent.deals.agreement(deal.id)!;
    expect(principalsOf(ag)).toEqual({ seller: mom.gw.agent.did });
    const s0 = w.bal(son.gw.agent.party);
    await meet(son.gw.agent, deal.id as HashId, x => buyer.gw.agent.answerMeeting(x, z => z.escrow === deal.id));
    expect((await buyer.gw.agent.deals.fact(deal.id as HashId, 'received')).ok).toBe(true);
    await mom.gw.agent.party!.wallet.waitUntil(() => w.bal(mom.gw.agent.party) === 150_000);
    expect(w.bal(son.gw.agent.party)).toBe(s0);
    // мать отозвала доверенность — покупатель видит отзыв в сети и не заключает
    expect((await mom.gw.agent.revokePower(power.document.id)).ok).toBe(true);
    const l3 = await postListing(son.gw.agent, w.boardRef, { title: 'Комод', price: { amount: 90_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: son.url, for: { principal: mom.gw.agent.did, pay_to: mom.gw.agent.payTo() } }).catch(() => null);
    if (l3) await expect(buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l3.code, 'safe'), { chain: w.chain })).rejects.toThrow('отозвана');
    else throw new Error('объявление не разместилось');
  });
});
