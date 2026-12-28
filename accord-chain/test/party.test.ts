import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, keyPairFromSeed, rotateKeys, staffAssignment, openAssignment, hashId, type KeyPair } from 'accord-core';
import { ChainNode, Party, sendFact, signTx, shutdownZk, hex, unhex, randomField, condCommitment, assetField, type PlanPublic, type DealEvent } from '../src/index.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/party/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });

describe('a party to a deal claims what is its own by itself', () => {
  test('buying goods by weight: lock, checking the lines, hidden amount, automatic claim', async () => {
    const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
    await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const B = await open(generateKeyPair(), 'buyer'), S = await open(generateKeyPair(), 'shop'), C = await open(generateKeyPair(), 'carrier');
    expect((await issuer.wallet.mintTo(B.address, 2_000_00, 'THB')).ok).toBe(true);
    await B.wallet.waitBalance('THB', 2_000_00);

    // one-time keys: the shop and the courier gave theirs in the quotes, the buyer has its own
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
    // each party got the opening of its line and sees how much is locked for it — before acting
    expect((await shopLine).line!.opening!.cap).toBe(1_500_00);
    expect((await carrierLine).line!.opening!.cap).toBe(80_00);
    expect(S.myLines(id).map(l => l.opening!.cap)).toEqual([1_500_00]);      // the shop does not see the courier's line

    expect((await S.fact(id, 'seller', 'picked', {}, { amount: { value: 1_420_00, to: [S.did, B.did] } })).ok).toBe(true);
    expect((await S.fact(id, 'seller', 'handed_over')).ok).toBe(true);
    expect((await C.fact(id, 'carrier', 'delivered')).ok).toBe(true);
    const closed = when(B, e => e.escrow === id && e.kind === 'closed');
    expect((await B.fact(id, 'buyer', 'received')).ok).toBe(true);
    // from here nobody does anything by hand: the shop and the courier claim their lines themselves
    await closed;
    await S.wallet.waitBalance('THB', 1_420_00); await C.wallet.waitBalance('THB', 80_00); await B.wallet.waitBalance('THB', 500_00);
    expect(S.wallet.balance('THB')).toBe(1_420_00);
    expect(C.wallet.balance('THB')).toBe(80_00);
    expect(B.wallet.balance('THB')).toBe(500_00);
  }, 120_000);

  test('currency exchange: lines of two currencies in one deal; the network itself checks the currency and amount of the deposit by a hidden condition', async () => {
    const issuerA = parties.find(p => p.did === W.issuerA.did) ?? await open(W.issuerA, 'issuer'), verifier = parties.find(p => p.did === W.verifier.did) ?? await open(W.verifier, 'verifier');
    await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const issuerB = await open(W.issuerB, 'issuerB');
    await verifier.client.send('reserve.attest', { issuer: W.issuerB.did, currency: 'RUB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const C = await open(generateKeyPair(), 'fx-client'), X = await open(generateKeyPair(), 'fx-exchanger');
    expect((await issuerA.wallet.mintTo(C.address, 2_000_00, 'THB')).ok).toBe(true);
    expect((await issuerB.wallet.mintTo(X.address, 5_000_00, 'RUB')).ok).toBe(true);
    expect((await issuerA.wallet.mintTo(X.address, 5_000_00, 'THB')).ok).toBe(true);
    await C.wallet.waitBalance('THB', 2_000_00); await X.wallet.waitBalance('RUB', 5_000_00); await X.wallet.waitBalance('THB', 5_000_00);
    const deal = async (how: 'right' | 'less' | 'currency') => {
      const kc = C.dealKey(`c-${how}`), kx = X.dealKey(`x-${how}`), id = hashId({ deal: crypto.randomUUID() });
      C.bind(`c-${how}`, id); X.bind(`x-${how}`, id);
      // only the parties know the deposit condition: at least 2 400 ¤RUB; the network sees a hash
      const salt = hex(randomField()), commit = hex(condCommitment(2_400_00n, assetField('RUB'), unhex(salt)));
      const done = { deposited: { by: 'exchanger', min: 1, commit } };
      const plan: PlanPublic = { payer: 'client', payouts: [{ to: 'exchanger', release: done }, { to: 'client', from_deposit: 'exchanger', release: done }],
        refund_all: { all: [{ deadline: { ms: how === 'right' ? 60_000 : 4000 } }, { not: done }] } };
      expect((await C.lock(id, { plan, keys: { client: kc.did, exchanger: kx.did }, currency: 'THB', lines: [{ cap: 600_00, to: X.address }] })).ok).toBe(true);
      const closed = when(C, e => e.escrow === id && e.kind === 'closed');
      if (how === 'right') expect((await X.deposit(id, 'exchanger', 'RUB', [{ payout: 1, cap: 2_400_00, to: C.address }], { min: 2_400_00, salt })).ok).toBe(true);
      if (how === 'less') {
        // a proof for a smaller amount cannot be built under this condition; without the condition the deposit does not count
        await expect(X.deposit(id, 'exchanger', 'RUB', [{ payout: 1, cap: 2_300_00, to: C.address }], { min: 2_400_00, salt })).rejects.toThrow();
        expect((await X.deposit(id, 'exchanger', 'RUB', [{ payout: 1, cap: 2_300_00, to: C.address }])).ok).toBe(true);
      }
      // another currency: the hash of the condition with the deposit's currency does not match the plan's hash
      if (how === 'currency') expect((await X.deposit(id, 'exchanger', 'THB', [{ payout: 1, cap: 2_400_00, to: C.address }], { min: 2_400_00, salt })).ok).toBe(true);
      const r = await closed;
      await Promise.all([C.idle(), X.idle()]);
      return (r.change.closure as { refunded?: boolean }).refunded;
    };
    // the right deposit — both lines are to be paid out at once, without a fact from the client
    expect(await deal('right')).toBe(false);
    await C.wallet.waitBalance('RUB', 2_400_00); await X.wallet.waitBalance('THB', 5_600_00);
    expect([C.wallet.balance('THB'), C.wallet.balance('RUB'), X.wallet.balance('THB'), X.wallet.balance('RUB')]).toEqual([1_400_00, 2_400_00, 5_600_00, 2_600_00]);
    // less — at the deadline everything goes back
    expect(await deal('less')).toBe(true);
    await C.wallet.waitBalance('THB', 1_400_00); await X.wallet.waitBalance('RUB', 2_600_00);
    // the wrong currency — at the deadline everything goes back
    expect(await deal('currency')).toBe(true);
    await C.wallet.waitBalance('THB', 1_400_00); await X.wallet.waitBalance('THB', 5_600_00);
    expect([C.wallet.balance('THB'), C.wallet.balance('RUB'), X.wallet.balance('THB'), X.wallet.balance('RUB')]).toEqual([1_400_00, 2_400_00, 5_600_00, 2_600_00]);
  }, 240_000);

  test('a deal with someone else\'s plan opened while the party was away is not recognized', async () => {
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
    // the buyer opened the deal on the network with a refund deadline different from the agreement's — the seller is offline at the time
    const other: PlanPublic = { ...agreed, refund_all: { deadline: { ms: 60_000 } } };
    expect((await B.lock(id, { plan: other, keys, currency: 'THB', lines: [{ cap: 100_00, to: S0.address }] })).ok).toBe(true);
    const terms = { plan: agreed as never, keys };
    // the terms are recorded before the snapshot: the deal is not among the party's deals
    const S1 = await Party.open({ dir: dir + 'shop2', keys: sk, url: node.url, chain: W.g.chain, prepare: p => { p.bindKey(ks.did, id); p.expectTerms(id, terms); } });
    parties.push(S1);
    expect(S1.deal(id)).toBeUndefined();
    S1.close();
    // the terms were learned only after the snapshot — the deal is forgotten, the subscriber gets mismatch
    const S2 = await Party.open({ dir: dir + 'shop3', keys: sk, url: node.url, chain: W.g.chain });
    parties.push(S2);
    expect(S2.deal(id)).toBeDefined();
    const mm = when(S2, e => e.escrow === id && e.kind === 'mismatch');
    S2.expectTerms(id, terms);
    await mm;
    expect(S2.deal(id)).toBeUndefined();
    expect(S2.dealIds()).not.toContain(id);
  }, 120_000);

  test('a staff member is dismissed: the role key is replaced under the same did, the key they hold signs nothing, a restart keeps the new one', async () => {
    const issuer = parties.find(p => p.did === W.issuerA.did) ?? await open(W.issuerA, 'issuer'), verifier = parties.find(p => p.did === W.verifier.did) ?? await open(W.verifier, 'verifier');
    await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const B = await open(generateKeyPair(), 'staff-buyer'), sk = generateKeyPair(), S = await open(sk, 'staff-shop'), phone = generateKeyPair();
    expect((await issuer.wallet.mintTo(B.address, 50_00, 'THB')).ok).toBe(true); await B.wallet.waitBalance('THB', 50_00);
    const id = hashId({ deal: crypto.randomUUID() }), ks = S.dealKey('q'), kb = B.dealKey('o');
    S.bind('q', id); B.bind('o', id);
    const plan: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'received', by: 'buyer' } }], refund_all: { deadline: { ms: 3600_000 } } };
    const seen = when(S, e => e.escrow === id && e.kind === 'line');
    expect((await B.lock(id, { plan, keys: { buyer: kb.did, seller: ks.did }, currency: 'THB', lines: [{ cap: 30_00, to: S.address }] })).ok).toBe(true);
    await seen;
    const given = async () => (await openAssignment(phone, await staffAssignment(phone.did, { escrow: id, role: 'seller', secret: S.dealSecret(id), peers: { seller: ks.did } })))!;
    const old = await given();
    expect((await sendFact(S.client, old.key, { escrow: id, role: 'seller', event: 'packed' })).ok).toBe(true);
    // the device cannot replace the key itself: it was not given the next secret
    expect(() => rotateKeys(old.key, crypto.getRandomValues(new Uint8Array(32)))).toThrow(/not the announced next set/);
    await S.client.sendTx(signTx(old.key, { chain: W.g.chain, type: 'keys.rotate', body: { escrow: id } }));
    expect(node.state.key_rotations?.[ks.did] ?? []).toEqual([]);
    await S.rollKey(id);
    const r = await sendFact(S.client, old.key, { escrow: id, role: 'seller', event: 'handed_over' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/signature|key/);
    const now = await given();
    expect(now.key.did).toBe(old.key.did);
    expect((await sendFact(S.client, now.key, { escrow: id, role: 'seller', event: 'handed_over' })).ok).toBe(true);
    // after a restart the party goes on with the replaced key and can replace it once more
    S.close();
    const S2 = await open(sk, 'staff-shop');
    expect(S2.keyFor(id).gen).toBe(1);
    await S2.rollKey(id);
    expect((await S2.fact(id, 'seller', 'called')).ok).toBe(true);
    expect((await sendFact(S2.client, now.key, { escrow: id, role: 'seller', event: 'late' })).ok).toBe(false);
  }, 120_000);
  test('a leaked key: the money moves to a new address at once, a deal opened earlier goes on and its payout is passed on', async () => {
    const issuer = parties.find(p => p.did === W.issuerA.did) ?? await open(W.issuerA, 'issuer'), verifier = parties.find(p => p.did === W.verifier.did) ?? await open(W.verifier, 'verifier');
    await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
    const secret = () => crypto.getRandomValues(new Uint8Array(32)), next = secret();
    const keys = keyPairFromSeed(secret(), { next });
    const B = await open(generateKeyPair(), 'leak-buyer'), S = await open(keys, 'leak-shop');
    for (const p of [B, S]) { expect((await issuer.wallet.mintTo(p.address, 100_00, 'THB')).ok).toBe(true); await p.wallet.waitBalance('THB', 100_00); }
    const id = hashId({ deal: crypto.randomUUID() }), ks = S.dealKey('q'), kb = B.dealKey('o');
    S.bind('q', id); B.bind('o', id);
    const plan: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'received', by: 'buyer' } }], refund_all: { deadline: { ms: 3600_000 } } };
    const line = when(S, e => e.escrow === id && e.kind === 'line');
    expect((await B.lock(id, { plan, keys: { buyer: kb.did, seller: ks.did }, currency: 'THB', lines: [{ cap: 30_00, to: S.address }] })).ok).toBe(true);
    await line;
    const before = S.address;
    rotateKeys(keys, next, { leaked: true });
    expect((await S.client.send('keys.rotate', {})).ok).toBe(true);
    const to = await S.moveWallet();
    expect(to.owner).not.toBe(before.owner);
    expect(S.address.owner).toBe(to.owner);
    expect(S.owns(before.owner)).toBe(true);
    await S.wallet.waitBalance('THB', 100_00);                            // what was at hand is at the new address
    expect((await B.fact(id, 'buyer', 'received')).ok).toBe(true);
    await S.wallet.waitBalance('THB', 130_00);                            // the payout came to the former one and was passed on
    expect(S.wallet.balance('THB')).toBe(130_00);
  }, 180_000);   // the network's limit for a minute may be used up: the rest goes in the next one
});
