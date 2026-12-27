// Сквозные сценарии торговли: настоящий код всех репозиториев, общение по HTTP, оплата — закрытое эскроу сети Accord.
// Каждая сторона видит только свою часть соглашения; выплаты стороны забирают сами.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
// доказательства с нулевым разглашением строятся секундами: всем сценариям — с запасом
setDefaultTimeout(120_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RT, proximityPair, meetingFromQr, unseal, verifyAgreement, generateKeyPair, tariffFee, openDispute, sendEvidence, HttpChannel, createOffer, type HashId, type Did, type Json, type Envelope } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import { ChainClient, sendFact } from '../../accord-chain/src/index.ts';
import { watchStaffTasks, requestMeeting, type StaffTask } from '../../accord-core/src/index.ts';
import { Agent, type QueryTemplate } from '../../accord-agent/src/index.ts';
import { buy, fundPurchase, disputeDeposit } from '../../accord-agent/examples/commerce/buy.ts';
import { openPart } from '../../accord-node/examples/commerce.ts';
import { handOut, acceptReturnAtCounter } from '../../accord-node/examples/shop/shop-service.ts';
import { cancelOrder, askReturn, startReturn, handBack } from '../../accord-agent/examples/commerce/returns.ts';
import { issueInvoice, shipAbroad } from '../../accord-node/examples/shop/export.ts';
import { Customs } from '../../accord-node/examples/customs/customs-service.ts';
import { fetchInvoice, clearCustoms, showRelease } from '../../accord-agent/examples/commerce/customs.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const q = (name: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), `examples/queries/${name}.json`), 'utf8')) as QueryTemplate;
const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const screws: QueryTemplate = { schema: 'goods', type: 'commerce.listing', filters: [{ path: 'sale_unit', op: 'eq', value: 'weight' }] };
// сроки с запасом: в одном процессе все стороны строят доказательства по очереди
const policy = { confirm_ms: 2000, handover_ms: 8000, pickup_ms: 10_000 };
type Money = { amount: number; currency: string };

let w: World;
const logs: string[] = [];
const doBuy = (query: QueryTemplate, quantity: number, extra: Partial<Parameters<typeof buy>[1]> = {}) =>
  buy(w.agent, { query, quantity, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, log: s => logs.push(s), ...extra });
const me = () => w.agent.party!, shop = () => w.shop.node.party!, carrier = () => w.carrier.node.party!;

/** Ждать событие, а не опрашивать. */
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const isFact = (id: string, event: string) => (e: DealEvent) => e.escrow === id && e.kind === 'fact' && (e.change.fact as { event?: string }).event === event;
const closedEv = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
/** Баланс стороны дошёл до значения (стороны забирают строки сами — дождаться их записей). */
async function balanceIs(p: Party, value: number, ms = 120_000) {
  await Promise.race([p.wallet.waitUntil(() => p.wallet.balance(CUR) === value), sleep(ms)]);
  expect(p.wallet.balance(CUR)).toBe(value);
}
/** Все стороны забрали всё, что им положено по прошлым сделкам: можно мерить балансы. */
const quiet = () => Promise.all([me(), shop(), carrier(), w.insurer.i.node.party!, ...w.arbiters.map(x => x.a.node.party!)].map(p => p.idle()));

/** Дождаться строк залогов по выплате (их вносят стороны сами по событиям). */
const linesOf = (id: string, payout: number, n: number) => new Promise<void>(res => {
  const ok = () => (me().deal(id)?.lines.filter(l => l?.payout === payout).length ?? 0) >= n;
  if (ok()) return res();
  const off = me().on(e => { if (e.escrow === id && ok()) { off(); res(); } });
});

/** Ещё один покупатель: паспорт человека у верификатора мира, сеть, деньги в закрытом кошельке. Индексаторов нет. */
async function newBuyer(name: string, funds: number): Promise<Agent> {
  const a = await Agent.init(new URL(`../.test-data/commerce/${name}/`, import.meta.url).pathname);
  await a.applyCredential(w.verifier.did, w.verifierUrl, { name, birth_date: '1991-02-03' });
  const decided = a.awaitCredential();
  await w.approveLast();
  await decided;
  await a.connectChain(w.chain);
  await w.mint(a.payTo(), funds);
  await a.party!.wallet.waitBalance(CUR, funds);
  extra.push(a);
  return a;
}
const extra: Agent[] = [];
/** Выдача у прилавка: терминал магазина вызывает встречу по ближнему каналу, телефон покупателя отвечает. */
async function handOutNear(id: HashId) {
  const [counter, phone] = proximityPair();
  const [r] = await Promise.all([handOut(w.shop.node, id, counter), w.agent.answerMeeting(phone, q => q.escrow === id && q.peerRole === 'seller')]);
  return r;
}

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/commerce/', import.meta.url).pathname, policy, second: true, buyerFunds: 5_000_000 });
}, 120_000);
afterAll(() => { for (const a of extra) a.close(); w?.stop(); });

describe('1. паспорта и регистрация', () => {
  test('индексаторы приняли участников с паспортами организаций', () => {
    const names = (i: number) => w.indexers[i]!.ix.participants().map(p => p.claims.legal_name).sort();
    expect(names(0)).toEqual(['ООО «Второй-Пример»', 'ООО «Пример-Доставка»', 'ООО «Пример-Хозтовары»']);
    expect(names(1)).toEqual(['ООО «Пример-Доставка»', 'ООО «Пример-Хозтовары»']);
  });
  test('у покупателя паспорт человека', () => {
    expect(w.agent.credentialState()?.status).toBe('approved');
  });
});

describe('2. поиск', () => {
  test('везде, с проверкой ответов; второй индексатор не знает второй магазин', async () => {
    const { outcomes, hits } = await w.agent.searchEverywhere(q('paint-large'));
    expect(outcomes.every(o => o.errors.length === 0)).toBe(true);
    expect(new Set(hits.map(h => h.author)).size).toBe(2);
    expect(Agent.compare(outcomes).length).toBe(1);
  });
});

describe('3. покупка', () => {
  test('стороны узнают о блокировке и фактах друг друга сразу — по подписке на сеть', async () => {
    const r = await doBuy(q('paint-large'), 1, { fund: false });
    const id = r.agreementId as HashId;
    const shopLine = when(shop(), e => e.escrow === id && e.kind === 'line');
    expect((await fundPurchase(w.agent, id)).ok).toBe(true);
    // магазин получил открытие своей строки: для него заблокировано столько, сколько в его котировке
    expect((await shopLine).line!.opening!.cap).toBe((r.summary.goods_max_total as Money).amount);
    const carrierSees = when(carrier(), isFact(id, 'handed_over'));
    await w.shop.node.fact(id, 'handed_over');
    await carrierSees;
    const buyerSees = when(me(), isFact(id, 'delivered'));
    await w.carrier.node.fact(id, 'delivered');
    await buyerSees;
    const closed = closedEv(shop(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
  }, 60_000);

  test('каждая сторона видит только свою часть; весовой товар — сумма сборки скрыта, выплаты стороны забирают сами', async () => {
    await quiet();
    const before = { me: w.bal(me()), shop: w.bal(shop()), carrier: w.bal(carrier()) };
    const r = await doBuy(screws, 500);
    expect(r.ok).toBe(true);
    expect(logs.some(l => l.includes('нет доставки'))).toBe(true);
    const id = r.agreementId as HashId;
    const a = w.agent.deals.agreement(id)!;
    expect(a.offer.roles.seller).toBe(w.shop.node.did);
    expect(verifyAgreement(a).ok).toBe(true);
    const t = a.offer.terms as Record<string, Json>;
    // состав и цены видят покупатель и магазин, курьер — нет (ни в соглашении, ни в котировке магазина)
    expect(await openPart(t.goods, w.carrier.node.keys)).toBeNull();
    expect(await openPart(t.goods, w.shop.node.keys)).not.toBeNull();
    expect(await openPart((a.offer.quotes[0]!.terms as Record<string, Json>).goods, w.carrier.node.keys)).toBeNull();
    // цену доставки видит курьер, магазин — нет; адрес — только курьер
    const delivery = t.delivery as Record<string, Json>;
    expect(await openPart(delivery.price, w.shop.node.keys)).toBeNull();
    expect(await openPart(delivery.price, w.carrier.node.keys)).not.toBeNull();
    await expect(unseal(t.address as never, w.shop.node.keys)).rejects.toThrow();
    expect(await unseal(t.address as never, w.carrier.node.keys)).toEqual(order.address);
    // в плане оплаты сумм нет вовсе
    const goodsMax = (r.summary.goods_max_total as Money).amount, price = (r.summary.delivery as Money).amount;
    expect(JSON.stringify(t.payment).includes(String(goodsMax))).toBe(false);

    const goods = Math.ceil(42000 * 512 / 1000);   // 512 г по 420 ₽/кг
    await w.shop.node.fact(id, 'picked', { weight_g: 512 }, undefined, { amount: { value: goods, to: [w.shop.node.did, w.agent.did] } });
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'picked_up');
    await w.carrier.node.fact(id, 'delivered');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await balanceIs(shop(), before.shop + goods);
    await balanceIs(carrier(), before.carrier + price);
    await balanceIs(me(), before.me - goods - price);         // разница допуска вернулась покупателю сама
  }, 90_000);

  test('покупатель молчит после «доставлено» из рук в руки — выплата ровно по сроку', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(shop(), id);
    // курьер получил код встречи от покупателя при передаче заказа (человек показал его со своей страницы)
    // курьер у двери вызывает телефон покупателя по ближнему каналу, покупатель подтверждает (ADR 0026)
    const [door, phone] = proximityPair();
    const [cosign] = await Promise.all([w.carrier.node.meet(id, door, { with: 'buyer' }), w.agent.answerMeeting(phone, r => r.escrow === id)]);
    await w.carrier.node.fact(id, 'delivered', { cosign: cosign as unknown as Json });
    const deliveredAt = Date.now();
    await closed;                                               // никто ничего не делал: срок, выплаты, закрытие
    expect(Date.now() - deliveredAt).toBeGreaterThanOrEqual(policy.confirm_ms - 50);
  }, 60_000);

  test('«доставлено» без подписи покупателя — по сроку ничего не выплачивается; выплата, когда покупатель подтвердит сам', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');                // курьер говорит «доставил», а встречи не было
    const seen: string[] = [];
    const off = me().on(e => { if (e.escrow === id) seen.push(e.kind); });
    // проверяем ОТСУТСТВИЕ выплаты: тесту приходится переждать срок
    await sleep(policy.confirm_ms + 500);
    off();
    expect(seen).not.toContain('released');
    expect(me().deal(id)!.closed).toBe(false);
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
  }, 60_000);

  test('спор — автоматической выплаты нет, деньги ждут', async () => {
    const r = await doBuy(q('warm-bulbs-near'), 2);
    const id = r.agreementId as HashId;
    const seen: string[] = [];
    const off = me().on(e => { if (e.escrow === id) seen.push(e.kind); });
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'не тот товар' });
    // проверяем ОТСУТСТВИЕ события: тесту приходится переждать срок (в самой программе ожидания нет)
    await sleep(policy.confirm_ms + 500);
    off();
    expect(seen).not.toContain('released');
    expect(seen).not.toContain('closed');
    expect(me().deal(id)!.closed).toBe(false);
  }, 60_000);

  test('магазин не передал заказ в срок — полный возврат', async () => {
    await quiet();
    const before = w.bal(me());
    const r = await doBuy(q('text-hose'), 1);
    const id = r.agreementId as HashId;
    expect(w.bal(me())).toBeLessThan(before);
    await closedEv(me(), id);                                   // к сроку строки стали «к возврату», покупатель забрал их сам
    await balanceIs(me(), before);
  }, 60_000);
});

