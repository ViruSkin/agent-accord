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
  buy(w.agent, { query, quantity, zone: order.zone, address: order.address, ledger: { did: w.ledger.did, url: w.ledgerUrl }, arbiters: w.buyerArbiters, policy, log: s => logs.push(s), ...extra });

/** Все изменения по сделкам покупателя приходят по подписке на леджер. */
const agentHub = new Set<(u: EscrowUpdate) => void>();
const onAgent = (fn: (u: EscrowUpdate) => void) => { agentHub.add(fn); return () => agentHub.delete(fn); };
let stopAgentWatch: () => void = () => {};

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/commerce/', import.meta.url).pathname, policy, second: true, buyerFunds: 5_000_000 });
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
  /** Дождаться залогов-гарантий магазина и доставки (они вносятся сами по событию «оплата заблокирована»). */
  const bondsOf = (id: HashId) => new Promise<void>(res => {
    const check = () => { const e = w.ledger.escrow(id); return !!e && ['seller', 'carrier'].every(r => (e.deposits ?? []).some(d => d.role === r)); };
    if (check()) return res();
    const off = onAgent(u => { if (u.escrow?.id === id && u.change.kind === 'deposit' && check()) { off(); res(); } });
  });
  /** Плата арбитру по сделке — из плана оплаты в соглашении. */
  const feeOf = (id: HashId) => (w.agent.deals.agreement(id)!.offer.terms as { payment: { payouts: { to: string; cap: number }[] } }).payment.payouts.find(p => p.to === 'arbiter')!.cap;
  const arbiterOf = (id: HashId) => { const d = w.agent.deals.agreement(id)!.offer.roles.arbiter; return w.arbiters.find(x => x.a.did === d) ?? null; };

  test('дорогой арбитр отсеян потолками сторон до жребия; плата — по тарифу от суммы сделки', async () => {
    const { tariffFee } = await import('../../aox-core/src/index.ts');
    const r = await doBuy(q('paint-large'), 1);
    const a = w.agent.deals.agreement(r.agreementId as HashId)!;
    const t = a.offer.terms as { arbiter_quotes: { issuer: string }[]; total_max: { amount: number } };
    expect(t.arbiter_quotes.length).toBe(2);                         // котировки обоих общих — для проверки отсева
    expect(a.offer.roles.arbiter).toBe(w.arbiters[0]!.a.did);       // 10% у второго — выше потолка 5%
    expect(feeOf(r.agreementId as HashId)).toBe(tariffFee(w.arbiterTariffs[0]!, t.total_max.amount));
    // без спора плата арбитру отменяется, гарантии возвращаются — покупатель платит только за товар и доставку
    const id = r.agreementId as HashId;
    await bondsOf(id);
    const before = w.rub(w.agent.did), s0 = w.rub(w.shop.node.did), c0 = w.rub(w.carrier.node.did);
    await w.shop.node.fact(id, 'handed_over');
    const e = await w.agent.deals.fact(id, 'received');
    expect(e.state).toBe('settled');
    expect(e.payouts.find(p => p.role === 'arbiter')!.cancelled).toBe(true);
    expect(e.deposits.every(d => d.returned === d.amount)).toBe(true);
    expect(w.rub(w.agent.did)).toBe(before);
    expect(w.rub(w.shop.node.did) - s0).toBe(e.payouts.find(p => p.role === 'seller')!.paid! + feeOf(id));
    expect(w.rub(w.carrier.node.did) - c0).toBe(e.payouts.find(p => p.role === 'carrier')!.paid! + feeOf(id));
  });

  test('спор: залоги сторон → доказательства → решение; проигравший платит арбитру, залог победителя возвращается', async () => {
    const { openDispute, sendEvidence, HttpChannel, generateKeyPair } = await import('../../aox-core/src/index.ts');
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const arb = arbiterOf(id)!;
    // магазин и доставка сами внесли залог-гарантию, как только оплата заблокирована
    await bondsOf(id);
    const e0 = w.ledger.view(w.ledger.escrow(id)!);
    expect(e0.deposits.map(d => [d.role, d.amount]).sort()).toEqual([['carrier', feeOf(id)], ['seller', feeOf(id)]]);
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    const b0 = w.rub(w.agent.did), s0 = w.rub(w.shop.node.did), c0 = w.rub(w.carrier.node.did), a0 = w.rub(arb.a.did);
    // покупатель: спор, залог (плата арбитру), заявление
    await w.agent.deals.fact(id, 'disputed', { reason: 'одна банка помята' });
    await w.agent.deals.deposit(id, feeOf(id));
    expect((await openDispute(new HttpChannel(arb.url), w.agent.keys, arb.a.did, id, 'одна банка помята, краска вытекла')).status).toBe('open');
    // магазин оспаривает: его залог-гарантия уже в сделке, он объясняет
    expect((await sendEvidence(new HttpChannel(arb.url), w.shop.node.keys, arb.a.did, id, 'упаковали по правилам')).evidence.length).toBe(1);
    await expect(sendEvidence(new HttpChannel(arb.url), generateKeyPair(), arb.a.did, id, 'x')).rejects.toThrow(/не сторона/);
    // решение: прав покупатель — магазину 0, доставке полностью; залог магазина удержан (он платит арбитру)
    const closed = when(onAgent, u => u.escrow?.id === id && u.change.kind === 'closed');
    const v = await arb.a.rule(id, { amounts: { carrier: 24000 }, forfeit: ['seller'], reason: 'брак упаковки магазина' });
    expect(v.state).toBe('settled');
    expect((await closed).escrow.state).toBe('settled');
    expect(w.rub(arb.a.did) - a0).toBe(feeOf(id));               // арбитр получил плату
    expect(w.rub(w.shop.node.did) - s0).toBe(0);                     // магазин: 0 за товар, гарантия удержана (внесена раньше)
    expect(w.rub(w.carrier.node.did) - c0).toBe(24000 + feeOf(id)); // доставке — по решению и вернулась гарантия
    expect(w.rub(w.agent.did) - b0).toBe(v.locked - 24000);        // вернулось всё, кроме доставки; свой залог — тоже
    await expect(arb.a.rule(id, { amounts: {}, reason: 'снова' })).rejects.toThrow(/окончательно/);
  });

  test('общего арбитра нет: сделка без арбитра, если никто не требует; спор — только мировым исходом', async () => {
    const { generateKeyPair } = await import('../../aox-core/src/index.ts');
    const stranger = generateKeyPair();
    const r = await doBuy(q('paint-large'), 1, { arbiters: { trusted: [{ did: stranger.did, url: w.arbiters[0]!.url }] } });
    expect(r.ok).toBe(true);
    const id = r.agreementId as HashId;
    expect(w.agent.deals.agreement(id)!.offer.roles.arbiter).toBeUndefined();
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'не тот оттенок' });
    // мировой исход: все трое подписали одно и то же
    const s0 = w.rub(w.shop.node.did);
    await w.agent.deals.fact(id, 'settlement', { seller: 100000, carrier: 24000 });
    await w.shop.node.fact(id, 'settlement', { seller: 100000, carrier: 24000 });
    const closed = when(onAgent, u => u.escrow?.id === id && u.change.kind === 'closed');
    await w.carrier.node.fact(id, 'settlement', { seller: 100000, carrier: 24000 });
    expect((await closed).escrow.state).toBe('settled');
    expect(w.rub(w.shop.node.did) - s0).toBe(100000);
  });

  test('у покупателя потолок ниже платы всех общих арбитров — сделка без арбитра (никто не требует)', async () => {
    const r = await doBuy(q('paint-large'), 1, { arbiters: { trusted: w.buyerArbiters.trusted, fee_cap: { bp: 1, max: 100 } } });
    expect(r.ok).toBe(true);
    expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.arbiter).toBeUndefined();
  });

  test('магазин требует арбитра, а общего нет — покупка не состоится', async () => {
    const { generateKeyPair } = await import('../../aox-core/src/index.ts');
    w.shopArbiterPolicy.require_arbiter = true;
    try {
      await expect(doBuy(q('paint-large'), 1, { arbiters: { trusted: [{ did: generateKeyPair().did, url: w.arbiters[0]!.url }] } })).rejects.toThrow(/нет варианта/);
      expect(logs.some(l => l.includes('общего арбитра'))).toBe(true);
    } finally { w.shopArbiterPolicy.require_arbiter = false; }
  });
});

