// Сквозные сценарии торговли: настоящий код всех репозиториев, общение по HTTP.
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unseal, verifyAgreement, RT, type HashId, type Did, type EscrowUpdate } from '../../aox-core/src/index.ts';
import { Agent, type QueryTemplate } from '../../aox-agent/src/index.ts';
import { buy } from '../../aox-agent/examples/commerce/buy.ts';
import { startWorld, REPO, type World } from '../src/world.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const q = (name: string) => JSON.parse(readFileSync(join(REPO('aox-agent'), `examples/queries/${name}.json`), 'utf8')) as QueryTemplate;
const order = JSON.parse(readFileSync(join(REPO('aox-agent'), 'examples/commerce/order.json'), 'utf8'));
const screws: QueryTemplate = { schema: 'goods', type: 'commerce.listing', filters: [{ path: 'sale_unit', op: 'eq', value: 'weight' }] };
const policy = { confirm_ms: 800, handover_ms: 1500 };

let w: World;
const logs: string[] = [];
const doBuy = (query: QueryTemplate, quantity: number, extra: Partial<Parameters<typeof buy>[1]> = {}) =>
  buy(w.agent, { query, quantity, zone: order.zone, address: order.address, ledger: { did: w.ledger.did, url: w.ledgerUrl }, arbiter: { did: w.arbiter.did, url: w.arbiterUrl }, policy, log: s => logs.push(s), ...extra });

/** Все изменения по сделкам покупателя приходят по подписке на леджер. */
const agentHub = new Set<(u: EscrowUpdate) => void>();
const onAgent = (fn: (u: EscrowUpdate) => void) => { agentHub.add(fn); return () => agentHub.delete(fn); };
let stopAgentWatch: () => void = () => {};

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/commerce/', import.meta.url).pathname, policy, second: true });
  stopAgentWatch = await w.agent.deals.watchLedger(w.ledger.did, w.ledgerUrl, { escrow: u => agentHub.forEach(fn => fn(u)) });
});
afterAll(() => { stopAgentWatch(); w?.stop(); });

describe('1. паспорта и регистрация', () => {
  test('индексаторы приняли участников с паспортами организаций', () => {
    const names = (i: number) => w.indexers[i]!.ix.participants().map(p => p.claims.legal_name).sort();
    expect(names(0)).toEqual(['ООО «Второй-Пример»', 'ООО «Пример-Доставка»', 'ООО «Пример-Хозтовары»']);
    expect(names(1)).toEqual(['ООО «Пример-Доставка»', 'ООО «Пример-Хозтовары»']);
  });
  test('у покупателя паспорт человека', () => {
    expect(w.agent.credentialState()?.status).toBe('approved');
    expect(w.agent.credentialState()?.disclosures?.map(d => d.name)).toContain('age_over_18');
  });
});

describe('2. поиск', () => {
  test('везде, с проверкой ответов; второй индексатор не знает второй магазин', async () => {
    const { outcomes, hits } = await w.agent.searchEverywhere(q('paint-large'));
    expect(outcomes.every(o => o.errors.length === 0)).toBe(true);
    expect(new Set(hits.map(h => h.author)).size).toBe(2);
    const cmp = Agent.compare(outcomes);
    expect(cmp.length).toBe(1);
    expect(cmp[0]!.indexer).toBe(w.indexers[1]!.ix.did);
  });
});

/** Ждать событие, а не опрашивать: промис разрешается в момент, когда пришло нужное изменение. */
function when(subscribe: (fn: (u: EscrowUpdate) => void) => () => void, pred: (u: EscrowUpdate) => boolean): Promise<EscrowUpdate> {
  return new Promise(res => { const off = subscribe(u => { if (pred(u)) { off(); res(u); } }); });
}
const isFact = (id: HashId, event: string) => (u: EscrowUpdate) => u.escrow?.id === id && u.change.kind === 'fact' && u.change.fact.event === event;