describe('3б. арбитр', () => {
  const feeOf = (id: HashId) => { const a = w.agent.deals.agreement(id)!; const qq = a.offer.quotes.find(x => x.issuer === a.offer.roles.arbiter)!; return ((qq.terms as Record<string, Json>).fee as unknown as Money).amount; };
  const arbiterOf = (id: HashId) => w.arbiters.find(x => x.a.did === w.agent.deals.agreement(id)!.offer.roles.arbiter) ?? null;

  test('дорогой арбитр отсеян потолками сторон до жребия; без спора залоги-гарантии возвращаются', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const a = w.agent.deals.agreement(id)!;
    expect(((a.offer.terms as Record<string, Json>).arbiter_quotes as unknown[]).length).toBe(2);
    expect(a.offer.roles.arbiter).toBe(w.arbiters[0]!.a.did);   // у второго плата выше абсолютного потолка
    const total = (r.summary.total_max as Money).amount;
    expect(feeOf(id)).toBe(tariffFee(w.arbiterTariffs[0]!, total)!);   // плата корзины, в которую попала сумма
    await linesOf(id, 2, 2);                                     // магазин и доставка внесли гарантии сами
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), c0 = w.bal(carrier());
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await balanceIs(shop(), s0 + (r.summary.goods_max_total as Money).amount + feeOf(id));
    await balanceIs(carrier(), c0 + (r.summary.delivery as Money).amount + feeOf(id));
    expect(w.bal(me())).toBe(b0);                                // покупатель заплатил при блокировке — и только за товар и доставку
  }, 90_000);

  test('спор: залоги сторон → доказательства → решение со скрытыми суммами; проигравший платит арбитру', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const arb = arbiterOf(id)!;
    await linesOf(id, 2, 2);
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    const ap = arb.a.node.party!;
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), c0 = w.bal(carrier()), a0 = w.bal(ap);
    await w.agent.deals.fact(id, 'disputed', { reason: 'одна банка помята' });
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    expect((await openDispute(new HttpChannel(arb.url), w.agent.keys, arb.a.did, id, 'одна банка помята, краска вытекла')).status).toBe('open');
    expect((await sendEvidence(new HttpChannel(arb.url), w.shop.node.keys, arb.a.did, id, 'упаковали по правилам')).evidence.length).toBe(1);
    await expect(sendEvidence(new HttpChannel(arb.url), generateKeyPair(), arb.a.did, id, 'x')).rejects.toThrow(/не сторона/);
    const delivery = (r.summary.delivery as Money).amount, goodsMax = (r.summary.goods_max_total as Money).amount;
    const closed = closedEv(me(), id);
    expect((await arb.a.rule(id, { amounts: { carrier: delivery }, forfeit: ['seller'], reason: 'брак упаковки магазина' })).ok).toBe(true);
    await closed;
    await balanceIs(ap, a0 + feeOf(id));                         // арбитр получил плату — из гарантии магазина
    await balanceIs(shop(), s0);                                 // магазин: 0 за товар, гарантия ушла арбитру
    await balanceIs(carrier(), c0 + delivery + feeOf(id));       // доставке — по решению, гарантия вернулась
    await balanceIs(me(), b0 + goodsMax);                        // покупателю — стоимость товара; его залог вернулся
    // решения в сети — хеши: суммы «доставке» в открытом виде нет
    const ruling = me().deal(id)!.facts.find(f => f.event === 'ruling')!;
    expect(JSON.stringify(ruling.data).includes(String(delivery))).toBe(false);
    await expect(arb.a.rule(id, { amounts: {}, reason: 'снова' })).rejects.toThrow(/окончательно/);
  }, 120_000);

  test('общего арбитра нет: сделка без арбитра; спор — мировым исходом (все трое подписали одно и то же)', async () => {
    const stranger = generateKeyPair();
    const r = await doBuy(q('paint-large'), 1, { arbiters: { trusted: [{ did: stranger.did, url: w.arbiters[0]!.url }] } });
    const id = r.agreementId as HashId;
    expect(w.agent.deals.agreement(id)!.offer.roles.arbiter).toBeUndefined();
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'не тот оттенок' });
    await quiet();
    const s0 = w.bal(shop());
    const all = [w.agent.did, w.shop.node.did, w.carrier.node.did] as Did[];
    const proposed = when(shop(), isFact(id, 'settlement'));
    await w.agent.deals.fact(id, 'settlement', {}, undefined, { seller: { value: 100000, to: all }, carrier: { value: 24000, to: all } });
    const data = (await proposed).change.fact as { data: Record<string, Json> };
    await w.shop.node.fact(id, 'settlement', data.data);
    const closed = closedEv(me(), id);
    await w.carrier.node.fact(id, 'settlement', data.data);
    await closed;
    await balanceIs(shop(), s0 + 100000);
  }, 90_000);

  test('у покупателя потолок ниже платы всех общих арбитров — сделка без арбитра', async () => {
    const r = await doBuy(q('paint-large'), 1, { arbiters: { trusted: w.buyerArbiters.trusted, fee_cap: { bp: 1, max: 100 } } });
    expect(r.ok).toBe(true);
    expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.arbiter).toBeUndefined();
    // сделку не исполняем: дождаться возврата к сроку, чтобы он не пришёл посреди замеров балансов в следующих сценариях
    await closedEv(me(), r.agreementId as HashId);
  }, 60_000);

  test('магазин требует арбитра, а общего нет — покупка не состоится', async () => {
    w.shopArbiterPolicy.require_arbiter = true;
    try {
      await expect(doBuy(q('paint-large'), 1, { arbiters: { trusted: [{ did: generateKeyPair().did, url: w.arbiters[0]!.url }] } })).rejects.toThrow(/нет варианта/);
      expect(logs.some(l => l.includes('общего арбитра'))).toBe(true);
    } finally { w.shopArbiterPolicy.require_arbiter = false; }
  }, 60_000);
});

