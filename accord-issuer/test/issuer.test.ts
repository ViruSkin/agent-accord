import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair, hashId, writeJson, type KeyPair } from 'accord-core';
import { ChainNode, Party, shutdownZk, type PlanPublic, type DealEvent } from '../../accord-chain/src/index.ts';
import { world } from '../../accord-chain/test/helpers.ts';
import { Issuer, MemoryAccounts, issuerServe, payFromAccount, cashOut, fundFromAccount } from '../src/index.ts';

const dir = new URL('../.test-data/issuer/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });

const verifier = await open(W.verifier, 'verifier');
await verifier.client.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
const accounts = new MemoryAccounts();
const issuer = new Issuer(await open(W.issuerA, 'bank'), accounts, { currencies: ['THB'], max_fund: 100_000_00 });
const srv = issuerServe(issuer, 0);
const bank = { did: issuer.did, url: `http://127.0.0.1:${srv.port}` };
afterAll(async () => { srv.stop(true); parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });

test('payment from the account: the missing amount is minted at the moment of the lock; the recipient cashes the payout out to their account', async () => {
  const B = await open(generateKeyPair(), 'buyer'), S = await open(generateKeyPair(), 'shop');
  accounts.open(B.did, 'THB', 3_000_00); accounts.open(S.did, 'THB');
  payFromAccount(B, bank);
  expect(B.wallet.balance('THB')).toBe(0);                    // the wallet is empty: we pay straight from the account
  const kb = B.dealKey('offer'), ks = S.dealKey('quote'), id = hashId({ deal: crypto.randomUUID() });
  B.bind('offer', id); S.bind('quote', id);
  const plan: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'received', by: 'buyer' } }],
    refund_all: { all: [{ deadline: { ms: 3600_000 } }, { not: { fact: 'received', by: 'buyer' } }] } };
  const line = when(S, e => e.escrow === id && e.kind === 'line');
  expect((await B.lock(id, { plan, keys: { buyer: kb.did, seller: ks.did }, currency: 'THB', lines: [{ cap: 1_200_00, to: S.address }] })).ok).toBe(true);
  expect((await line).line!.opening!.cap).toBe(1_200_00);
  expect(accounts.balance(B.did, 'THB')).toBe(1_800_00);       // exactly the locked amount was debited
  expect(B.wallet.balance('THB')).toBe(0);
  const closed = when(S, e => e.escrow === id && e.kind === 'closed');
  expect((await B.fact(id, 'buyer', 'received')).ok).toBe(true);
  await closed;
  await S.wallet.waitBalance('THB', 1_200_00);
  // the shop cashes the payout out to its account: the network sees a redemption without the holder's name, the bank gets the secret
  expect(await cashOut(S, bank, 1_200_00, 'THB')).toEqual({ amount: 1_200_00, currency: 'THB' });
  expect(accounts.balance(S.did, 'THB')).toBe(1_200_00);
  expect(S.wallet.balance('THB')).toBe(0);
  // the mark on the network follows the answer
  const paid = () => issuer.party.client.account!.redemptions.find(r => r.amount === 1_200_00)!.paid_at !== null;
  if (!paid()) await new Promise<void>(r => { const off = issuer.party.client.on(() => { if (paid()) { off(); r(); } }); });
}, 120_000);

test('refusals: not enough in the account — the lock fails, the account is untouched; someone else\'s redemption secret; a repeated cash-out', async () => {
  const B = await open(generateKeyPair(), 'poor'), S = await open(generateKeyPair(), 'shop2');
  accounts.open(B.did, 'THB', 100_00);
  payFromAccount(B, bank);
  const kb = B.dealKey('o'), ks = S.dealKey('q'), id = hashId({ deal: crypto.randomUUID() });
  B.bind('o', id); S.bind('q', id);
  const plan: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'received', by: 'buyer' } }], refund_all: { deadline: { ms: 3600_000 } } };
  await expect(B.lock(id, { plan, keys: { buyer: kb.did, seller: ks.did }, currency: 'THB', lines: [{ cap: 500_00, to: S.address }] })).rejects.toThrow(/insufficient/);
  expect(accounts.balance(B.did, 'THB')).toBe(100_00);
  await expect(fundFromAccount(B, bank, 50_00, 'USD')).rejects.toThrow(/we do not issue/);
  await expect(fundFromAccount(generateKeyPair() as never, bank, 1, 'THB')).rejects.toThrow();
  // cash-out: the redemption exists, but the secret is someone else's — do not credit
  await fundFromAccount(B, bank, 60_00, 'THB');
  await B.wallet.waitBalance('THB', 60_00);
  const r = await B.wallet.redeem(issuer.did, 60_00, 'THB', B.did);
  expect(r.ok).toBe(true);
  await expect(issuer.cashOut(B.did, { redemption: r.id, secret: '0'.repeat(64) })).rejects.toThrow(/secret/);
  await expect(issuer.cashOut(generateKeyPair().did, { redemption: r.id, secret: r.secret })).rejects.toThrow(/holder/);
  expect((await issuer.cashOut(B.did, { redemption: r.id, secret: r.secret })).amount).toBe(60_00);
  await expect(issuer.cashOut(B.did, { redemption: r.id, secret: r.secret })).rejects.toThrow(/already paid out/);
  expect(accounts.balance(B.did, 'THB')).toBe(100_00);         // 100 − 60 minted + 60 cashed out
}, 120_000);

test('the answer of the network is lost: the money is neither lost nor minted twice; the operation is finished by what the network shows', async () => {
  const B = await open(generateKeyPair(), 'unlucky');
  accounts.open(B.did, 'THB', 100_00);
  const client = issuer.party.client, real = client.sendTx;
  client.sendTx = tx => { void real(tx); return Promise.reject(new Error('the connection was reset')); };
  const err = await issuer.fund(B.did, { amount: 40_00, currency: 'THB', to: B.wallet.address }, 'envelope').catch(e => e as Error);
  client.sendTx = real;
  expect((err as Error).message).toMatch(/not known yet/);
  await B.wallet.waitBalance('THB', 40_00);
  expect(accounts.balance(B.did, 'THB')).toBe(60_00);
  await expect(issuer.fund(B.did, { amount: 40_00, currency: 'THB', to: B.wallet.address }, 'envelope')).rejects.toThrow(/already been accepted/);
  expect(accounts.balance(B.did, 'THB')).toBe(60_00);
  // after a crash between the debit and the sending, the money returns to the account at the next start
  accounts.debit(B.did, 10_00, 'THB', 'fund:crash');
  writeJson(join(issuer.party.dir, 'operations.json'), { 'fund:crash': { kind: 'fund', holder: B.did, amount: 10_00, currency: 'THB' } });
  const back = new Promise<void>(r => { const off = accounts.listen(h => { if (h === B.did) { off(); r(); } }); });
  new Issuer(issuer.party, accounts, issuer.opts);
  await back;
  expect(accounts.balance(B.did, 'THB')).toBe(60_00);
}, 120_000);
