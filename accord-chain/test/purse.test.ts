// Joint purse (spec 12 §Joint purse, ADR 0127): the money of several members; the network counts the votes and does not see the amounts.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type Did, type Json, type KeyPair } from 'accord-core';
import { ChainNode, Party, Wallet, purseLimitCm, shutdownZk, type PlanPublic, type PurseCall, type PurseLimit, type PurseTerms, type ShieldedAddress } from '../src/index.ts';
import { world } from './helpers.ts';
setDefaultTimeout(120_000);

const dir = new URL('../.test-data/purse/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };

const secret = crypto.getRandomValues(new Uint8Array(32));
const small: PurseLimit = { max: 1_000_00, currency: 'THB', salt: '0x' + '11'.repeat(32).replace(/^../, '00') };
const plan: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'received', by: 'buyer' } }], refund_all: { fact: 'cancelled', by: 'seller' } };
let A: Party, B: Party, C: Party, shop: Party, id: string, terms: PurseTerms, n = 0;
/** Rule 0: any one, up to 1000, at most twice an hour; rule 1: two of three, any amount. */
const call = (rule: number, voters: Party[], limit: PurseLimit | null = null): PurseCall => ({ rule, limit, ask: async act => voters.map(p => p.purseVote(id, n, act)) });
const deal = async (buyer: Party, amount: number, c: PurseCall) => {
  const ref = crypto.randomUUID(), escrow = hashId({ ref });
  const keys: Record<string, Did> = { buyer: buyer.dealKey(ref).did, seller: shop.dealKey(ref).did };
  buyer.bind(ref, escrow); shop.bind(ref, escrow);
  buyer.purseFor = async () => ({ id, call: c });
  try { return { escrow, r: await buyer.lock(escrow, { plan, keys, currency: 'THB', lines: [{ cap: amount, to: shop.address }] }) }; } finally { buyer.purseFor = null; }
};
const left = (p: Party) => p.purseWallet(id).balance('THB');

beforeAll(async () => {
  const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
  [A, B, C, shop] = await Promise.all(['a', 'b', 'c', 'shop'].map(x => open(generateKeyPair(), x))) as [Party, Party, Party, Party];
  const members = [A, B, C].map(p => p.purseKey('family'));
  terms = { members, change: { of: members, min: 2 }, rules: [{ of: members, min: 1, limit: purseLimitCm(small), per: { count: 2, ms: 3600_000 } }, { of: members, min: 2, limit: null, per: null }] };
  const r = await A.openPurse(terms);
  expect(r.ok).toBe(true);
  id = r.purse;
  await Promise.all([A, B, C].map(p => p.joinPurse(id, secret, 'family')));
  // two contributions of different people become one purse
  const to = A.purseWallet(id).address;
  for (const x of [3_000_00, 2_000_00]) expect((await issuer.wallet.mintTo(to, x, 'THB')).ok).toBe(true);
  await Promise.all([A, B, C].map(p => p.purseWallet(id).waitBalance('THB', 5_000_00)));
});