describe('3в. страховка груза', () => {
  afterAll(() => w.setShopInsurance(false));
  const insurerP = () => w.insurer.i.node.party!;
  const termsOf = async (id: HashId) => {
    const a = w.agent.deals.agreement(id)!;
    const iq = a.offer.quotes.find(x => x.issuer === a.offer.roles.insurer)!;
    const part = (await openPart<{ coverage: Money; premium: Money }>((iq.terms as Record<string, Json>).sealed, w.agent.keys))!;
    const aq = a.offer.quotes.find(x => x.issuer === a.offer.roles.arbiter)!;
    return { ...part, fee: ((aq.terms as Record<string, Json>).fee as unknown as Money).amount, a };
  };
  const allDeposits = (id: HashId) => Promise.all([linesOf(id, 2, 2), linesOf(id, 3, 1), linesOf(id, 4, 1)]);

  test('магазин страхует груз: взнос из его залога, покупатель платит столько же, покрытие страховщика вернулось', async () => {
    w.setShopInsurance(true);
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), i0 = w.bal(insurerP());
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const { coverage, premium, a } = await termsOf(id);
    expect(a.offer.roles.insurer).toBe(w.insurer.i.did);
    const goods = (r.summary.goods_max_total as Money).amount;
    expect(coverage.amount).toBe(goods);
    expect(premium.amount).toBe(Math.max(1000, Math.round(goods / 100)));
    // курьер условий страховки не видит
    const iq = a.offer.quotes.find(x => x.issuer === a.offer.roles.insurer)!;
    expect(await openPart((iq.terms as Record<string, Json>).sealed, w.carrier.node.keys)).toBeNull();
    await allDeposits(id);
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await balanceIs(insurerP(), i0 + premium.amount);
    await balanceIs(shop(), s0 + goods - premium.amount);
    await balanceIs(me(), b0 - (r.summary.total_max as Money).amount);
  }, 120_000);

  test('груз потерян: покупателю всё назад, магазину возмещение из залога страховщика, виновный платит арбитру', async () => {
    w.setShopInsurance(true);
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), i0 = w.bal(insurerP()), c0 = w.bal(carrier());
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const { premium, fee, a } = await termsOf(id);
    const arb = w.arbiters.find(x => x.a.did === a.offer.roles.arbiter)!;
    const goods = (r.summary.goods_max_total as Money).amount;
    await allDeposits(id);
    await w.shop.node.fact(id, 'handed_over');
    await w.agent.deals.fact(id, 'disputed', { reason: 'посылка не пришла' });
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    await openDispute(new HttpChannel(arb.url), w.agent.keys, arb.a.did, id, 'посылка не пришла');
    const closed = closedEv(me(), id);
    expect((await arb.a.rule(id, { amounts: { seller: 0, carrier: 0, indemnity: goods }, forfeit: ['carrier'], reason: 'груз утерян при доставке' })).ok).toBe(true);
    await closed;
    await balanceIs(me(), b0);                                   // покупатель ничего не потерял
    await balanceIs(shop(), s0 + goods - premium.amount);        // возмещение минус взнос
    await balanceIs(insurerP(), i0 + premium.amount - goods);    // страховщик заплатил
    await balanceIs(carrier(), c0 - fee);                        // виновный оплатил арбитра
  }, 150_000);

  test('страховщик проверяет условия: возмещение без решения независимой стороны — отказ', async () => {
    const b = w.insurer.i.behavior();
    const insured = generateKeyPair(), buyer = generateKeyPair();
    const qr = await b.quote!({ id: 'q'.repeat(22), from: buyer.did, body: { coverage: { amount: 10000, currency: CUR }, insured: insured.did } } as unknown as Envelope);
    const roles = { buyer: buyer.did, seller: insured.did, insurer: w.insurer.i.did };
    const bad = createOffer(buyer, { profile: 'x', roles, ttlMs: 60_000, terms: { payment: { mode: 'chain-escrow', chain: w.chain.did, currency: CUR, keys: {}, pay_to: {},
      plan: { payer: 'buyer', refund_all: { not: { fact: 'x', by: 'buyer' } },
        payouts: [{ to: 'insurer', release: { fact: 'ok', by: 'buyer' }, from_deposit: 'seller' },
          // возмещение по слову самого застрахованного — страховщик не согласится
          { to: 'seller', release: { fact: 'lost', by: 'seller' }, from_deposit: 'insurer' }] } } as never } });
    await expect(b.accept!(bad, { roles: ['insurer'], myQuotes: [{ terms: qr.terms } as never] })).rejects.toThrow(/независимой/);
  }, 30_000);
});

describe('3г. отзывы и репутация', () => {
  test('после закрытия — отзывы о магазине и доставке; репутацию считает агент; подделку не принимают', async () => {
    const { signRecord, sendReview, RT_REVIEW } = await import('../../accord-core/src/index.ts');
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    // справка о закрытии — закрытие, подписанное валидатором сети: роли — одноразовые ключи, сумм нет
    const cert = await me().closureCert(id);
    expect(cert.sigs.length).toBe(1);
    expect(JSON.stringify(cert).includes(w.shop.node.did)).toBe(false);
    expect(JSON.stringify(cert).includes(String((r.summary.goods_max_total as Money).amount))).toBe(false);
    const rs = await w.agent.review({ agreement: id, role: 'seller', rating: 5, text: 'всё отлично' });
    await w.agent.review({ agreement: id, role: 'carrier', rating: 4, text: 'чуть задержался' });
    expect(rs.sent.length).toBe(2);                                     // копии — обоим индексаторам
    expect((await w.agent.log.list()).some(x => x.type === RT_REVIEW && (x.body as { role: string }).role === 'seller')).toBe(true);
    const rep = await w.agent.reputation(w.shop.node.did, w.trustedChains);
    expect(rep.reviewed_deals).toBeGreaterThanOrEqual(1);
    expect(rep.by_role.seller!.rating).toBeGreaterThan(0);
    // посторонний взял настоящую справку и котировку магазина, но ключа роли в сделке у него нет
    const liar = generateKeyPair();
    const body = { ...(rs.record.body as Record<string, unknown>), author_proof: { role: 'buyer', sig: (rs.record.body as { author_proof: { sig: string } }).author_proof.sig } };
    const fake = signRecord(liar, { seq: 0, prev: null, type: RT_REVIEW, body: body as never });
    await expect(sendReview(new HttpChannel(w.indexers[0]!.url), liar, w.indexers[0]!.ix.did, fake)).rejects.toThrow(/стороной/);
  });

  test('арбитр: по отзывам видно, в чью пользу он решает', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const arbiterDid = w.agent.deals.agreement(id)!.offer.roles.arbiter!;
    const arb = w.arbiters.find(x => x.a.did === arbiterDid)!;
    await linesOf(id, 2, 2);
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'не то' });
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    await openDispute(new HttpChannel(arb.url), w.agent.keys, arb.a.did, id, 'не то');
    const closed = closedEv(me(), id);
    await arb.a.rule(id, { amounts: { carrier: (r.summary.delivery as Money).amount }, forfeit: ['seller'], reason: 'прав покупатель' });
    await closed;
    const c = (await me().closureCert(id)).closure;
    expect(c.ruled).toBe(true);
    expect(c.forfeit).toEqual(['seller']);
    await w.agent.review({ agreement: id, role: 'arbiter', rating: 5, text: 'разобрался' });
    await w.shop.node.review({ agreement: id, role: 'arbiter', rating: 1, text: 'несправедливо' });   // магазин тоже — у него своя справка
    const rep = await w.agent.reputation(arb.a.did, w.trustedChains);
    expect(rep.ruled).toBe(1);
    expect(rep.arbiter_executor_share).toBe(0);         // проиграл исполнитель (магазин)
    expect(rep.by_role.arbiter!.deals).toBe(2);         // два автора — два отзыва по одному делу
  });
});


describe('3д. анонимный отзыв', () => {
  test('отзыв подписан одноразовым ключом роли: did покупателя нет ни в отзыве, ни у индексатора; два отзыва не связать; именной и анонимный по одной сделке — один голос', async () => {
    const { RT_REVIEW, computeReputation, fetchReviews } = await import('../../accord-core/src/index.ts');
    const deal = async () => {
      const r = await doBuy(q('paint-large'), 1);
      const id = r.agreementId as HashId;
      await w.shop.node.fact(id, 'handed_over');
      const closed = closedEv(me(), id);
      await w.agent.deals.fact(id, 'received');
      await closed;
      return id;
    };
    const [a, b] = [await deal(), await deal()];
    const before = (await w.agent.log.list()).length;
    const ra = await w.agent.review({ agreement: a, role: 'seller', rating: 2, text: 'краска густовата', anonymous: true });
    const rb = await w.agent.review({ agreement: b, role: 'seller', rating: 4, text: 'нормально', anonymous: true });
    expect(ra.sent.length).toBe(2);
    expect((await w.agent.log.list()).length).toBe(before);                 // в свой журнал не пишется
    for (const x of [ra, rb]) {
      expect(x.record.author).not.toBe(w.agent.did);
      expect(JSON.stringify(x.record)).not.toContain(w.agent.did);
    }
    expect(ra.record.author).not.toBe(rb.record.author);                   // разные сделки — разные ключи
    // у индексатора — отзывы с одноразовыми авторами; репутация считается так же
    const got = await fetchReviews(new HttpChannel(w.indexers[0]!.url), w.agent.keys, w.indexers[0]!.ix.did, w.shop.node.did);
    expect(got.some(x => x.sig === ra.record.sig && x.type === RT_REVIEW)).toBe(true);
    const only = (recs: unknown[]) => computeReputation(w.shop.node.did, recs, { trustedChains: w.trustedChains });
    expect(only([ra.record, rb.record]).reviewed_deals).toBe(2);
    // по сделке a написал ещё и именной отзыв — голос один, действует последний
    const named = await w.agent.review({ agreement: a, role: 'seller', rating: 5, text: 'передумал: всё хорошо' });
    const rep = only([ra.record, rb.record, named.record]);
    expect(rep.reviewed_deals).toBe(2);
    expect(rep.by_role.seller!.rating).toBe(4.5);
  });
});