describe('3. покупка', () => {
  test('стороны узнают об оплате и фактах друг друга сразу — без запросов к леджеру', async () => {
    const agentListeners = new Set<(u: EscrowUpdate) => void>();
    const r = await doBuy(q('paint-large'), 1, { fund: false });
    const id = r.agreementId as HashId;
    const stopAgent = await w.agent.deals.watch(u => agentListeners.forEach(fn => fn(u)));
    const onAgent = (fn: (u: EscrowUpdate) => void) => { agentListeners.add(fn); return () => agentListeners.delete(fn); };
    const shopSees = when(f => w.shop.node.onEscrow(f), u => u.escrow?.id === id && u.change.kind === 'opened');
    await w.agent.deals.fund(id);
    expect((await shopSees).escrow.state).toBe('locked');                      // магазин узнал о блокировке сам
    const carrierSees = when(f => w.carrier.node.onEscrow(f), isFact(id, 'handed_over'));
    await w.shop.node.fact(id, 'handed_over');
    expect((await carrierSees).change.kind).toBe('fact');                      // курьер узнал, что можно забирать
    const buyerSees = when(onAgent, isFact(id, 'delivered'));
    await w.carrier.node.fact(id, 'delivered');
    await buyerSees;                                                           // покупатель узнал о доставке
    const closed = when(f => w.shop.node.onEscrow(f), u => u.escrow?.id === id && u.change.kind === 'closed');
    await w.agent.deals.fact(id, 'received');
    expect((await closed).escrow.state).toBe('settled');
    stopAgent();
  });

  test('весовой товар: дешевле во втором магазине, но туда нет доставки — берётся первый; выплаты по факту', async () => {
    const before = { me: w.rub(w.agent.did), shop: w.rub(w.shop.node.did), carrier: w.rub(w.carrier.node.did) };
    const shopSawLock = when(f => w.shop.node.onEscrow(f), u => u.change.kind === 'opened');
    const r = await doBuy(screws, 500);
    expect(r.ok).toBe(true);
    expect(logs.some(l => l.includes('нет доставки'))).toBe(true);
    const id = r.agreementId as HashId;
    const a = w.agent.deals.agreement(id)!;
    expect(a.offer.roles.seller).toBe(w.shop.node.did);
    expect(verifyAgreement(a).ok).toBe(true);

    // адрес видит только перевозчик
    const addr = (a.offer.terms as { address: never }).address;
    await expect(unseal(addr, w.shop.node.keys)).rejects.toThrow();
    expect(await unseal(addr, w.carrier.node.keys)).toEqual(order.address);

    // магазин узнал о блокировке оплаты сам (событие пришло во время покупки)
    expect((await shopSawLock).escrow.id).toBe(id);
    const goods = Math.ceil(42000 * 512 / 1000);   // 512 г по 420 ₽/кг
    await w.shop.node.fact(id, 'picked', { amount: goods, weight_g: 512 });
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'picked_up');
    await w.carrier.node.fact(id, 'delivered');
    const e = await w.agent.deals.fact(id, 'received');
    expect(e.state).toBe('settled');
    const delivery = e.payouts.find(p => p.role === 'carrier')!.paid!;
    expect(e.payouts.find(p => p.role === 'seller')!.paid).toBe(goods);
    expect(w.rub(w.shop.node.did) - before.shop).toBe(goods);
    expect(w.rub(w.carrier.node.did) - before.carrier).toBe(delivery);
    expect(before.me - w.rub(w.agent.did)).toBe(goods + delivery);
  });

  test('покупатель молчит после «доставлено» — выплата ровно по сроку', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    await w.shop.node.fact(id, 'handed_over');
    const closed = when(onAgent, u => u.escrow?.id === id && u.change.kind === 'closed');
    await w.carrier.node.fact(id, 'delivered');
    const deliveredAt = Date.now();
    const u = await closed;                                     // событие пришло само в момент срока
    expect(u.escrow.state).toBe('settled');
    expect(Date.now() - deliveredAt).toBeGreaterThanOrEqual(policy.confirm_ms - 50);
  });

  test('спор — автоматической выплаты нет, средства ждут', async () => {
    const r = await doBuy(q('warm-bulbs-near'), 2);
    const id = r.agreementId as HashId;
    const changes: string[] = [];
    const off = onAgent(u => { if (u.escrow?.id === id) changes.push(u.change.kind); });
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'не тот товар' });
    // проверяем ОТСУТСТВИЕ события: тесту приходится переждать срок (в самой программе ожидания нет)
    await sleep(policy.confirm_ms + 300);
    off();
    expect(changes).not.toContain('payout');
    expect(changes).not.toContain('closed');
    expect(w.ledger.escrow(id)!.state).toBe('locked');
  });

  test('магазин не передал заказ в срок — полный возврат', async () => {
    const before = w.rub(w.agent.did);
    const refunded = when(onAgent, u => u.change.kind === 'closed' && u.escrow.state === 'refunded');
    const r = await doBuy(q('text-hose'), 1);
    expect(w.rub(w.agent.did)).toBeLessThan(before);
    const u = await refunded;                                   // событие пришло само в момент срока
    expect(u.escrow.id).toBe(r.agreementId as HashId);
    expect(w.rub(w.agent.did)).toBe(before);
  });
});

