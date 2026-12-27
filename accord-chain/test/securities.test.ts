// Ценные бумаги в сети (spec 12 §Ценные бумаги, ADR 0091): акцию выпускает аккредитованный депозитарий под
// подтверждённую запись в своём реестре; дальше она живёт в закрытых кошельках, как деньги.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, type KeyPair } from 'accord-core';
import { ChainNode, Party, shutdownZk } from '../src/index.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/securities/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const ISIN = 'US0378331005';

test('акции: выпускает депозитарий под запись в реестре, не эмитент денег; переходят закрыто', async () => {
  const dep = await open(W.depository, 'dep'), bank = await open(W.issuerA, 'bank'), verifier = await open(W.verifier, 'verifier');
  const a = await open(generateKeyPair(), 'a'), b = await open(generateKeyPair(), 'b');
  // верификатор подтверждает: в реестре депозитария на его счёте номинального держателя 1000 акций
  expect((await verifier.client.send('reserve.attest', { issuer: W.depository.did, currency: ISIN, amount: 1000, until: Date.now() + 3600_000 })).ok).toBe(true);
  // банк — эмитент денег, но не депозитарий: подтверждение для него и выпуск акций — отказ
  expect((await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: ISIN, amount: 1000, until: Date.now() + 3600_000 })).error).toContain('эмитент этого актива');
  expect((await bank.wallet.mintTo(a.address, 10, ISIN)).ok).toBe(false);
  // депозитарий не выпускает деньги
  expect((await dep.wallet.mintTo(a.address, 10, 'THB')).ok).toBe(false);
  // сверх записи в реестре — нельзя
  expect((await dep.wallet.mintTo(a.address, 1001, ISIN)).error).toContain('сверх резерва');
  expect((await dep.wallet.mintTo(a.address, 100, ISIN)).ok).toBe(true);
  await a.wallet.waitBalance(ISIN, 100);
  expect((await a.wallet.send(b.address, 30, ISIN)).ok).toBe(true);
  await b.wallet.waitBalance(ISIN, 30);
  expect(a.wallet.balance(ISIN)).toBe(70);
  // код с неверной контрольной цифрой — не актив
  expect((await verifier.client.send('reserve.attest', { issuer: W.depository.did, currency: 'US0378331004', amount: 1, until: Date.now() + 3600_000 })).error).toContain('ISIN');
}, 240_000);
