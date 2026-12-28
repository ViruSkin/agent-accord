// Will (spec 12 §Will, ADR 0133): nothing before the record of the death and the time to object; then everybody takes exactly their share.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type Did, type KeyPair } from 'accord-core';
import { ChainNode, Party, assetField, heirErrors, hex, newEstate, noteCommitment, nullifierOf, ownerOf, padHeirs, proveWith, shareOf, shutdownZk, takePublic, unhex, viewKeyOf, authOf, willTermsCm, ZEROS, DEPTH,
  type PlanPublic, type TakeInputs, type WillLetter, type WillPlan } from '../src/index.ts';
import { passport, world } from './helpers.ts';
setDefaultTimeout(60_000);

const dir = new URL('../.test-data/will/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1), node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } }), parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (name: string, keys: KeyPair = generateKeyPair()) => { const p = await Party.open({ dir: dir + name, keys, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
const plan: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'received', by: 'buyer' } }], refund_all: { fact: 'cancelled', by: 'seller' } };
const has = (p: Party) => p.wallet.balance('THB');
let issuer: Party, owner: Party, A: Party, B: Party, registry: Party, keeper: Party, shop: Party, say: WillPlan, id: string, letter: WillLetter;

beforeAll(async () => {
  const verifier = await open('verifier', W.verifier);
  issuer = await open('issuer', W.issuerA);
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
  [owner, A, B, registry, keeper, shop] = await Promise.all(['owner', 'a', 'b', 'registry', 'keeper', 'shop'].map(x => open(x))) as [Party, Party, Party, Party, Party, Party];
  for (const p of [owner, A]) expect((await p.wallet.enroll(passport(W.verifier, p.did, 'person'))).error ?? '').toBe('');
  expect((await issuer.wallet.mintTo(owner.address, 1_000_01, 'THB')).ok).toBe(true);
  await owner.wallet.waitBalance('THB', 1_000_01);
  say = { heirs: [{ to: A.address, bp: 6_667 }, { to: B.address, bp: 3_333 }], registry: registry.did, keepers: [keeper.did], wait: 500 };
});

