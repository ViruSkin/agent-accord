// Перенос строки (spec 12 §Перенос строки, ADR 0094): плательщик переносит заблокированную строку в сделку, которую
// назвал факт исходной сделки (с хешем плана и ключей), — минуя кошелёк; остаток остаётся строкой в исходной.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type KeyPair, type Json } from 'aox-core';
import { ChainNode, Party, shutdownZk, type PlanPublic } from '../src/index.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/move/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };

test('перенос строки: только после факта, только в названную сделку с её планом; остаток — в исходной', async () => {
  const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const [A, B, V] = await Promise.all([open(generateKeyPair(), 'a'), open(generateKeyPair(), 'b'), open(generateKeyPair(), 'v')]);
  expect((await issuer.wallet.mintTo(A.address, 1000, 'THB')).ok).toBe(true);
  await A.wallet.waitBalance('THB', 1000);

  // исходная сделка: строка A → V, переносить можно после факта filled площадки
  const S = hashId({ deal: crypto.randomUUID() });
  A.bind('s', S); V.bind('s', S);
  const splan: PlanPublic = { payer: 'a', payouts: [{ to: 'v', release: { fact: 'forfeit', by: 'v' }, cancel: { fact: 'back', by: 'v' }, move: { fact: 'filled', by: 'v' } }], refund_all: { fact: 'refund', by: 'v' } };
  expect((await A.lock(S, { plan: splan, keys: { a: A.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap: 1000, to: V.address }] })).ok).toBe(true);

  // сделка назначения: строка A → B
  const D = hashId({ deal: crypto.randomUUID() }), X = hashId({ deal: crypto.randomUUID() });
  A.bind('d', D); B.bind('d', D); A.bind('x', X);
  const dplan: PlanPublic = { payer: 'a', payouts: [{ to: 'b', release: { fact: 'ok', by: 'a' } }], refund_all: { fact: 'no', by: 'b' } };
  const dkeys = { a: A.dealKey('d').did, b: B.dealKey('d').did };
  const to = { escrow: D, plan: dplan, keys: dkeys };
  const lines = [{ payout: 0, cap: 600, to: B.address }];
  // до факта — нельзя
  expect((await A.move({ escrow: S, line: 0 }, to, lines)).error).toContain('после факта');
  expect((await V.fact(S, 'v', 'filled', { moves: [{ escrow: D, terms: hashId({ plan: dplan, keys: dkeys } as unknown as Json) }] })).ok).toBe(true);
  // сделку, которую факт не назвал, — нельзя
  expect((await A.move({ escrow: S, line: 0 }, { escrow: X, plan: dplan, keys: { a: A.dealKey('x').did, b: dkeys.b } }, lines)).error).toContain('нет в факте');
  // подменённый план (деньги — себе) — нельзя
  const selfPlan: PlanPublic = { payer: 'a', payouts: [{ to: 'b', release: { fact: 'ok', by: 'a' } }], refund_all: { fact: 'no', by: 'a' } };
  expect((await A.move({ escrow: S, line: 0 }, { escrow: D, plan: selfPlan, keys: dkeys }, lines)).error).toContain('не те');
  // как назвал факт — да
  const r = await A.move({ escrow: S, line: 0 }, to, lines);
  expect(r.error).toBe(null);
  // в назначении — 600 получателю по факту плательщика
  await new Promise<void>(res => { const off = A.on(e => { if (e.escrow === D && e.kind === 'opened') { off(); res(); } }); if (A.deal(D)) { off(); res(); } });
  expect((await A.fact(D, 'a', 'ok')).ok).toBe(true);
  await B.wallet.waitBalance('THB', 600);
  // остаток 400 — строкой в исходной: возврат плательщику
  expect((await V.fact(S, 'v', 'back')).ok).toBe(true);
  await A.wallet.waitBalance('THB', 400);
  expect(A.wallet.balance('THB')).toBe(400);
  expect(V.wallet.balance('THB')).toBe(0);
  // строку повторно не перенести
  expect((await A.move({ escrow: S, line: 0 }, to, lines).catch(e => ({ error: (e as Error).message }))).error).toBeTruthy();
}, 300_000);