describe('3д. аккредитация арбитров', () => {
  test('арбитры — из журнала аккредитора: у всех сторон одинаковый список', () => {
    const accredited = w.arbiters.map(x => x.a.did).sort();
    expect([...w.shopArbiterPolicy.arbiters].sort()).toEqual(accredited);
    expect([...w.carrierArbiterPolicy.arbiters].sort()).toEqual(accredited);
    expect(w.buyerArbiters.trusted.map(a => a.did).sort()).toEqual(accredited);
  });

  test('депозит в сети ниже минимума — заявка не принимается', async () => {
    const { Arbiter } = await import('../../accord-arbiter/src/index.ts');
    const cheap = await Arbiter.init(new URL('../.test-data/commerce/cheap-arbiter/', import.meta.url).pathname, { public_url: 'http://127.0.0.1:1', tariff: { currency: CUR, brackets: [{ upto: 100_000, fee: 0 }, { upto: null, fee: 1000 }] } });
    await cheap.node.connectChain(w.chain);
    try {
      await w.issue(cheap.did, 1000);
      await expect(cheap.applyForAccreditation({ accreditor: w.accreditor.did, url: w.accreditorUrl, stake: 1000, currency: CUR, name: 'дешёвый' })).rejects.toThrow(/депозит не меньше/);
    } finally { cheap.node.party?.close(); }
  });
});

describe('4. отказы', () => {
  test('нет столько товара', async () => {
    await expect(doBuy(q('paint-large'), 10_000)).rejects.toThrow(/нет варианта/);
    expect(logs.some(l => l.includes('out_of_stock'))).toBe(true);
  });
  test('покупатель вне зоны доставки', async () => {
    await expect(doBuy(q('paint-large'), 1, { zone: { lat_e6: 43_000_000, lon_e6: 131_900_000 } })).rejects.toThrow(/нет варианта/);
  });
  test('недоверенная сеть — стороны не соглашаются, деньги не тронуты', async () => {
    await quiet();
    const before = w.bal(me());
    const r = await doBuy(q('paint-large'), 1, { chain: { ...w.chain, did: generateKeyPair().did } });
    expect(r.ok).toBe(false);
    expect(r.refusals!.map(x => x.reason).join()).toMatch(/доверенную сеть/);
    expect(w.bal(me())).toBe(before);
  });
  test('план оплаты не по правилам профиля — отказ', async () => {
    const r = await doBuy(q('paint-large'), 1, { policy: { confirm_ms: 1, handover_ms: 999_999_999 } });
    expect(r.ok).toBe(false);
    expect(r.refusals!.map(x => x.reason).join()).toMatch(/план оплаты/);
  });
  test('не хватает денег — соглашение есть, но оплата не блокируется', async () => {
    // отдельный покупатель с паспортом и 1 ₽ в закрытом кошельке
    const poor = await newBuyer('poor', 100);
    for (const x of w.indexers) await poor.addIndexer(x.ix.did, x.url);
    try {
      await expect(buy(poor, { query: q('paint-large'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, log: s => logs.push(s) }))
        .rejects.toThrow(/недостаточно/);
      expect(poor.deals.agreements().length).toBe(1);             // соглашение заключено, а оплаты нет
      expect(poor.party!.wallet.balance(CUR)).toBe(100);
    } finally { poor.close(); }
  });
});

describe('5. обновление каталога', () => {
  test('магазин изменил цену — индексатор получил запись сам, квитанция пришла магазину, поиск видит новую цену', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const changed = structuredClone(w.shopData) as any;
    const hose = (changed.listings as { product_code: string; variants: { price: { amount: number } }[] }[]).find(l => l.product_code === 'hose-garden-1-2')!;
    hose.variants[0]!.price.amount = 77700;
    const shopGotReceipt = new Promise(res => { const off = w.shop.node.onReceipt(r => { if (r.indexer === w.indexers[0]!.ix.did && r.accepted.length) { off(); res(r); } }); });
    const { publishCatalog } = await import('../../accord-node/examples/shop/publish-catalog.ts');
    expect(await publishCatalog(w.shop.node, w.indexers[0]!.ix.did, 'goods', changed)).toBe(1);
    await shopGotReceipt;                                         // никаких «sync»: индексатор подписан на журнал магазина
    const { hits } = await w.agent.searchEverywhere(q('text-hose'));
    const mine = hits.filter(h => h.author === w.shop.node.did && h.indexer === w.indexers[0]!.ix.did);
    expect(mine.map(h => ((h.record.body as { variants: { price: { amount: number } }[] }).variants[0]!.price.amount))).toEqual([77700]);
  });
});

describe('5б. свой список узлов — без индексатора', () => {
  let friend: Agent;
  const shop2Url = () => w.shop2!.url;

  test('без доверенного аккредитора паспорт узла проверить нечем — узел не добавляется; индексатор узлом не добавить', async () => {
    friend = await newBuyer('friend', 2_000_000);
    await expect(friend.nodes.add(w.shop.url)).rejects.toThrow(/аккредитор/);
    friend.addAccreditor(w.accreditor.did, w.accreditorUrl);
    await expect(friend.nodes.add(w.indexers[0]!.url)).rejects.toThrow(/индексатор/);
    expect(friend.nodes.list()).toEqual([]);
  });

  test('магазины и доставку человек добавляет сам: агент сам проверяет паспорт, берёт схемы и журнал', async () => {
    const s = await friend.nodes.add(w.shop.url);
    expect(s.claims.legal_name).toBe('ООО «Пример-Хозтовары»');
    expect(Object.keys(s.claims).sort()).toEqual(['legal_name', 'organization']);   // раскрыто только то, что узел показывает всем
    await friend.nodes.add(w.carrier.url);
    await friend.nodes.add(shop2Url());
    expect(friend.indexers()).toEqual([]);
    expect(friend.nodes.schema('goods')).not.toBeNull();
    const { outcomes, hits } = await friend.searchEverywhere(q('paint-large'));
    expect(outcomes.map(o => o.own)).toEqual([true]);
    expect(new Set(hits.map(h => h.author))).toEqual(new Set([w.shop.node.did, w.shop2!.node.did]));
    expect(hits.every(h => h.own && h.url)).toBe(true);
  });

  test('покупка целиком по своему списку: магазин, доставка и арбитр без единого индексатора', async () => {
    const r = await buy(friend, { query: q('paint-large'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters, policy, log: s => logs.push(s) });
    expect(r.ok).toBe(true);
    const id = r.agreementId as HashId;
    const a = friend.deals.agreement(id)!;
    expect(a.offer.roles.seller).toBe(w.shop.node.did);
    expect(a.offer.roles.carrier).toBe(w.carrier.node.did);
    const closed = closedEv(friend.party!, id);
    await w.shop.node.fact(id, 'handed_over');
    await friend.deals.fact(id, 'received');
    await closed;
  }, 90_000);

  test('магазин изменил цену — запись приходит в свой список сама, по подписке на журнал магазина', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const changed = structuredClone(w.shopData) as any;
    (changed.listings as { product_code: string; variants: { price: { amount: number } }[] }[]).find(l => l.product_code === 'hose-garden-1-2')!.variants[0]!.price.amount = 88800;
    const came = new Promise<void>(res => { const off = friend.nodes.onChange(d => { if (d === w.shop.node.did) { off(); res(); } }); });
    const { publishCatalog } = await import('../../accord-node/examples/shop/publish-catalog.ts');
    await publishCatalog(w.shop.node, w.indexers[0]!.ix.did, 'goods', changed);
    await came;
    const { hits } = await friend.searchEverywhere(q('text-hose'));
    expect(hits.filter(h => h.author === w.shop.node.did).map(h => (h.record.body as { variants: { price: { amount: number } }[] }).variants[0]!.price.amount)).toEqual([88800]);
  });

  test('паспорт магазина отозван — он сразу выпадает и из своего списка (подписка на журнал верификатора)', async () => {
    const shop2 = w.shop2!.node;
    const gone = new Promise<string>(res => { const off = friend.nodes.onDropped((d, why) => { if (d === shop2.did) { off(); res(why); } }); });
    await w.verifier.revoke(shop2.credentialState()!.credential!.id, 'license_revoked');
    expect(await gone).toBe('паспорт отозван');
    expect(friend.nodes.get(shop2.did)!.dropped).toBe('паспорт отозван');
    const { hits } = await friend.searchEverywhere(q('paint-large'));
    expect(hits.some(h => h.author === shop2.did)).toBe(false);
  });
});

describe('6. отзыв паспорта', () => {
  test('паспорт второго магазина отозван — индексатор узнал сразу по WebSocket, магазин пропал из поиска', async () => {
    const shop2 = w.shop2!.node;
    const cred = shop2.credentialState()!.credential!;
    // паспорт отозван в 5б; индексатор узнаёт об этом по WebSocket, без опроса
    const ix = w.indexers[0]!.ix;
    if (!ix.participant(shop2.did)!.credential!.revoked) await new Promise<void>(res => { const off = ix.onRevoked(d => { if (d === shop2.did) { off(); res(); } }); });
    expect(ix.participant(shop2.did)!.credential!.revoked).toBe(true);
    const { hits } = await w.agent.searchEverywhere(q('paint-large'));
    expect(hits.some(h => h.author === shop2.did)).toBe(false);
    // в публичном журнале верификатора — только номер паспорта
    const pub = JSON.stringify(await w.verifier.log.list());
    expect(pub).toContain(cred.id);
    expect(pub).not.toContain(shop2.did);
    expect((await w.verifier.log.list()).every(r => r.type === RT.credentialRevoke)).toBe(true);
  });
});