describe('3в. залог-гарантия', () => {
  test('магазин не внёс гарантию (нет денег) — к сроку передачи покупателю возвращается всё', async () => {
    // деньги магазина на время уходят, чтобы гарантию внести было нечем
    const all = w.rub(w.shop.node.did);
    w.ledger.transfer(w.shop.node.did, w.accreditor.did as Did, all, 'RUB');
    try {
      const before = w.rub(w.agent.did);
      const r = await doBuy(q('text-hose'), 1);
      const refunded = when(onAgent, u => u.escrow?.id === r.agreementId && u.change.kind === 'closed');
      await w.shop.node.fact(r.agreementId as HashId, 'handed_over');      // даже передав заказ, без гарантии сделка не держится
      const u = await refunded;
      expect(u.escrow.state).toBe('refunded');
      expect(u.escrow.id).toBe(r.agreementId as HashId);
      expect(u.escrow.refunded).toBe(u.escrow.locked);                  // вернулось всё, что покупатель заблокировал
      expect(u.escrow.deposits.filter(d => d.role === 'seller')).toEqual([]);
      void before;
    } finally { w.ledger.mint(w.shop.node.did, all, 'RUB'); }
  });
});

describe('3г. отзывы и репутация', () => {
  test('после закрытия — отзывы о магазине и доставке; репутацию считает агент; поддельный отзыв не принимается', async () => {
    const { computeReputation, signRecord, signClosure, generateKeyPair, sendReview, HttpChannel, RT_REVIEW } = await import('../../aox-core/src/index.ts');
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const closed = when(onAgent, u => u.escrow?.id === id && u.change.kind === 'closed');
    await w.shop.node.fact(id, 'handed_over');
    await w.agent.deals.fact(id, 'received');
    expect((await closed).escrow.closure?.state).toBe('settled');      // справка пришла вместе с событием
    expect(w.agent.closure(id)).not.toBeNull();                         // и сохранена у агента
    // в справке — роли и доли, но не цены
    expect(JSON.stringify(w.agent.closure(id))).not.toContain('149000');
    const rs = await w.agent.review({ agreement: id, role: 'seller', rating: 5, text: 'всё отлично' });
    await w.agent.review({ agreement: id, role: 'carrier', rating: 4, text: 'чуть задержался' });
    expect(rs.sent.length).toBe(2);                                     // копии — обоим индексаторам
    // отзыв лежит в журнале покупателя
    expect((await w.agent.log.list()).some(x => x.type === RT_REVIEW && (x.body as { role: string }).role === 'seller')).toBe(true);
    const rep = await w.agent.reputation(w.shop.node.did, [w.ledger.did]);
    expect(rep.reviewed_deals).toBeGreaterThanOrEqual(1);
    expect(rep.by_role.seller!.rating).toBeGreaterThan(0);
    // поддельный отзыв: посторонний и самодельная справка — индексатор не принимает
    const liar = generateKeyPair();
    const fakeClosure = signClosure(liar, { agreement: id, roles: { buyer: liar.did, seller: w.shop.node.did }, state: 'settled', disputed: true, ruled: false, settled_by_agreement: false, shares: {}, closed_at: new Date().toISOString() });
    const fake = signRecord(liar, { seq: 0, prev: null, type: RT_REVIEW, body: { subject: w.shop.node.did, role: 'seller', agreement: id, rating: 1, text: 'ужас', closure: fakeClosure } as never });
    await expect(sendReview(new HttpChannel(w.indexers[0]!.url), liar, w.indexers[0]!.ix.did, fake)).rejects.toThrow(/леджер/);
    expect(computeReputation(w.shop.node.did, [fake], { trustedLedgers: [w.ledger.did] }).reviewed_deals).toBe(0);
  });

  test('арбитр: по отзывам видно, в чью пользу он решает', async () => {
    const { openDispute, HttpChannel } = await import('../../aox-core/src/index.ts');
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const arbiterDid = w.agent.deals.agreement(id)!.offer.roles.arbiter!;
    const arb = w.arbiters.find(x => x.a.did === arbiterDid)!;
    const payouts = (w.agent.deals.agreement(id)!.offer.terms as { payment: { payouts: { to: string; cap: number }[] } }).payment.payouts;
    const fee = payouts.find(p => p.to === 'arbiter')!.cap, delivery = payouts.find(p => p.to === 'carrier')!.cap;
    await w.shop.node.fact(id, 'handed_over');
    await w.carrier.node.fact(id, 'delivered');
    await w.agent.deals.fact(id, 'disputed', { reason: 'не то' });
    await w.agent.deals.deposit(id, fee);
    await openDispute(new HttpChannel(arb.url), w.agent.keys, arb.a.did, id, 'не то');
    const closed = when(onAgent, u => u.escrow?.id === id && u.change.kind === 'closed');
    await arb.a.rule(id, { amounts: { carrier: delivery }, forfeit: ['seller'], reason: 'прав покупатель' });
    const c = (await closed).escrow.closure!;
    expect(c.ruled).toBe(true);
    expect(c.shares).toEqual(expect.objectContaining({ seller: 0, carrier: 10000 }));
    await w.agent.review({ agreement: id, role: 'arbiter', rating: 5, text: 'разобрался' });
    // магазин тоже оставляет отзыв об арбитре (у узла есть своя справка)
    await w.shop.node.review({ agreement: id, role: 'arbiter', rating: 1, text: 'несправедливо' });
    const rep = await w.agent.reputation(arb.a.did, [w.ledger.did]);
    expect(rep.ruled).toBe(1);
    expect(rep.arbiter_executor_share).toBe(0.5);       // магазину 0, доставке полностью
    expect(rep.by_role.arbiter!.deals).toBe(2);         // два автора — два отзыва по одному делу
  });
});