describe('will', () => {
  test('the shares make up the whole: of the will, of a note, and in the proof', async () => {
    expect(heirErrors([{ to: A.address, bp: 9_999 }]).length).toBe(1);
    const h = [{ bp: 3_333 }, { bp: 3_333 }, { bp: 3_334 }];
    for (const v of [1, 2, 100_01, 9_999_999]) expect(h.reduce((s, _, k) => s + shareOf(v, h, k), 0)).toBe(v);
    // shares of more than the whole would make money out of nothing: such a proof cannot be built
    const sk = 5n, nk = viewKeyOf(sk), will = hex(7n), z = hex(0n), asset = assetField('THB'), own = ownerOf(sk, 7n), rho = 9n, nf = [0n, 1n, 2n, 3n].map(r => hex(nullifierOf(nk, noteCommitment(0n, asset, own, r)))) as TakeInputs['nf'];
    const prove = (bp: number[]) => {
      const heirs = padHeirs(bp.map((x, i) => ({ owner: hex(BigInt(i + 1)), bp: x })));
      const pub: TakeInputs = { root: z, nf, will, terms: willTermsCm(heirs, z), heir: 0, cm: [hex(noteCommitment(0n, asset, 1n, rho))] };
      return proveWith('inherit', { nk: hex(nk), auth: hex(authOf(sk)), asset: hex(asset), in_value: ['0', '0', '0', '0'], in_rho: [0n, 1n, 2n, 3n].map(hex), in_index: ['0', '0', '0', '0'], in_path: Array(4).fill(ZEROS.slice(0, DEPTH).map(hex)),
        heir_owner: heirs.map(x => x.owner), heir_bp: heirs.map(x => String(x.bp)), salt: z, out_rho: hex(rho), root: z, nf, will, terms: pub.terms, heir: '0', cm: pub.cm[0], binding: z }, takePublic(pub, z));
    };
    expect((await prove([6_000, 4_000])).length).toBeGreaterThan(100);
    await expect(prove([6_000, 6_000])).rejects.toThrow();
  });

  test('the money goes to a new address of the same owner; the network sees neither the owner nor the heirs', async () => {
    const before = owner.address.owner;
    ({ will: id } = await owner.makeWill(say));
    expect(owner.address.owner).not.toBe(before);
    await owner.wallet.waitBalance('THB', 1_000_01);
    const w = node.state.wills![id]!, text = JSON.stringify(w);
    expect(w.letters.length).toBe(8);
    for (const p of [owner, A, B, keeper]) { expect(text).not.toContain(p.did); expect(text).not.toContain(p.address.owner.slice(2)); }
    // it is still the owner's money like any other
    expect((await owner.transfer(shop.address, 100_00, 'THB')).error ?? '').toBe('');
    await shop.wallet.waitBalance('THB', 100_00);
  });

  test('before the opening an heir takes nothing, even knowing everything in the letter; a stranger opens nothing', async () => {
    const heirs = say.heirs.map(h => ({ owner: h.to.owner, bp: h.bp }));
    letter = { will: id, ...owner.wallet.estate(), heirs, salt: owner.myWill()!.salt, heir: 0 };
    await expect(A.wallet.takeShare(letter, newEstate(), A.address)).rejects.toThrow(/not open/);
    expect((await A.recordDeath(id)).error).toContain('only the registry');
    expect((await keeper.client.send('will.hand', { will: id, key: 'x' })).error).toContain('not open');
  });

  test('a mistaken record: the owner is told at once and stops it; a changed will needs no move', async () => {
    const told = new Promise<number | null>(res => { owner.onWill(e => { if (e.state === 'due') res(e.at); }); });
    await owner.makeWill({ ...say, wait: 60_000 });
    expect((await registry.recordDeath(id)).error ?? '').toBe('');
    expect(await told).toBeGreaterThan(Date.now());
    expect((await owner.objectWill()).error ?? '').toBe('');
    expect(node.state.wills![id]!.state).toBe('set');
    const at = owner.address.owner;
    await owner.makeWill(say);
    expect(owner.address.owner).toBe(at);
    // the terms are other now: the former letter is of no use even later
    letter = { ...letter, salt: owner.myWill()!.salt };
  });

  test('after the death and the time to object everybody gets exactly their share by themselves, also the one who was offline; also what comes back from a deal later', async () => {
    // a deal the owner has paid for goes on
    const ref = 'deal', escrow = hashId({ ref }), keys: Record<string, Did> = { buyer: owner.dealKey(ref).did, seller: shop.dealKey(ref).did };
    owner.bind(ref, escrow); shop.bind(ref, escrow);
    expect((await owner.lock(escrow, { plan, keys, currency: 'THB', lines: [{ cap: 300_00, to: shop.address }] })).error ?? '').toBe('');
    await owner.wallet.waitBalance('THB', 600_01);
    owner.close(); B.close();
    expect((await registry.recordDeath(id)).error ?? '').toBe('');
    await A.wallet.waitBalance('THB', shareOf(600_01, say.heirs, 0));
    B = await open('b', B.keys);
    await B.wallet.waitBalance('THB', shareOf(600_01, say.heirs, 1));
    expect(has(A) + has(B)).toBe(600_01);
    // the seller gives the money back, claiming it for the one who is no more
    const refundable = new Promise<void>(res => { const off = shop.on(e => { if (e.escrow === escrow && e.kind === 'refundable') { off(); res(); } }); });
    expect((await shop.fact(escrow, 'seller', 'cancelled')).ok).toBe(true);
    await refundable;
    const l = shop.myLines(escrow)[0]!;
    expect((await shop.wallet.claimLine(shop.keyFor(escrow), { opening: l.opening!, line: l.index, mode: 1 })).error ?? '').toBe('');
    await Promise.all([A, B].map((p, k) => p.wallet.waitBalance('THB', shareOf(600_01, say.heirs, k) + shareOf(300_00, say.heirs, k))));
    expect(has(A) + has(B)).toBe(900_01);
  });

  test('nobody takes a share twice, takes under another\'s place or spends what the heirs have taken', async () => {
    const was = [has(A), has(B)];
    expect(await A.wallet.takeShare(letter, newEstate(), A.address)).toBe(0);
    const takeNotes = (A.wallet as any).takeNotes.bind(A.wallet), nk = unhex(letter.nk), seen = newEstate();
    await A.wallet.takeShare(letter, seen, A.address);
    const n = [...seen.notes.values()].at(-1)!, own = unhex(ownerOfLetter(letter));
    expect((await takeNotes(letter, [n], own, A.address)).error).toContain('already taken');
    expect(nk).toBe(viewKeyOf((owner.wallet as any).sk));
    // the heir's place with an address of one's own: the proof does not fit the terms
    await expect(takeNotes({ ...letter, heir: 1 }, [n], own, A.address)).rejects.toThrow();
    const back = await open('owner', owner.keys);
    expect(back.wallet.balance('THB')).toBe(0);
    expect([has(A), has(B)]).toEqual(was);
  });
});
const ownerOfLetter = (_: WillLetter) => owner.address.owner;