describe('8. самовывоз', () => {
  // лампы есть в магазине на Центральной (краску к этому времени раскупили прошлые сценарии)
  const pickup = (extra: Partial<Parameters<typeof buy>[1]> = {}) => doBuy(q('warm-bulbs-near'), 2, { fulfillment: 'pickup', ...extra });
  const feeOf = (id: HashId) => { const a = w.agent.deals.agreement(id)!; const qq = a.offer.quotes.find(x => x.issuer === a.offer.roles.arbiter)!; return ((qq.terms as Record<string, Json>).fee as unknown as Money).amount; };
  const arbiterOf = (id: HashId) => w.arbiters.find(x => x.a.did === w.agent.deals.agreement(id)!.offer.roles.arbiter) ?? null;
  const funded = (id: string) => me().deal(id)?.lines.length ? Promise.resolve() : when(me(), e => e.escrow === id && e.kind === 'line').then(() => {});

  let firstPickup: HashId | null = null;
  test('сделка на двоих (и арбитр): без доставки и адреса, точка — магазин рядом, не склад', async () => {
    const r = await pickup();
    firstPickup = r.agreementId as HashId;
    expect(r.ok).toBe(true);
    const a = w.agent.deals.agreement(r.agreementId as HashId)!;
    expect(verifyAgreement(a).ok).toBe(true);
    expect(Object.keys(a.offer.roles).sort()).toEqual(['arbiter', 'buyer', 'seller']);
    const t = a.offer.terms as Record<string, Json>;
    expect(t.fulfillment).toBe('pickup');
    expect(t.address).toBeUndefined();
    expect(t.delivery).toBeUndefined();
    expect(((t.pickup as Record<string, Json>).at as Record<string, Json>).code).toBe('store-1');
    expect(r.summary.pickup_distance_m).toBeLessThan(15_000);
    const plan = (t.payment as { plan: { payouts: { to: string }[] } }).plan;
    expect(plan.payouts.map(p => p.to)).toEqual(['seller', 'arbiter']);
    await linesOf(r.agreementId as HashId, 1, 1);               // магазин внёс залог-гарантию — дальше меряем балансы
  }, 60_000);

  test('магазин без самовывоза отказывает; товар только на складе самовывозом не продаётся', async () => {
    const item = { product_code: 'lamp-e27-9w', sku: 'lamp-e27-9w-2700', quantity: 1 };
    await expect(w.agent.deals.requestQuote(w.shop2!.node.did, w.shop2!.url, { items: [item], fulfillment: 'pickup' })).rejects.toThrow(/самовывоза у нас нет/);
    await expect(w.agent.deals.requestQuote(w.shop.node.did, w.shop.url, { items: [{ product_code: 'screws-wood-4x40', sku: 'screws-wood-4x40-zn', quantity: 500 }], fulfillment: 'pickup' })).rejects.toThrow(/точке самовывоза/);
  });

  test('заказ готов → выдача у прилавка: встреча с телефоном покупателя → выплата магазину ровно по сроку', async () => {
    // сделка первого сценария не выдана и вернётся по сроку самовывоза — дождаться, чтобы её возврат не попал в замер
    if (firstPickup) await closedEv(shop(), firstPickup);
    await quiet();
    const before = { me: w.bal(me()), shop: w.bal(shop()) };
    const r = await pickup();
    const id = r.agreementId as HashId, goods = (r.summary.goods_max_total as Money).amount;
    await linesOf(id, 1, 1);                                    // магазин внёс залог-гарантию (плата арбитру, выплата 1)
    const buyerSees = when(me(), isFact(id, 'ready'));
    await w.shop.node.fact(id, 'ready');
    await buyerSees;                                            // агент сразу узнал: можно идти
    const closed = closedEv(shop(), id);
    expect((await handOutNear(id)).ok).toBe(true);
    const at = Date.now();
    await closed;
    expect(Date.now() - at).toBeGreaterThanOrEqual(policy.confirm_ms - 50);
    await balanceIs(shop(), before.shop + goods);               // гарантия вернулась
    await balanceIs(me(), before.me - goods);
  }, 60_000);

  test('покупатель проверил у прилавка и сам подтвердил «получил» — выплата сразу', async () => {
    const r = await pickup();
    expect(r.ok).toBe(true);
    const id = r.agreementId as HashId;
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    await handOutNear(id);
    // «сразу» — по сети, не по часам теста: выплата магазину в том же блоке, что и «получил», а не по сроку
    const sameBlock = new Promise<boolean>(res => { const off = w.chainNode.onBlock((_b, ev) => {
      const mine = ev.filter(e => e.kind === 'pescrow' && e.id === id).map(e => (e as { change: { kind: string; fact?: { event?: string } } }).change);
      const got = mine.some(c => c.kind === 'fact' && c.fact?.event === 'received');
      if (got) { off(); res(mine.some(c => c.kind === 'released')); }
    }); });
    const closed = closedEv(shop(), id);
    await w.agent.deals.fact(id, 'received');
    expect(await sameBlock).toBe(true);
    await closed;
  }, 60_000);

  test('не забрал к сроку — полный возврат; «выдано» без встречи с покупателем возврату не мешает', async () => {
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop());
    const r = await pickup();
    const id = r.agreementId as HashId;
    await funded(id);
    const fundedAt = Date.now();
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    await w.shop.node.fact(id, 'collected');                    // магазин пишет «выдано», а покупателя не было
    await closedEv(me(), id);
    expect(Date.now() - fundedAt).toBeGreaterThanOrEqual(policy.pickup_ms - 1000);
    await balanceIs(me(), b0);
    await balanceIs(shop(), s0);
  }, 60_000);

  test('спор после выдачи: залоги на выплату арбитра, решение — часть магазину, проигравший платит', async () => {
    // срок «тихой» выплаты магазину — минута: спор открывается после замера балансов, и под нагрузкой двух секунд не хватает
    policy.confirm_ms = 60_000;
    const r = await pickup().finally(() => { policy.confirm_ms = 2_000; });
    const id = r.agreementId as HashId;
    const arb = arbiterOf(id)!;
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    await handOutNear(id);
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop()), a0 = w.bal(arb.a.node.party!);
    await w.agent.deals.fact(id, 'disputed', { reason: 'дома увидел: банка без крышки' });
    expect((await disputeDeposit(w.agent, id)).ok).toBe(true);
    expect((await openDispute(new HttpChannel(arb.url), w.agent.keys, arb.a.did, id, 'дома увидел: банка без крышки')).status).toBe('open');
    const goods = (r.summary.goods_max_total as Money).amount, part = Math.floor(goods / 2);
    const closed = closedEv(me(), id);
    expect((await arb.a.rule(id, { amounts: { seller: part }, forfeit: ['seller'], reason: 'брак, половина стоимости' })).ok).toBe(true);
    await closed;
    await balanceIs(arb.a.node.party!, a0 + feeOf(id));
    await balanceIs(shop(), s0 + part);                         // гарантия магазина ушла арбитру
    await balanceIs(me(), b0 + goods - part);                   // остаток стоимости; свой залог (внесён после замера) вернулся
  }, 120_000);
});

