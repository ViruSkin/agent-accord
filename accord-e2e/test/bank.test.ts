// Оплата со счёта в банке-эмитенте (ADR 0102): у покупателя в кошельке ничего нет — банк выпускает недостающее
// в момент блокировки оплаты и списывает с его счёта; магазин выводит выручку на свой счёт в том же банке.
import { expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(180_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HashId } from '../../accord-core/src/index.ts';
import type { DealEvent, Party } from '../../accord-chain/src/index.ts';
import { Agent, type QueryTemplate } from '../../accord-agent/src/index.ts';
import { buy } from '../../accord-agent/examples/commerce/buy.ts';
import { Issuer, MemoryAccounts, issuerServe, cashOut, type IssuerRef } from '../../accord-issuer/src/index.ts';
import { Gateway, coreTools, HitBook } from '../../accord-gateway/src/index.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

let w: World, buyer: Agent, srv: ReturnType<typeof issuerServe>, bankRef: IssuerRef;
const accounts = new MemoryAccounts();
const q = (name: string) => JSON.parse(readFileSync(join(REPO('accord-agent'), `examples/queries/${name}.json`), 'utf8')) as QueryTemplate;
const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
const spent = (did: string) => -accounts.statement.filter(s => s.holder === did && s.amount < 0).reduce((s, x) => s + x.amount, 0);

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/bank/', import.meta.url).pathname });
  // эмитент мира — банк: у клиентов счета в батах, с них — выпуск в момент оплаты, на них — вывод
  const bank = new Issuer(w.issuer, accounts, { currencies: [CUR] });
  srv = issuerServe(bank, 0, '127.0.0.1', 'Банк-эмитент');
  const ref = bankRef = { did: bank.did, url: `http://127.0.0.1:${srv.port}` };
  buyer = await Agent.init(new URL('../.test-data/bank/buyer/', import.meta.url).pathname);
  await buyer.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Клиент Банка', birth_date: '1988-03-04' });
  const decided = buyer.awaitCredential();
  await w.approveLast();
  await decided;
  for (const x of w.indexers) await buyer.addIndexer(x.ix.did, x.url);
  await buyer.connectChain(w.chain);
  accounts.open(buyer.did, CUR, 5_000_000);
  buyer.setBankAccount(ref);
  accounts.open(w.shop.node.did, CUR);
});
afterAll(() => { srv?.stop(true); buyer?.close(); w?.stop(); });

test('кошелёк пуст — оплата со счёта в момент блокировки; сделка закрыта; магазин выводит выручку на свой счёт', async () => {
  expect(buyer.party!.wallet.balance(CUR)).toBe(0);
  const r = await buy(buyer, { query: q('paint-large'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters,
    policy: w.policy });
  expect(r.refusals ?? []).toEqual([]);
  expect(r.ok).toBe(true);
  const id = r.agreementId as HashId;
  // банк списал ровно заблокированное, в кошельке ничего не осталось
  expect(spent(buyer.did)).toBeGreaterThan(0);
  expect(accounts.balance(buyer.did, CUR)).toBe(5_000_000 - spent(buyer.did));
  expect(buyer.party!.wallet.balance(CUR)).toBe(0);

  const shop = w.shop.node.party!, before = shop.wallet.balance(CUR);
  const closed = when(buyer.party!, e => e.escrow === id && e.kind === 'closed');
  await w.shop.node.fact(id, 'handed_over');
  await buyer.deals.fact(id, 'received');
  await closed;
  const line = shop.myLines(id)[0]!.opening!.cap;
  await shop.wallet.waitBalance(CUR, before + line);
  // магазин выводит выручку: в сети гашение без имени держателя, банк зачисляет по секрету
  expect(await cashOut(shop, bankRef, line, CUR)).toEqual({ amount: line, currency: CUR });
  expect(accounts.balance(w.shop.node.did, CUR)).toBe(line);
  // остаток у покупателя (если был) — тоже на счёт
  const rest = buyer.party!.wallet.balance(CUR);
  if (rest > 0) { await buyer.cashOut(rest, CUR); expect(buyer.party!.wallet.balance(CUR)).toBe(0); }
});

test('на счёте не хватает — оплата не блокируется, счёт не тронут', async () => {
  const left = accounts.balance(buyer.did, CUR)!;
  expect(accounts.debit(buyer.did, left - 100, CUR, 'test')).toBe(true);      // почти всё потратили вне сети
  await expect(buy(buyer, { query: q('paint-large'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters,
    policy: w.policy })).rejects.toThrow(/не хватает/);
  expect(accounts.balance(buyer.did, CUR)).toBe(100);
});

test('шлюз для ИИ: задать банк, пополнить кошелёк со счёта, вывести на счёт — всё с подтверждением человека', async () => {
  const gw = await Gateway.init(new URL('../.test-data/bank/gw/', import.meta.url).pathname);
  try {
    await gw.agent.connectChain(w.chain);
    accounts.open(gw.agent.did, CUR, 50_000);
    const tools = coreTools(gw, new HitBook());
    const run = (name: string, args: Record<string, unknown> = {}) => tools.find(t => t.name === name)!.run(args) as Promise<Record<string, unknown>>;
    const approve = async (r: Record<string, unknown>) => { const id = String(r.confirmation); await gw.decide(id, true); return gw.confirmation(id)!.status; };
    expect(await run('accord_money')).toEqual({ wallet: {}, bank: null });
    await expect(run('accord_cash_out', { amount: 100, currency: CUR })).rejects.toThrow(/счёт в банке не задан/);
    const set = await run('accord_bank_set', { ...bankRef });
    expect(gw.agent.bankAccount()).toBeNull();                      // без человека ничего не меняется
    expect(await approve(set)).toBe('confirmed');
    expect(gw.agent.bankAccount()).toEqual(bankRef);
    await approve(await run('accord_bank_fund', { amount: 30_000, currency: CUR }));
    expect(gw.agent.party!.wallet.balance(CUR)).toBe(30_000);
    expect(accounts.balance(gw.agent.did, CUR)).toBe(20_000);
    await expect(run('accord_cash_out', { amount: 40_000, currency: CUR })).rejects.toThrow(/в кошельке меньше/);
    await approve(await run('accord_cash_out', { amount: 30_000, currency: CUR }));
    expect(accounts.balance(gw.agent.did, CUR)).toBe(50_000);
    expect((await run('accord_money')).wallet).toEqual({});
  } finally { gw.agent.close(); }
});
