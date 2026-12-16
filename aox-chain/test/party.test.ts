import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type KeyPair } from 'aox-core';
import { ChainNode, Party, shutdownZk, type PlanPublic, type DealEvent } from '../src/index.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/party/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });

describe('сторона сделки: сама забирает своё', () => {
  test('покупка весового товара: блокировка, проверка строк, скрытая сумма, автополучение', async () => {
    const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
    await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const B = await open(generateKeyPair(), 'buyer'), S = await open(generateKeyPair(), 'shop'), C = await open(generateKeyPair(), 'carrier');
    expect((await issuer.wallet.mintTo(B.address, 2_000_00, 'THB')).ok).toBe(true);
    await B.wallet.waitBalance('THB', 2_000_00);

    // одноразовые ключи: магазин и курьер выдали их в котировках, покупатель — свой
    const ks = S.dealKey('quote-s'), kc = C.dealKey('quote-c'), kb = B.dealKey('offer');
    const id = hashId({ deal: crypto.randomUUID() });
    S.bind('quote-s', id); C.bind('quote-c', id); B.bind('offer', id);
    const plan: PlanPublic = { payer: 'buyer',
      payouts: [
        { to: 'seller', amount_from: { fact: 'picked', by: 'seller', field: 'amount' }, release: { fact: 'received', by: 'buyer' } },
        { to: 'carrier', release: { fact: 'received', by: 'buyer' } },
      ],
      refund_all: { all: [{ deadline: { ms: 3600_000 } }, { not: { fact: 'handed_over', by: 'seller' } }] } };
    const shopLine = when(S, e => e.escrow === id && e.kind === 'line'), carrierLine = when(C, e => e.escrow === id && e.kind === 'line');
    expect((await B.lock(id, { plan, keys: { buyer: kb.did, seller: ks.did, carrier: kc.did }, currency: 'THB', lines: [{ cap: 1_500_00, to: S.address }, { cap: 80_00, to: C.address }] })).ok).toBe(true);
    // каждая сторона получила открытие своей строки и видит, сколько для неё заблокировано — до того, как действовать
    expect((await shopLine).line!.opening!.cap).toBe(1_500_00);
    expect((await carrierLine).line!.opening!.cap).toBe(80_00);
    expect(S.myLines(id).map(l => l.opening!.cap)).toEqual([1_500_00]);      // строку курьера магазин не видит

    expect((await S.fact(id, 'seller', 'picked', {}, { amount: { value: 1_420_00, to: [S.did, B.did] } })).ok).toBe(true);
    expect((await S.fact(id, 'seller', 'handed_over')).ok).toBe(true);
    expect((await C.fact(id, 'carrier', 'delivered')).ok).toBe(true);
    const closed = when(B, e => e.escrow === id && e.kind === 'closed');
    expect((await B.fact(id, 'buyer', 'received')).ok).toBe(true);
    // дальше никто ничего не делает руками: магазин и курьер сами забирают свои строки
    await closed;
    await S.wallet.waitBalance('THB', 1_420_00); await C.wallet.waitBalance('THB', 80_00); await B.wallet.waitBalance('THB', 500_00);
    expect(S.wallet.balance('THB')).toBe(1_420_00);
    expect(C.wallet.balance('THB')).toBe(80_00);
    expect(B.wallet.balance('THB')).toBe(500_00);
  }, 120_000);

  test('сделка с чужим планом, открытая, пока стороны не было, — не признаётся', async () => {
    const issuer = parties.find(p => p.did === W.issuerA.did)!;
    const B = await open(generateKeyPair(), 'buyer2'), sk = generateKeyPair();
    expect((await issuer.wallet.mintTo(B.address, 300_00, 'THB')).ok).toBe(true);
    await B.wallet.waitBalance('THB', 300_00);
    const S0 = await open(sk, 'shop2');
    const ks = S0.dealKey('quote-x'), kb = B.dealKey('offer-x');
    S0.close();
    const id = hashId({ deal: crypto.randomUUID() });
    B.bind('offer-x', id);
    const keys = { buyer: kb.did, seller: ks.did };
    const agreed: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'received', by: 'buyer' } }], refund_all: { deadline: { ms: 3600_000 } } };
    // покупатель открыл сделку в сети с другим сроком возврата, чем в соглашении, — продавец в это время не на связи
    const other: PlanPublic = { ...agreed, refund_all: { deadline: { ms: 60_000 } } };
    expect((await B.lock(id, { plan: other, keys, currency: 'THB', lines: [{ cap: 100_00, to: S0.address }] })).ok).toBe(true);
    const terms = { plan: agreed as never, keys };
    // условия записаны до снимка: сделка не входит в сделки стороны
    const S1 = await Party.open({ dir: dir + 'shop2', keys: sk, url: node.url, chain: W.g.chain, prepare: p => { p.bindKey(ks.did, id); p.expectTerms(id, terms); } });
    parties.push(S1);
    expect(S1.deal(id)).toBeUndefined();
    S1.close();
    // условия узнали уже после снимка — сделка забывается, подписчик получает mismatch
    const S2 = await Party.open({ dir: dir + 'shop3', keys: sk, url: node.url, chain: W.g.chain });
    parties.push(S2);
    expect(S2.deal(id)).toBeDefined();
    const mm = when(S2, e => e.escrow === id && e.kind === 'mismatch');
    S2.expectTerms(id, terms);
    await mm;
    expect(S2.deal(id)).toBeUndefined();
    expect(S2.dealIds()).not.toContain(id);
  }, 120_000);
});