describe('8б. отмена и возврат', () => {
  const pick = () => doBuy(q('warm-bulbs-near'), 2, { fulfillment: 'pickup' });
  const shopAt = () => ({ did: w.shop.node.did, url: w.shop.url });
  /** Строки сделки появились у покупателя (их вносит другая сторона). */
  const lockedFor = (id: string) => new Promise<void>(res => { const ok = () => (me().deal(id)?.lines.length ?? 0) > 0; if (ok()) return res(); const off = me().on(e => { if (e.escrow === id && ok()) { off(); res(); } }); });

  test('доставка: отмена до передачи — деньги назад сразу, а не по сроку; «передал» после отмены сеть не принимает', async () => {
    await quiet();
    const b0 = w.bal(me());
    // срок передачи — десять минут (правило у магазина и покупателя общее): если сделка закрылась в пределах теста, то по
    // отмене, а не по сроку — без замера времени
    policy.handover_ms = 600_000;
    const r = await doBuy(q('text-hose'), 1).finally(() => { policy.handover_ms = 8_000; });
    const id = r.agreementId as HashId;
    const closed = closedEv(me(), id);
    expect(me().deal(id)!.closed).toBe(false);
    expect((await cancelOrder(w.agent, id)).ok).toBe(true);
    await closed;
    await balanceIs(me(), b0);
    expect((await w.shop.node.fact(id, 'handed_over')).ok).toBe(false);
  }, 60_000);

  test('отмена после передачи не действует: заказ в пути, деньги ждут исполнения', async () => {
    const r = await doBuy(q('text-hose'), 1);
    const id = r.agreementId as HashId;
    expect((await w.shop.node.fact(id, 'handed_over')).ok).toBe(true);
    expect((await cancelOrder(w.agent, id)).ok).toBe(true);
    expect(me().deal(id)!.closed).toBe(false);
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    expect(me().deal(id)!.lines.some(l => l?.payout === 0 && (l.state === 'released' || l.state === 'claimed'))).toBe(true);
  }, 60_000);

  test('самовывоз: заказ готов, но ещё не выдан — отмена возвращает деньги', async () => {
    await quiet();
    const b0 = w.bal(me());
    const r = await pick();
    const id = r.agreementId as HashId;
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    const closed = closedEv(me(), id);
    await cancelOrder(w.agent, id);
    await closed;
    await balanceIs(me(), b0);
  }, 60_000);

  let bought: HashId;
  test('возврат: магазин блокирует сумму, покупатель приносит товар, терминал подтверждает приём — деньги покупателю; итог как до покупки', async () => {
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop());
    const r = await pick();
    bought = r.agreementId as HashId;
    await linesOf(bought, 1, 1);
    await w.shop.node.fact(bought, 'ready');
    await handOutNear(bought);
    const closed = closedEv(shop(), bought);
    await w.agent.deals.fact(bought, 'received');
    await closed;
    await expect(askReturn(w.agent, shopAt(), 'sha256:' + '0'.repeat(64) as HashId)).rejects.toThrow('нет');
    const o = await askReturn(w.agent, shopAt(), bought);
    expect(o.refund.amount).toBe((r.summary.goods_max_total as Money).amount);
    expect(JSON.stringify(o.quote.terms)).not.toContain(String(o.refund.amount));   // сумма запечатана для двоих
    const rid = await startReturn(w.agent, shopAt(), bought, o, w.chain);
    await lockedFor(rid);                                          // магазин сам заблокировал сумму возврата
    await expect(askReturn(w.agent, shopAt(), bought)).rejects.toThrow('уже оформлен');
    const [phone, counter] = proximityPair();
    const done = closedEv(me(), rid);
    const [ok, token] = await Promise.all([handBack(w.agent, rid, phone), acceptReturnAtCounter(w.shop.node, rid, counter)]);
    expect(token).not.toBeNull();
    expect(ok.ok).toBe(true);
    await done;
    await quiet();
    await balanceIs(me(), b0);
    await balanceIs(shop(), s0);
  }, 120_000);

  test('без подписи терминала «сдал» ничего не даёт; не принёс к сроку — сумма возврата снова у магазина', async () => {
    await quiet();
    const r = await pick();
    const id = r.agreementId as HashId;
    await linesOf(id, 1, 1);
    await w.shop.node.fact(id, 'ready');
    await handOutNear(id);
    const closed = closedEv(shop(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await quiet();
    const b0 = w.bal(me()), s0 = w.bal(shop());
    const o = await askReturn(w.agent, shopAt(), id);
    const rid = await startReturn(w.agent, shopAt(), id, o, w.chain);
    await lockedFor(rid);
    const done = closedEv(shop(), rid);
    await w.agent.deals.fact(rid, 'handed_back', {}, 'buyer');    // «сдал» без встречи с терминалом
    await done;                                                    // срок «принести» — разовый триггер сети
    await quiet();
    await balanceIs(me(), b0);
    await balanceIs(shop(), s0);
  }, 60_000);
});

// последним: отзыв аккредитации убирает арбитра из всех следующих сделок
describe('8в. таможня', () => {
  let th: Customs, thUrl: string, cn: Customs, cnUrl: string;
  const tariff = { currency: CUR, de_minimis: 0, rates: { '3209': 1_000 }, default_bp: 2_000 };
  beforeAll(async () => {
    const o1 = await w.org('Thai Customs', { legal_name: 'Thai Customs Department', customs: 'TH' }, n => { th = new Customs(n, { country: 'TH', tariff, term_ms: 15_000, chains: [w.chain.did], view: () => w.trustView() }); return { behavior: th.behavior(), extra: th.handlers() }; });
    const o2 = await w.org('China Customs', { legal_name: 'General Administration of Customs', customs: 'CN' }, n => { cn = new Customs(n, { country: 'CN', tariff: { ...tariff, de_minimis: 1_000_000_000 }, term_ms: 15_000, chains: [w.chain.did], view: () => w.trustView() }); return { behavior: cn.behavior(), extra: cn.handlers() }; });
    thUrl = o1.url; cnUrl = o2.url;
    w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);           // паспорт таможни проверяется по журналу аккредитора
    policy.handover_ms = 60_000;                                         // за границу срок передачи длиннее: в него входит растаможка
  });
  afterAll(() => { policy.handover_ms = 8_000; });
  const shopAt = () => ({ did: w.shop.node.did, url: w.shop.url });
  /** Покупка за границу: оплачено, магазин выписал счёт (коды HS и стоимость из своей учётной системы). */
  async function abroad(qty: number) {
    await quiet();
    const r = await doBuy(q('paint-large'), qty);
    const id = r.agreementId as HashId;
    const goods = (r.summary.goods_max_total as Money).amount;
    issueInvoice(w.shop.node, id, { origin: 'RU', currency: CUR, items: [{ code: 'paint-large', hs: '3209.10', qty, value: goods }] });
    return { id, goods };
  }

  test('пошлина по тарифу: агент сам посчитал, уплатил таможне, показал выпуск — только тогда магазин отправил', async () => {
    const { id, goods } = await abroad(2);
    expect((await shipAbroad(w.shop.node, id)).ok).toBe(false);                 // без выпуска через границу не отправляют
    const c0 = th.node.party!.wallet.balance(CUR), m0 = me().wallet.balance(CUR);
    const inv = await fetchInvoice(w.agent, shopAt(), id);
    const { release, duty } = await clearCustoms(w.agent, { did: th.did, url: thUrl }, inv, { country: 'TH', chain: w.chain });
    expect(duty).toBe(Math.round(goods * 0.1));
    expect(release.document.type).toBe('customs.release');
    await balanceIs(th.node.party!, c0 + duty);
    await balanceIs(me(), m0 - duty);
    expect((await showRelease(w.agent, shopAt(), id, release)).ok).toBe(true);
    const closed = closedEv(shop(), id);
    expect((await shipAbroad(w.shop.node, id)).ok).toBe(true);
    const buyerSees = when(me(), isFact(id, 'delivered'));
    await w.carrier.node.fact(id, 'delivered');
    await buyerSees;
    await w.agent.deals.fact(id, 'received');
    await closed;
  });

  test('посылка до беспошлинного порога — выпуск сразу, без оплаты; выпуск таможни страны, куда магазин не возит, — отказ', async () => {
    const { id } = await abroad(1);
    const inv = await fetchInvoice(w.agent, shopAt(), id);
    const m0 = me().wallet.balance(CUR);
    const { release, duty } = await clearCustoms(w.agent, { did: cn.did, url: cnUrl }, inv, { country: 'CN', chain: w.chain });
    expect(duty).toBe(0);
    expect(me().wallet.balance(CUR)).toBe(m0);
    await expect(showRelease(w.agent, shopAt(), id, release)).rejects.toThrow('в CN мы не отправляем');
    await expect(clearCustoms(w.agent, { did: th.did, url: thUrl }, inv, { country: 'CN', chain: w.chain })).rejects.toThrow('не таможня страны назначения');
    const c = closedEv(me(), id);
    await cancelOrder(w.agent, id);
    await c;
  });
});

describe('7. отзыв аккредитации арбитра', () => {
  test('за предвзятость: арбитр сразу выпадает у всех, депозит в сети изымается в пользу аккредитора', async () => {
    const arb = w.arbiters[0]!;
    const acc0 = w.openBal(w.accreditor.did as Did);
    // ждём события подписки, а не проверяем по кругу
    const out = () => !w.shopArbiterPolicy.arbiters.includes(arb.a.did) && !w.carrierArbiterPolicy.arbiters.includes(arb.a.did) && !w.buyerArbiters.trusted.some(a => a.did === arb.a.did);
    const gone = new Promise<void>(res => { const off = w.onTrustChange(() => { if (out()) { off(); res(); } }); });
    await w.accreditor.revoke(arb.a.did, 'предвзятые решения', new Date(), { slash: true });
    await gone;
    expect(w.openBal(w.accreditor.did as Did) - acc0).toBe(w.arbiterStake);   // депозит изъят операцией сети
    // следующая покупка: дешёвого арбитра больше нет, дорогой не проходит по потолку — сделка без арбитра;
    // страховка без арбитра невозможна (возмещение — по его решению), поэтому и без страховщика
    w.setShopInsurance(true);
    try {
      const r = await doBuy(q('paint-large'), 1);
      expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.arbiter).toBeUndefined();
      expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.insurer).toBeUndefined();
    } finally { w.setShopInsurance(false); }
  }, 60_000);
});