describe('joint purse', () => {
  test('one member buys within the limit; the refund comes back to the purse, not to the buyer', async () => {
    const seen = new Promise<Record<string, unknown>>(res => C.client.on(e => { if (e.kind === 'purse' && e.change === 'spent') res(e as never); }));
    const { escrow, r } = await deal(A, 900_00, call(0, [A], small));
    expect(r.error ?? '').toBe('');
    expect(await seen).toMatchObject({ purse: id, by: [A.purseKey('family')], rule: 0, escrow });      // the others see who and where at once
    expect(JSON.stringify(node.state.purses![id])).not.toContain('100000');
    await B.purseWallet(id).waitUntil(() => left(B) === 4_100_00);
    const own = A.wallet.balance('THB');
    expect((await shop.fact(escrow, 'seller', 'cancelled')).ok).toBe(true);
    await Promise.all([A, B, C].map(p => p.purseWallet(id).waitBalance('THB', 5_000_00)));
    expect(A.wallet.balance('THB')).toBe(own);
  });

  test('above the limit: one vote is not enough, whatever the wallet says; the pace of the rule is held by the network', async () => {
    await expect(deal(A, 1_500_00, call(0, [A], small))).rejects.toThrow();                            // no proof can be built
    expect((await deal(A, 1_500_00, call(0, [A]))).r.error).toContain('not the one of the rule');        // a proof without the limit
    expect((await deal(A, 1_500_00, call(1, [A]))).r.error).toContain('needs 2 votes');
    expect((await deal(A, 1_500_00, { ...call(1, [A]), ask: async act => [A.purseVote(id, n, act), A.purseVote(id, n, act)] })).r.error).toContain('counted twice');
    expect((await deal(A, 100_00, call(0, [A], small))).r.ok).toBe(true);
    expect((await deal(A, 100_00, call(0, [A], small))).r.error).toContain('as many times');
  });

  test('two votes pay more than any one contribution; a vote for one purchase does not fit another', async () => {
    const before = left(A);
    const votes: { act: Json; v: ReturnType<Party['purseVote']> }[] = [];
    const { r } = await deal(A, 3_500_00, { rule: 1, limit: null, ask: async (act, seen) => { expect(seen.lines![0]!.cap).toBe(3_500_00); const v = B.purseVote(id, n, act); votes.push({ act, v }); return [A.purseVote(id, n, act), v]; } });
    expect(r.error ?? '').toBe('');
    await A.purseWallet(id).waitUntil(() => left(A) === before - 3_500_00);
    expect((await deal(A, 500_00, { rule: 1, limit: null, ask: async act => [A.purseVote(id, n, act), votes[0]!.v] })).r.error).toContain('for something else');
  });

  test('whoever spends or claims writes nonsense into the notes of the others: the change and the refund are found all the same', async () => {
    const nobody = generateKeyPair().did, before = left(B), wa = A.purseWallet(id) as any, own = wa.keys;
    // the change of a deal and of a payment is encrypted for nobody
    wa.keys = { ...own, did: nobody };
    const { escrow, r } = await deal(A, 300_00, call(1, [A, B]));
    expect(r.error ?? '').toBe('');
    await B.purseWallet(id).waitUntil(() => left(B) === before - 300_00);
    const build = wa.build.bind(wa);
    wa.build = (type: string, o: { outs: { to: { did: string } }[] }, ...x: unknown[]) => build(type, { ...o, outs: o.outs.map(y => ({ ...y, to: { ...y.to, did: nobody } })) }, ...x);
    expect((await wa.send(A.address, 50_00, 'THB', call(1, [A, B]))).error ?? '').toBe('');
    await B.purseWallet(id).waitUntil(() => left(B) === before - 350_00);
    wa.keys = own; delete wa.build;
    // the seller claims the refund instead of the buyers
    for (const p of [A, B, C]) (p as any).autoClaim = async () => {};
    B.knowOpenings(escrow, A.myLines(escrow).map(l => l.opening!));
    const refundable = new Promise<void>(res => { const off = shop.on(e => { if (e.escrow === escrow && e.kind === 'refundable') { off(); res(); } }); });
    expect((await shop.fact(escrow, 'seller', 'cancelled')).ok).toBe(true);
    await refundable;
    const l = shop.myLines(escrow)[0]!;
    expect((await shop.wallet.claimLine(shop.keyFor(escrow), { opening: { ...l.opening!, payer: { ...l.opening!.payer, did: nobody } }, line: l.index, mode: 1 })).error ?? '').toBe('');
    await Promise.all([A, B].map(p => p.purseWallet(id).waitUntil(() => left(p) === before - 50_00)));
    for (const p of [A, B, C]) delete (p as any).autoClaim;
    // what was found so is money like any other
    await B.purseWallet(id).flush();
    expect((await B.purseWallet(id).send(A.address, left(B) - 700_00, 'THB', call(1, [A, B]))).error ?? '').toBe('');
    await A.purseWallet(id).waitUntil(() => left(A) === 700_00);
  });

  test('the common secret alone takes nothing', async () => {
    const w = new Wallet(A.purseWallet(id).keys, A.wallet);
    await w.attach(A.client);
    expect(w.balance('THB')).toBe(0);
    await expect(A.purseWallet(id).send(A.address, 1, 'THB')).rejects.toThrow('votes');
  });

  test('a member leaves with a share: the votes for both are given at once, the former vote no longer counts', async () => {
    const next: PurseTerms = { members: [A, B].map(p => p.purseKey('family')), change: { of: [A.purseKey('family')], min: 1 }, rules: [{ of: [A, B].map(p => p.purseKey('family')), min: 1, limit: null, per: null }] };
    const act = Party.changeAct(next);
    expect((await C.changePurse(id, next, [C.purseVote(id, n, act)])).error).toContain('needs 2 votes');
    expect((await C.changePurse(id, next, [C, B].map(p => p.purseVote(id, n, act)))).ok).toBe(true);
    n = 1;
    expect((await deal(C, 10_00, call(0, [C]))).r.error).toContain('not from a member');
    const share: ShieldedAddress = C.address, was = C.wallet.balance('THB');
    expect((await A.purseWallet(id).send(share, 200_00, 'THB', call(0, [B]))).ok).toBe(true);
    await C.wallet.waitBalance('THB', was + 200_00);
    expect((await deal(A, 50_00, { rule: 0, limit: null, ask: async a => [A.purseVote(id, 0, a)] })).r.error).toContain('for something else');   // a vote under the former terms
  });
});