describe('3в-стр. страховка груза', () => {
  /** Дождаться залогов ролей — они вносятся сами по событию «оплата заблокирована». */
  const depositsOf = (id: HashId, roles: string[]) => new Promise<void>(res => {
    const check = () => { const e = w.ledger.escrow(id); return !!e && roles.every(r => (e.deposits ?? []).some(d => d.role === r)); };
    if (check()) return res();
    const off = onAgent(u => { if (u.escrow?.id === id && u.change.kind === 'deposit' && check()) { off(); res(); } });
  });
  const planOf = (id: HashId) => (w.agent.deals.agreement(id)!.offer.terms as { payment: { payouts: { to: string; cap: number; from_deposit?: string }[] } }).payment.payouts;
  const ALL = ['seller', 'carrier', 'insurer'];
  afterAll(() => w.setShopInsurance(false));

  test('магазин страхует груз: взнос из его залога, покупатель платит столько же, депозит страховщика вернулся', async () => {
    w.setShopInsurance(true);
    const b0 = w.rub(w.agent.did), s0 = w.rub(w.shop.node.did), i0 = w.rub(w.insurer.i.did);
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const a = w.agent.deals.agreement(id)!;
    expect(a.offer.roles.insurer).toBe(w.insurer.i.did);
    const premium = planOf(id).find(p => p.to === 'insurer')!.cap;
    const coverage = planOf(id).find(p => p.from_deposit === 'insurer')!.cap;
    const goods = planOf(id).find(p => p.to === 'seller' && !p.from_deposit)!.cap;
    expect(coverage).toBe(goods);                                       // покрытие — стоимость груза
    expect(premium).toBe(Math.max(1000, Math.round(goods / 100)));     // 1%, не меньше 10 ₽
    await depositsOf(id, ALL);
    expect(w.ledger.escrow(id)!.locked).toBe((r.summary.total_max as { amount: number }).amount);   // страховка не в счёт покупателя
    const closed = when(onAgent, u => u.escrow?.id === id && u.change.kind === 'closed');
    await w.shop.node.fact(id, 'handed_over');
    await w.agent.deals.fact(id, 'received');
    await closed;
    expect(w.rub(w.insurer.i.did) - i0).toBe(premium);
    expect(w.rub(w.shop.node.did) - s0).toBe(goods - premium);
    expect(b0 - w.rub(w.agent.did)).toBe((r.summary.total_max as { amount: number }).amount);
  });

  test('груз потерян при доставке: арбитр решает — покупателю всё назад, магазину возмещение из депозита страховщика', async () => {
    const { openDispute, HttpChannel } = await import('../../aox-core/src/index.ts');
    w.setShopInsurance(true);
    const b0 = w.rub(w.agent.did), s0 = w.rub(w.shop.node.did), i0 = w.rub(w.insurer.i.did), c0 = w.rub(w.carrier.node.did);
    const r = await doBuy(q('paint-large'), 1);
    const id = r.agreementId as HashId;
    const arb = w.arbiters.find(x => x.a.did === w.agent.deals.agreement(id)!.offer.roles.arbiter)!;
    const fee = planOf(id).find(p => p.to === 'arbiter')!.cap, premium = planOf(id).find(p => p.to === 'insurer')!.cap;
    const goods = planOf(id).find(p => p.to === 'seller' && !p.from_deposit)!.cap;
    await depositsOf(id, ALL);
    await w.shop.node.fact(id, 'handed_over');
    await w.agent.deals.fact(id, 'disputed', { reason: 'посылка не пришла' });
    await w.agent.deals.deposit(id, fee);
    await openDispute(new HttpChannel(arb.url), w.agent.keys, arb.a.did, id, 'посылка не пришла');
    const closed = when(onAgent, u => u.escrow?.id === id && u.change.kind === 'closed');
    // доставка потеряла груз: ей ничего, её залог — арбитру; магазину из оплаты 0, но возмещение
    await arb.a.rule(id, { amounts: { seller: 0, carrier: 0, indemnity: goods }, forfeit: ['carrier'], reason: 'груз утерян при доставке' });
    const c = (await closed).escrow;
    expect(c.state).toBe('settled');
    expect(w.rub(w.agent.did)).toBe(b0);                                // покупатель ничего не потерял
    expect(w.rub(w.shop.node.did) - s0).toBe(goods - premium);          // возмещение минус взнос
    expect(w.rub(w.insurer.i.did) - i0).toBe(premium - goods);          // страховщик заплатил
    expect(w.rub(w.carrier.node.did) - c0).toBe(-fee);                  // виновный оплатил арбитра
  });

  test('страховщик проверяет условия: возмещение без решения независимой стороны — отказ', async () => {
    const { createOffer, generateKeyPair } = await import('../../aox-core/src/index.ts');
    const b = w.insurer.i.behavior();
    const insured = generateKeyPair(), buyer = generateKeyPair();
    const qt = { coverage: { amount: 10000, currency: 'RUB' }, premium: { amount: 1000, currency: 'RUB' }, insured: insured.did };
    const roles = { buyer: buyer.did, seller: insured.did, insurer: w.insurer.i.did };
    const bad = createOffer(buyer, { profile: 'x', roles, ttlMs: 60_000, terms: { payment: { mode: 'escrow', ledger: w.ledger.did, payer: 'buyer', currency: 'RUB', refund_all: { not: { fact: 'x', by: 'buyer' } },
      payouts: [{ to: 'insurer', cap: 1000, release: { fact: 'ok', by: 'buyer' }, from_deposit: 'seller' },
        // возмещение по слову самого застрахованного — страховщик не согласится
        { to: 'seller', cap: 10000, release: { fact: 'lost', by: 'seller' }, from_deposit: 'insurer' }] } as never } });
    await expect(b.accept!(bad, { roles: ['insurer'], myQuotes: [{ terms: qt } as never] })).rejects.toThrow(/независимой/);
  });
});