describe('голос человека (spec 07 §Голос человека, ADR 0057)', () => {
  test('метка человека: две сделки одного человека с магазином — один голос; метку не переложить в другой отзыв и о другом участнике', async () => {
    const { issueCredential } = await import('../../accord-core/src/index.ts');
    const { verifyReviewPerson } = await import('../../accord-chain/src/index.ts');
    // паспорт человека от верификатора, аккредитованного в сети; внесён в список анонимного лимита
    const vk = generateKeyPair();
    await w.accreditChain(vk.did, ['verifier']);
    const pp = issueCredential(vk, { subject: w.agent.party!.keys.did, kind: 'person', claims: { human: true } as never, ttlMs: 86_400_000 });
    expect((await w.agent.party!.wallet.enroll(pp)).ok).toBe(true);
    const deal = async () => {
      const r = await doBuy(q('paint-large'), 1);
      const id = r.agreementId as HashId;
      await w.shop.node.fact(id, 'handed_over');
      const closed = closedEv(me(), id);
      await w.agent.deals.fact(id, 'received');
      await closed;
      return id;
    };
    const [a, b] = [await deal(), await deal()];
    const ra = await w.agent.review({ agreement: a, role: 'seller', rating: 1, text: 'плохо', person: true });
    const rb = await w.agent.review({ agreement: b, role: 'seller', rating: 5, text: 'отлично', anonymous: true, person: true });
    const vals = w.trustedChains[0]!.validators;
    const na = await verifyReviewPerson(ra.record.body as never, vals), nb = await verifyReviewPerson(rb.record.body as never, vals);
    expect('nf' in na && 'nf' in nb && na.nf === nb.nf).toBe(true);          // именной и анонимный — одна метка человека
    const rep = await w.agent.reputation(w.shop.node.did, w.trustedChains);
    expect(rep.reviewed_deals).toBeGreaterThanOrEqual(2);
    expect(rep.people).toBe(1);
    expect(rep.people_rating).toBe(5);                                       // действует последний отзыв этого человека
    // метку не переложить: в отзыв о другой сделке или о другом участнике
    const body = ra.record.body as Record<string, unknown>;
    expect(await verifyReviewPerson({ ...body, agreement: b } as never, vals)).toEqual({ error: 'метка от другого отзыва' });
    expect(await verifyReviewPerson({ ...body, subject: w.carrier.node.did } as never, vals)).toEqual({ error: 'метка не о этом участнике' });
    // и в отзыв другой стороны той же сделки о том же участнике
    expect(await verifyReviewPerson({ ...body, author_proof: { ...(body.author_proof as object), role: 'carrier' } } as never, vals)).toEqual({ error: 'метка от другого отзыва' });
    // вторую метку о том же участнике не сделать (ADR 0060): номера k в схеме нет, другая nf не сходится с доказательством
    const person = body.person as { inputs: Record<string, unknown> };
    const { rateNullifier, hex } = await import('../../accord-chain/src/zk.ts');
    expect(await verifyReviewPerson({ ...body, person: { ...person, inputs: { ...person.inputs, nf: hex(rateNullifier(1n, person.inputs.scope as number, 1)) } } } as never, vals)).toEqual({ error: 'доказательство не проходит' });
  });
});

describe('подписка на отзывы (spec 07)', () => {
  test('репутация магазина пересчитывается в момент, когда индексатор принял новый отзыв', async () => {
    const updates: { reviewed_deals: number; rating: number | null }[] = [];
    let first!: () => void, next!: (n: number) => void;
    const ready = new Promise<void>(r => { first = r; });
    const changed = new Promise<number>(r => { next = r; });
    const stop = w.agent.watchReputation(w.shop.node.did, w.trustedChains, rep => {
      updates.push(rep);
      if (updates.length === 1) first(); else next(rep.reviewed_deals);
    });
    await ready;                                                             // прошлые отзывы пришли сразу
    const before = updates[0]!.reviewed_deals;
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    const closed = closedEv(me(), id);
    await w.agent.deals.fact(id, 'received');
    await closed;
    await w.agent.review({ agreement: id, role: 'seller', rating: 4, text: 'пришло вовремя' });
    expect(await changed).toBe(before + 1);                                  // новый отзыв — новая репутация, без запроса
    stop();
  });
});

describe('круг доверия (spec 07 §Круг доверия, ADR 0059)', () => {
  test('анонимный отзыв друг видит как отзыв своего круга и считает весомее; посторонний — только заглушку; чужой отзыв своим не назвать', async () => {
    const { rmSync } = await import('node:fs');
    const { serveParticipant, RT_REVIEW_CLAIM, verifyReviewClaim, reviewClaim } = await import('../../accord-core/src/index.ts');
    const mk = async (name: string) => { const d = new URL(`../.test-data/commerce/${name}/`, import.meta.url).pathname; rmSync(d, { recursive: true, force: true }); const a = await Agent.init(d); for (const x of w.indexers) await a.addIndexer(x.ix.did, x.url); return a; };
    const friend = await mk('circle-friend'), stranger = await mk('circle-stranger');
    // журнал покупателя раздаёт его шлюз (здесь — сервер участника)
    const srv = serveParticipant({ keys: w.agent.keys, handlers: w.agent.handlers(), log: w.agent.log, port: 0 });
    const meUrl = `http://127.0.0.1:${srv.port}`;
    try {
      w.agent.addToCircle({ did: friend.did, url: 'http://127.0.0.1:1', name: 'друг' });
      friend.addToCircle({ did: w.agent.did, url: meUrl, name: 'покупатель' });
      const before = (await friend.reputation(w.shop.node.did, w.trustedChains)).circle!;
      expect(before.weight).toBe(5);
      const seen: number[] = [];
      let hit!: () => void;
      const counted = new Promise<void>(r => { hit = r; });
      const stop = friend.watchReputation(w.shop.node.did, w.trustedChains, rep => { seen.push(rep.circle!.reviews); if (rep.circle!.reviews === before.reviews + 1) hit(); });
      const r = await doBuy(q('paint-large'), 1);
      const id = r.agreementId as HashId;
      await w.shop.node.fact(id, 'handed_over');
      const closed = closedEv(me(), id);
      await w.agent.deals.fact(id, 'received');
      await closed;
      const anon = await w.agent.review({ agreement: id, role: 'seller', rating: 1, text: 'краска расслоилась', anonymous: true });
      await counted;                                                          // отметка пришла по подписке на журнал — пересчёт сразу
      stop();
      const rep = await friend.reputation(w.shop.node.did, w.trustedChains);
      expect(rep.circle!.reviews).toBe(before.reviews + 1);
      expect(rep.circle!.weighted_rating!).toBeLessThanOrEqual(rep.rating!);  // плохой отзыв своего весит больше (равны, если все отзывы — от круга)
      // у постороннего — только заглушка: отметки он не видит, отзыв для него ничей
      const forStranger = (await stranger.readLog(w.agent.did, { url: meUrl })).records;
      expect(forStranger.some(x => x.type === RT_REVIEW_CLAIM)).toBe(false);
      const mine = (await friend.readLog(w.agent.did, { url: meUrl })).records.filter(x => x.type === RT_REVIEW_CLAIM).at(-1)!;
      expect(verifyReviewClaim(mine.body, w.agent.did, anon.record)).toBe(true);
      // назвать своим чужой отзыв нельзя: связь подписывает ключ роли из той сделки
      expect(verifyReviewClaim(mine.body, stranger.did, anon.record)).toBe(false);
      expect(() => reviewClaim(anon.record, stranger.keys, stranger.did)).toThrow();
    } finally { srv.stop(true); friend.close(); stranger.close(); }
  });
});

describe('сотрудник организации (spec 01 §Сотрудники организации, ADR 0063)', () => {
  test('курьер получает ключ роли одной сделки: встреча и «доставлено» с его устройства; по закрытию ключ снят', async () => {
    const courier = generateKeyPair(), stranger = generateKeyPair();
    const node = w.carrier.node;
    node.addStaff(courier.did, 'курьер смены');
    // чужое устройство поручений не получает
    const bad = watchStaffTasks(w.carrier.url, stranger, node.did);
    await expect(bad.ready).rejects.toThrow(/не наш сотрудник/);
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    let onAssign!: (t: StaffTask) => void, onRelease!: (e: string) => void;
    const got = new Promise<StaffTask>(res => { onAssign = t => { if (t.escrow === id) res(t); }; });
    const released = new Promise<string>(res => { onRelease = res; });
    const phoneOfCourier = watchStaffTasks(w.carrier.url, courier, node.did, { onAssign: t => onAssign(t), onRelease: e => onRelease(e) });
    await phoneOfCourier.ready;
    await w.shop.node.fact(id, 'handed_over');
    await node.assign(id, courier.did, { task: { note: 'подъезд 2' } });
    const t = await got;
    expect(t.role).toBe('carrier');
    expect(t.key.did).not.toBe(node.did);                                  // ключ сделки, не ключ организации
    expect(t.task).toEqual({ note: 'подъезд 2' });
    // второе устройство того же сотрудника (или переподключение) сразу получает действующие поручения
    const again = watchStaffTasks(w.carrier.url, courier, node.did);
    await again.ready;
    expect(again.task(id)?.key.did).toBe(t.key.did);
    again.close();
    const dev = [phoneOfCourier];
    // у двери: устройство курьера вызывает телефон покупателя, затем подаёт факт в сеть своим подключением
    const [door, phone] = proximityPair();
    const [{ token }] = await Promise.all([
      requestMeeting(door, { key: t.key, role: t.role, with: 'buyer', escrow: id, peerKey: t.peers.buyer! }),
      w.agent.answerMeeting(phone, x => x.escrow === id),
    ]);
    const closed = closedEv(carrier(), id);
    const client = await ChainClient.connect(w.chain.url, courier, w.chain.chain);
    try {
      const res = await sendFact(client, t.key, { escrow: id, role: t.role, event: 'delivered', data: { cosign: token as unknown as Json } });
      expect(res.ok).toBe(true);
    } finally { client.close(); }
    await closed;                                                           // покупатель молчит — выплата по сроку
    expect(await released).toBe(id);                                        // сделка закрыта — поручение снято
    expect(dev[0]!.task(id)).toBeUndefined();
    expect(node.duties()[id]).toBeUndefined();
    node.removeStaff(courier.did);
    for (const s of dev) s.close();
  }, 90_000);
});

