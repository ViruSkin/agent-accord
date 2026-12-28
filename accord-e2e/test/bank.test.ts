// Payment from an account at the issuing bank (ADR 0102): the buyer's wallet is empty — the bank mints what is missing
// at the moment the payment is locked and debits the buyer's account; the shop withdraws its revenue to its own account at the same bank.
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
  // the world's issuer is a bank: clients have accounts in baht; minting at the moment of payment is from them, withdrawal is to them
  const bank = new Issuer(w.issuer, accounts, { currencies: [CUR] });
  srv = issuerServe(bank, 0, '127.0.0.1', 'Issuing bank');
  const ref = bankRef = { did: bank.did, url: `http://127.0.0.1:${srv.port}` };
  buyer = await Agent.init(new URL('../.test-data/bank/buyer/', import.meta.url).pathname);
  await buyer.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Bank Client', birth_date: '1988-03-04' });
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

test('the wallet is empty — payment from the account at the moment of locking; the deal is closed; the shop withdraws its revenue to its account', async () => {
  expect(buyer.party!.wallet.balance(CUR)).toBe(0);
  const r = await buy(buyer, { query: q('paint-large'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters,
    policy: w.policy });
  expect(r.refusals ?? []).toEqual([]);
  expect(r.ok).toBe(true);
  const id = r.agreementId as HashId;
  // the bank debited exactly the locked amount, nothing is left in the wallet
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
  // the shop withdraws its revenue: in the network it is a redemption without the holder's name, the bank credits it by the secret
  expect(await cashOut(shop, bankRef, line, CUR)).toEqual({ amount: line, currency: CUR });
  expect(accounts.balance(w.shop.node.did, CUR)).toBe(line);
  // the buyer's remainder (if any) also goes to the account
  const rest = buyer.party!.wallet.balance(CUR);
  if (rest > 0) { await buyer.cashOut(rest, CUR); expect(buyer.party!.wallet.balance(CUR)).toBe(0); }
});

test('not enough in the account — the payment is not locked, the account is untouched', async () => {
  const left = accounts.balance(buyer.did, CUR)!;
  expect(accounts.debit(buyer.did, left - 100, CUR, 'test')).toBe(true);      // almost everything was spent outside the network
  await expect(buy(buyer, { query: q('paint-large'), quantity: 1, zone: order.zone, address: order.address, chain: w.chain, arbiters: w.buyerArbiters,
    policy: w.policy })).rejects.toThrow(/insufficient/);
  expect(accounts.balance(buyer.did, CUR)).toBe(100);
});

test('gateway for the AI: set the bank, top up the wallet from the account, cash out to the account — all with the person\'s confirmation', async () => {
  const gw = await Gateway.init(new URL('../.test-data/bank/gw/', import.meta.url).pathname);
  try {
    await gw.agent.connectChain(w.chain);
    accounts.open(gw.agent.did, CUR, 50_000);
    const tools = coreTools(gw, new HitBook());
    const run = (name: string, args: Record<string, unknown> = {}) => tools.find(t => t.name === name)!.run(args) as Promise<Record<string, unknown>>;
    const approve = async (r: Record<string, unknown>) => { const id = String(r.confirmation); await gw.decide(id, true); return gw.confirmation(id)!.status; };
    expect(await run('accord_money')).toEqual({ wallet: {}, bank: null });
    await expect(run('accord_cash_out', { amount: 100, currency: CUR })).rejects.toThrow(/bank account is not set/);
    const set = await run('accord_bank_set', { ...bankRef });
    expect(gw.agent.bankAccount()).toBeNull();                      // nothing changes without the person
    expect(await approve(set)).toBe('confirmed');
    expect(gw.agent.bankAccount()).toEqual(bankRef);
    await approve(await run('accord_bank_fund', { amount: 30_000, currency: CUR }));
    expect(gw.agent.party!.wallet.balance(CUR)).toBe(30_000);
    expect(accounts.balance(gw.agent.did, CUR)).toBe(20_000);
    await expect(run('accord_cash_out', { amount: 40_000, currency: CUR })).rejects.toThrow(/the wallet has less/);
    await approve(await run('accord_cash_out', { amount: 30_000, currency: CUR }));
    expect(accounts.balance(gw.agent.did, CUR)).toBe(50_000);
    expect((await run('accord_money')).wallet).toEqual({});
  } finally { gw.agent.close(); }
});