describe('3д. аккредитация арбитров', () => {
  test('арбитры — из журнала аккредитора: у всех сторон одинаковый список', () => {
    const accredited = w.arbiters.map(x => x.a.did).sort();
    expect([...w.shopArbiterPolicy.arbiters].sort()).toEqual(accredited);
    expect(w.buyerArbiters.trusted.map(a => a.did).sort()).toEqual(accredited);
  });

  test('депозит ниже минимума — заявка не принимается', async () => {
    const { Arbiter } = await import('../../aox-arbiter/src/index.ts');
    const cheap = await Arbiter.init(new URL('../.test-data/commerce/cheap-arbiter/', import.meta.url).pathname, { public_url: 'http://127.0.0.1:1', tariff: { bp: 100, min: 0, max: 1000, currency: 'RUB' } });
    w.ledger.mint(cheap.did, 1000, 'RUB');
    await expect(cheap.applyForAccreditation({ accreditor: w.accreditor.did, url: w.accreditorUrl, ledger: { did: w.ledger.did, url: w.ledgerUrl }, stake: 1000, currency: 'RUB', name: 'дешёвый' })).rejects.toThrow(/депозит не меньше/);
  });

  test('отзыв аккредитации за предвзятость: арбитр сразу выпадает у всех, депозит изымается', async () => {
    const arb = w.arbiters[0]!;
    const acc0 = w.rub(w.accreditor.did);
    // ждём события подписки, а не проверяем по кругу
    const out = () => !w.shopArbiterPolicy.arbiters.includes(arb.a.did) && !w.carrierArbiterPolicy.arbiters.includes(arb.a.did) && !w.buyerArbiters.trusted.some(a => a.did === arb.a.did);
    const gone = new Promise<void>(res => { const off = w.onTrustChange(() => { if (out()) { off(); res(); } }); });
    await w.accreditor.revoke(arb.a.did, 'предвзятые решения', new Date(), { slash: true });
    await gone;
    expect(w.rub(w.accreditor.did) - acc0).toBe(w.arbiterStake);          // депозит изъят
    // следующая покупка: дешёвого арбитра больше нет, дорогой не проходит по потолку — сделка без арбитра;
    // страховка без арбитра невозможна (возмещение — по его решению), поэтому и без страховщика
    w.setShopInsurance(true);
    const r = await doBuy(q('paint-large'), 1);
    w.setShopInsurance(false);
    expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.arbiter).toBeUndefined();
    expect(w.agent.deals.agreement(r.agreementId as HashId)!.offer.roles.insurer).toBeUndefined();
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