describe('скрытый отзыв (spec 07 §Скрытый отзыв, ADR 0064)', () => {
  test('билеты по закрытым сделкам; отзыв доказывает билет, не называя сделку; один билет — один голос; подделку не принять', async () => {
    const { verifyHiddenReview } = await import('../../accord-chain/src/index.ts');
    const deal = async () => {
      const r = await doBuy(q('paint-large'), 1);
      const id = r.agreementId as HashId;
      await w.shop.node.fact(id, 'handed_over');
      const closed = closedEv(me(), id);
      await w.agent.deals.fact(id, 'received');
      await closed;
      return id;
    };
    const open = (await doBuy(q('paint-large'), 1)).agreementId as HashId;
    await expect(w.agent.ticket(open, 'seller')).rejects.toThrow(/не закрыта/);   // билет — только по закрытой сделке
    await w.shop.node.fact(open, 'handed_over');
    const closedOpen = closedEv(me(), open);
    await w.agent.deals.fact(open, 'received');
    await closedOpen;
    const ids = [open, await deal(), await deal()];
    for (const id of ids) expect((await w.agent.ticket(id, 'seller')).ok).toBe(true);   // при закрытии каждой сделки
    // второй билет по той же сделке сеть не примет
    const { signTx } = await import('../../accord-chain/src/index.ts');
    const dup = await me().client.sendTx(signTx(me().keyFor(ids[0]!), { chain: me().client.chain, type: 'review.ticket', body: { escrow: ids[0]!, role: 'buyer', subject_role: 'seller', subject: w.shop.node.did, link: null, secret_hash: '0x01' } as never }));
    expect(dup.ok).toBe(false);
    const ra = await w.agent.hiddenReview({ agreement: ids[1]!, rating: 2, text: 'долго собирали' });
    expect(ra.sent.length).toBeGreaterThan(0);
    const json = JSON.stringify(ra.record);
    for (const id of ids) expect(json.includes(id)).toBe(false);              // сделка не названа
    expect(ra.record.author).not.toBe(w.agent.did);
    const v = await verifyHiddenReview(ra.record, w.trustedChains);
    expect(v.ok).toBe(true);
    // пересмотр тем же билетом — тот же голос, действует последний; другой билет — другой голос
    await sleep(5);
    const rb = await w.agent.hiddenReview({ agreement: ids[1]!, rating: 4, text: 'собрали, всё на месте' });
    const rc = await w.agent.hiddenReview({ agreement: ids[2]!, rating: 5, text: 'отлично' });
    const vb = await verifyHiddenReview(rb.record, w.trustedChains), vc = await verifyHiddenReview(rc.record, w.trustedChains);
    expect(vb.ok && v.ok && vb.nf === v.nf).toBe(true);
    expect(vc.ok && v.ok && vc.nf !== v.nf).toBe(true);
    const rep = await w.agent.reputation(w.shop.node.did, w.trustedChains);
    expect(rep.hidden).toEqual({ reviews: 2, rating: 4.5 });
    // доказательство не переложить: другой текст, другой участник, недоверенная сеть
    const { signRecord } = await import('../../accord-core/src/index.ts');
    const k = generateKeyPair(), body = ra.record.body as Record<string, unknown>;
    const forged = signRecord(k, { seq: 0, prev: null, type: 'accord.review.hidden', body: { ...body, text: 'ужасно' } as never });
    expect(await verifyHiddenReview(forged, w.trustedChains)).toEqual({ ok: false, errors: ['доказательство от другого отзыва'] });
    expect(await verifyHiddenReview(ra.record, [])).toEqual({ ok: false, errors: ['блок не подтверждён валидаторами доверенной сети'] });
    const other = signRecord(k, { seq: 0, prev: null, type: 'accord.review.hidden', body: { ...body, subject: w.carrier.node.did } as never });
    expect(await verifyHiddenReview(other, w.trustedChains)).toEqual({ ok: false, errors: ['билет не о этом участнике'] });
  });
});

describe('пачка копий паспорта (spec 09 §Пачка копий паспорта, ADR 0065)', () => {
  test('каждому проверяющему — своя копия на свой ключ: предъявления не связать; отзыв паспорта отзывает и копии', async () => {
    const { TrustFeed, verifyPresentation, requestCredentialCopies } = await import('../../accord-core/src/index.ts');
    const feed = new TrustFeed(generateKeyPair(), { [w.accreditor.did]: w.accreditorUrl }, { verifiers: true });
    await feed.start();
    try {
      const a = await newBuyer('copies', 1000);
      const base = a.credentialState()!.credential!;
      expect(await a.requestCredentialCopies(3)).toBe(3);
      const r1 = generateKeyPair(), r2 = generateKeyPair();
      const e1 = a.presentCopy(r1.did, ['human']), e2 = a.presentCopy(r2.did, ['human']);
      const v1 = verifyPresentation(e1, feed.view, { self: r1.did }), v2 = verifyPresentation(e2, feed.view, { self: r2.did });
      if (!v1.ok || !v2.ok) throw new Error(JSON.stringify([v1, v2].map(v => v.ok || v.errors)));
      expect(v1.claims).toEqual({ human: true });
      // общего у двух предъявлений — только раскрытое и верификатор
      expect(new Set([v1.holder, v2.holder, a.did]).size).toBe(3);
      expect(v1.credential.id).not.toBe(v2.credential.id);
      expect(v1.credential.digests.some(d => v2.credential.digests.includes(d))).toBe(false);
      expect(v1.credential.issued_at).toBe(v2.credential.issued_at);                       // сутки, а не миг выдачи
      expect(v1.credential.issued_at <= base.issued_at || v1.credential.issued_at.endsWith('T00:00:00.000Z')).toBe(true);
      expect(Date.parse(v1.credential.expires_at)).toBeLessThanOrEqual(Date.parse(base.expires_at));
      expect(a.presentCopy(r1.did, ['human']).from).toBe(e1.from);                         // тому же — та же копия
      // копии просит только владелец паспорта
      const thief = generateKeyPair();
      await expect(requestCredentialCopies(new HttpChannel(w.verifierUrl), thief, w.verifier.did, { credential: base, disclosures: [], keys: [generateKeyPair().did] })).rejects.toThrow(/владелец/);
      // отзыв паспорта: копии отзываются той же записью
      const revoked = new Promise<void>(res => { const off = feed.onChange(() => { if (feed.view.isCredentialRevoked(w.verifier.did, v1.credential.id)) { off(); res(); } }); });
      await w.verifier.revoke(base.id, 'утерян');
      await revoked;
      expect(verifyPresentation(a.presentCopy(r2.did, ['human']), feed.view, { self: r2.did }).ok).toBe(false);
      await expect(a.requestCredentialCopies(1)).rejects.toThrow(/отозван/);
    } finally { feed.stop(); }
  });
});

describe('якорь вслепую (spec 09 §Якорь, ADR 0067)', () => {
  test('аккредитор не видит номера: тот же документ — тот же якорь, другой — другой; номер в открытую не принимается', async () => {
    const { requestAnchor, request, createEnvelope, MT_ANCHOR_REQUEST, MT_ANCHOR } = await import('../../accord-core/src/index.ts');
    const sent: Envelope[] = [];
    const ch = { send: (e: Envelope) => { sent.push(e); return new HttpChannel(w.accreditorUrl).send(e); } };
    const k = w.verifier.keys, acc = w.accreditor.did;
    const a1 = await requestAnchor(ch, k, acc, { sphere: 'hire', country: 'TH', number: '1 2345 67890 12 3' });
    const a2 = await requestAnchor(ch, k, acc, { sphere: 'hire', country: 'TH', number: '1234567890123' });
    const b = await requestAnchor(ch, k, acc, { sphere: 'hire', country: 'TH', number: '1234567890124' });
    const c = await requestAnchor(ch, k, acc, { sphere: 'board', country: 'TH', number: '1234567890123' });
    expect(a1).toBe(a2);                                  // ослепление каждый раз новое, якорь тот же
    expect(new Set([a1, b, c]).size).toBe(3);
    expect(a1.startsWith('anchor:hire:')).toBe(true);
    // в запросах — только сфера и случайная точка: ни номера, ни страны, и два запроса одного номера не похожи
    const bodies = sent.map(e => JSON.stringify(e.body));
    for (const e of sent) expect(Object.keys(e.body as object).sort()).toEqual(['blinded', 'sphere']);
    for (const s of bodies) expect(s).not.toContain('1234567890');
    expect(bodies[0]).not.toBe(bodies[1]);
    // номер в открытую аккредитор не берёт; неаккредитованному — отказ
    await expect(request(new HttpChannel(w.accreditorUrl), k, createEnvelope(k, { to: acc, type: MT_ANCHOR_REQUEST, body: { sphere: 'hire', country: 'TH', number: '1234567890123' } }), MT_ANCHOR)).rejects.toThrow(/blinded/);
    await expect(requestAnchor(new HttpChannel(w.accreditorUrl), generateKeyPair(), acc, { sphere: 'hire', country: 'TH', number: '1234567890123' })).rejects.toThrow(/аккредитованному/);
  });
});