describe('3б. арбитр', () => {
  test('спор → заявление и доказательства → решение арбитра → леджер выплачивает по решению сразу', async () => {
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const a = w.agent.deals.agreement(id)!;
    expect(a.offer.roles.arbiter).toBe(w.arbiter.did);
    expect(verifyAgreement(a).ok && verifyAgreement(a)).toBeTruthy();
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    // покупатель: спор в леджер и заявление арбитру
    const { openDispute, sendEvidence, HttpChannel } = await import('../../aox-core/src/index.ts');
    await w.agent.deals.fact(id, 'disputed', { reason: 'одна банка помята' });
    const opened = await openDispute(new HttpChannel(w.arbiterUrl), w.agent.keys, w.arbiter.did, id, 'одна банка помята, краска частично вытекла');
    expect(opened.status).toBe('open');
    // магазин отвечает арбитру
    const c = await sendEvidence(new HttpChannel(w.arbiterUrl), w.shop.node.keys, w.arbiter.did, id, 'упаковали по правилам, повреждение при доставке');
    expect(c.evidence.length).toBe(1);
    // посторонний к делу не допущен
    const stranger = (await import('../../aox-core/src/index.ts')).generateKeyPair();
    await expect(sendEvidence(new HttpChannel(w.arbiterUrl), stranger, w.arbiter.did, id, 'x')).rejects.toThrow(/не сторона/);
    // решение: магазину 1000 ₽, доставке 0, остаток (с ценой доставки) — покупателю
    const before = w.rub(w.agent.did), shopBefore = w.rub(w.shop.node.did);
    const closed = when(onAgent, u => u.escrow?.id === id && u.change.kind === 'closed');
    const view = await w.arbiter.rule(id, { amounts: { seller: 100000 }, reason: 'повреждение при доставке; магазину — частично' });
    expect(view.state).toBe('settled');
    expect((await closed).escrow.state).toBe('settled');          // покупатель узнал сразу
    expect(w.rub(w.shop.node.did) - shopBefore).toBe(100000);
    expect(w.rub(w.agent.did) - before).toBe(view.locked - 100000);
    expect(w.arbiter.case(id)?.status).toBe('ruled');
    await expect(w.arbiter.rule(id, { amounts: { seller: 1 }, reason: 'снова' })).rejects.toThrow();
  });

  test('арбитр не из списка доверенных — магазин и доставка не соглашаются', async () => {
    const fake = (await import('../../aox-core/src/index.ts')).generateKeyPair();
    const r = await doBuy(q('paint-large'), 1, { arbiter: { did: fake.did, url: w.arbiterUrl } });
    expect(r.ok).toBe(false);
    expect(r.refusals!.map(x => x.reason).join()).toMatch(/доверенных|арбитр/);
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
  test('недоверенный леджер — стороны не соглашаются, деньги не тронуты', async () => {
    const before = w.rub(w.agent.did);
    const r = await doBuy(q('paint-large'), 1, { ledger: { did: w.agent.did, url: w.ledgerUrl } });
    expect(r.ok).toBe(false);
    expect(r.refusals!.map(x => x.reason).join()).toMatch(/доверенный леджер/);
    expect(w.rub(w.agent.did)).toBe(before);
  });
  test('план оплаты не по правилам профиля — отказ', async () => {
    const r = await doBuy(q('paint-large'), 1, { policy: { confirm_ms: 1, handover_ms: 999_999_999 } });
    expect(r.ok).toBe(false);
    expect(r.refusals!.map(x => x.reason).join()).toMatch(/план оплаты/);
  });
  test('не хватает денег — соглашение есть, но оплата не блокируется', async () => {
    const poor = w.rub(w.agent.did);
    w.ledger.transfer(w.agent.did, w.accreditor.did as Did, poor - 100, 'RUB');
    await expect(doBuy(q('paint-large'), 1)).rejects.toThrow(/insufficient_funds/);
    w.ledger.mint(w.agent.did, poor, 'RUB');
  });
});

describe('5. обновление каталога', () => {
  test('магазин изменил цену — индексатор получил запись сам, квитанция пришла магазину, поиск видит новую цену', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const changed = structuredClone(w.shopData) as any;
    const hose = (changed.listings as { product_code: string; variants: { price: { amount: number } }[] }[]).find(l => l.product_code === 'hose-garden-1-2')!;
    hose.variants[0]!.price.amount = 77700;
    const shopGotReceipt = new Promise(res => { const off = w.shop.node.onReceipt(r => { if (r.indexer === w.indexers[0]!.ix.did && r.accepted.length) { off(); res(r); } }); });
    const { publishCatalog } = await import('../../aox-node/examples/shop/publish-catalog.ts');
    expect(await publishCatalog(w.shop.node, w.indexers[0]!.ix.did, 'goods', changed)).toBe(1);
    await shopGotReceipt;                                         // никаких «sync»: индексатор подписан на журнал магазина
    const { hits } = await w.agent.searchEverywhere(q('text-hose'));
    const mine = hits.filter(h => h.author === w.shop.node.did && h.indexer === w.indexers[0]!.ix.did);
    expect(mine.map(h => ((h.record.body as { variants: { price: { amount: number } }[] }).variants[0]!.price.amount))).toEqual([77700]);
  });
});

describe('6. отзыв паспорта', () => {
  test('паспорт второго магазина отозван — индексатор узнаёт сразу по WebSocket, магазин пропадает из поиска', async () => {
    const shop2 = w.shop2!.node;
    const cred = shop2.credentialState()!.credential!;
    const gone = new Promise<string>(res => { const off = w.indexers[0]!.ix.onRevoked((d, why) => { if (d === shop2.did) { off(); res(why); } }); });
    await w.verifier.revoke(cred.id, 'license_revoked');
    expect(await gone).toBe('паспорт отозван');   // пришло по WebSocket, без опроса
    const { hits } = await w.agent.searchEverywhere(q('paint-large'));
    expect(hits.some(h => h.author === shop2.did)).toBe(false);
    // в публичном журнале верификатора — только номер паспорта
    const pub = JSON.stringify(await w.verifier.log.list());
    expect(pub).toContain(cred.id);
    expect(pub).not.toContain(shop2.did);
    expect((await w.verifier.log.list()).every(r => r.type === RT.credentialRevoke)).toBe(true);
  });
});
