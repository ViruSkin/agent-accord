// Line move (spec 12 §Line move, ADR 0094): the payer moves a locked line into a deal that
// the source deal's fact has named (with the hash of the plan and keys), bypassing the wallet; the remainder stays a line in the source deal.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { generateKeyPair, hashId, type KeyPair, type Json } from 'accord-core';
import { ChainNode, Party, shutdownZk, type PlanPublic } from '../src/index.ts';
import { moveCommit, hex, randomField } from '../src/zk.ts';
import { world } from './helpers.ts';

const dir = new URL('../.test-data/move/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1);
const node = new ChainNode({ dir: dir + 'n0', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const parties: Party[] = [];
afterAll(async () => { parties.forEach(p => p.close()); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });
const open = async (k: KeyPair, name: string) => { const p = await Party.open({ dir: dir + name, keys: k, url: node.url, chain: W.g.chain }); parties.push(p); return p; };

test('line move: only after the fact, only into the named deal with its plan; the remainder stays in the source deal', async () => {
  const issuer = await open(W.issuerA, 'issuer'), verifier = await open(W.verifier, 'verifier');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const [A, B, V] = await Promise.all([open(generateKeyPair(), 'a'), open(generateKeyPair(), 'b'), open(generateKeyPair(), 'v')]);
  expect((await issuer.wallet.mintTo(A.address, 1000, 'THB')).ok).toBe(true);
  await A.wallet.waitBalance('THB', 1000);

  // source deal: the line A → V, it can be moved after the venue's fact filled
  const S = hashId({ deal: crypto.randomUUID() });
  A.bind('s', S); V.bind('s', S);
  const splan: PlanPublic = { payer: 'a', payouts: [{ to: 'v', release: { fact: 'forfeit', by: 'v' }, cancel: { fact: 'back', by: 'v' }, move: { fact: 'filled', by: 'v' } }], refund_all: { fact: 'refund', by: 'v' } };
  expect((await A.lock(S, { plan: splan, keys: { a: A.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap: 1000, to: V.address }] })).ok).toBe(true);
  // the party sees the deal by a network event — wait for it
  await new Promise<void>(r => { const ok = () => !!A.deal(S)?.lines[0]?.opening; const off = A.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });

  // destination deal: the line A → B
  const D = hashId({ deal: crypto.randomUUID() }), X = hashId({ deal: crypto.randomUUID() });
  A.bind('d', D); B.bind('d', D); A.bind('x', X);
  const dplan: PlanPublic = { payer: 'a', payouts: [{ to: 'b', release: { fact: 'ok', by: 'a' } }], refund_all: { fact: 'no', by: 'b' } };
  const dkeys = { a: A.dealKey('d').did, b: B.dealKey('d').did };
  const to = { escrow: D, plan: dplan, keys: dkeys };
  const lines = [{ payout: 0, cap: 600, to: B.address }];
  // before the fact — not allowed
  expect((await A.move({ escrow: S, line: 0 }, to, lines)).error).toContain('after the fact');
  expect((await V.fact(S, 'v', 'filled', { moves: [{ escrow: D, terms: hashId({ plan: dplan, keys: dkeys } as unknown as Json) }] })).ok).toBe(true);
  // a deal the fact did not name — not allowed
  expect((await A.move({ escrow: S, line: 0 }, { escrow: X, plan: dplan, keys: { a: A.dealKey('x').did, b: dkeys.b } }, lines)).error).toContain('not in the source deal');
  // a substituted plan (money to oneself) — not allowed
  const selfPlan: PlanPublic = { payer: 'a', payouts: [{ to: 'b', release: { fact: 'ok', by: 'a' } }], refund_all: { fact: 'no', by: 'a' } };
  expect((await A.move({ escrow: S, line: 0 }, { escrow: D, plan: selfPlan, keys: dkeys }, lines)).error).toContain('not the ones');
  // as named by the fact — allowed
  const r = await A.move({ escrow: S, line: 0 }, to, lines);
  expect(r.error).toBe(null);
  // in the destination: 600 to the recipient by the payer's fact
  await new Promise<void>(res => { const off = A.on(e => { if (e.escrow === D && e.kind === 'opened') { off(); res(); } }); if (A.deal(D)) { off(); res(); } });
  expect((await A.fact(D, 'a', 'ok')).ok).toBe(true);
  await B.wallet.waitBalance('THB', 600);
  // the remainder of 400 is a line in the source deal: a refund to the payer
  expect((await V.fact(S, 'v', 'back')).ok).toBe(true);
  await A.wallet.waitBalance('THB', 400);
  expect(A.wallet.balance('THB')).toBe(400);
  expect(V.wallet.balance('THB')).toBe(0);
  // the line cannot be moved again
  expect((await A.move({ escrow: S, line: 0 }, to, lines).catch(e => ({ error: (e as Error).message }))).error).toBeTruthy();
}, 300_000);

test('pooled deal: lines of different payers are moved into one; the first move opens it, the others come as a deposit without a role', async () => {
  const issuer = await open(W.issuerA, 'issuer2'), verifier = await open(W.verifier, 'verifier2');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const [A, B, V, C, O] = await Promise.all(['pa', 'pb', 'pv', 'pc', 'po'].map(n => open(generateKeyPair(), n))) as [Party, Party, Party, Party, Party];
  for (const p of [A, B]) { expect((await issuer.wallet.mintTo(p.address, 500, 'THB')).ok).toBe(true); await p.wallet.waitBalance('THB', 500); }
  // pooled deal: to the contractor from anyone's deposits, by the organizer's fact; there is no payer with payouts
  const D = hashId({ deal: crypto.randomUUID() });
  O.bind('d', D); C.bind('d', D);
  const dplan: PlanPublic = { payer: 'o', payouts: [{ to: 'c', pool: true, release: { fact: 'accepted', by: 'o' } }], refund_all: { fact: 'failed', by: 'o' } };
  const dkeys = { o: O.dealKey('d').did, c: C.dealKey('d').did };
  const terms = hashId({ plan: dplan, keys: dkeys } as unknown as Json);
  // two contributions: each has its own deal with V, the move comes after the fact award
  for (const [P, cap] of [[A, 300], [B, 450]] as const) {
    const S = hashId({ deal: crypto.randomUUID() });
    P.bind('s', S); V.bind('s', S);
    const splan: PlanPublic = { payer: 'p', payouts: [{ to: 'v', release: { fact: 'take', by: 'v' }, cancel: { fact: 'back', by: 'v' }, move: { fact: 'award', by: 'v' } }], refund_all: { fact: 'refund', by: 'v' } };
    expect((await P.lock(S, { plan: splan, keys: { p: P.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap, to: V.address }] })).ok).toBe(true);
    expect((await V.fact(S, 'v', 'award', { moves: [{ escrow: D, terms }] })).ok).toBe(true);
    P.bind('d', D);
    expect((await P.move({ escrow: S, line: 0 }, { escrow: D, plan: dplan, keys: dkeys }, [{ payout: 0, cap, to: C.address }])).error).toBe(null);
  }
  await new Promise<void>(r => { const ok = () => (O.deal(D)?.lines.length ?? 0) === 2; const off = O.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
  expect((await O.fact(D, 'o', 'accepted')).ok).toBe(true);
  await C.wallet.waitBalance('THB', 750);
  expect(C.wallet.balance('THB')).toBe(750);
}, 300_000);

test('hidden move: the fact names the destination by a hash, the line goes into the note tree; the move does not name the source deal; if not moved, it goes back after the deadline', async () => {
  const issuer = await open(W.issuerA, 'issuer3'), verifier = await open(W.verifier, 'verifier3');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const kx = generateKeyPair();
  const [A, B, X, V, C, O] = await Promise.all(['ha', 'hb', 'hx', 'hv', 'hc', 'ho'].map(n => open(n === 'hx' ? kx : generateKeyPair(), n))) as [Party, Party, Party, Party, Party, Party];
  for (const [p, v] of [[A, 300], [B, 450], [X, 200]] as const) { expect((await issuer.wallet.mintTo(p.address, v, 'THB')).ok).toBe(true); await p.wallet.waitBalance('THB', v); }
  const D = hashId({ deal: crypto.randomUUID() });
  O.bind('d', D); C.bind('d', D);
  const dplan: PlanPublic = { payer: 'o', payouts: [{ to: 'c', pool: true, release: { fact: 'accepted', by: 'o' } }], refund_all: { fact: 'failed', by: 'o' } };
  const dkeys = { o: O.dealKey('d').did, c: C.dealKey('d').did };
  const terms = hashId({ plan: dplan, keys: dkeys } as unknown as Json), salt = hex(randomField());
  const commit = hex(moveCommit(D, terms, BigInt(salt)));
  // X has a short deadline; its fact names a hash with no known preimage: taking back is still possible: it will not move it on and will take it back
  const splan = (within: number): PlanPublic => ({ payer: 'p', payouts: [{ to: 'v', release: { fact: 'take', by: 'v' }, cancel: { fact: 'back', by: 'v' }, move: { fact: 'award', by: 'v', hidden: { within } } }], refund_all: { fact: 'refund', by: 'v' } });
  const src = new Map<Party, string>();
  for (const [P, cap] of [[A, 300], [B, 450], [X, 200]] as const) {
    const S = hashId({ deal: crypto.randomUUID() });
    src.set(P, S);
    P.bind('s', S); V.bind('s', S);
    expect((await P.lock(S, { plan: splan(P === X ? 20_000 : 600_000), keys: { p: P.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap, to: V.address }] })).ok).toBe(true);
    // a fact without commit is not accepted; an open move of a hidden payout is not allowed
    expect((await V.fact(S, 'v', 'award', { moves: [{ escrow: D, terms }] })).error).toContain('commit');
    expect((await V.fact(S, 'v', 'award', { moves: [{ commit: P === X ? hex(randomField()) : commit }] })).ok).toBe(true);
    await new Promise<void>(r => { const ok = () => !!P.deal(S)?.lines[0]?.hidden; const off = P.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
    expect(P.deal(S)!.lines[0]!.state).toBe('claimed');
    // taking back before the deadline — not allowed
    if (P === X) expect((await X.moveHidden({ escrow: S, line: 0 }, null, [], { back: true })).error).toContain('after the deadline');
  }
  const to = { escrow: D, terms, salt, plan: dplan, keys: dkeys };
  for (const [P, cap] of [[A, 300], [B, 450]] as const) {
    P.bind('d', D);
    expect((await P.moveHidden({ escrow: src.get(P)!, line: 0 }, to, [{ payout: 0, cap, to: C.address }])).error).toBe(null);
  }
  // the same line again — not allowed (nullifier)
  expect((await A.moveHidden({ escrow: src.get(A)!, line: 0 }, to, [{ payout: 0, cap: 300, to: C.address }])).error).toContain('already spent');
  // there are two lines in the pooled deal; the move does not name the source deal
  await new Promise<void>(r => { const ok = () => (O.deal(D)?.lines.length ?? 0) === 2; const off = O.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
  for (const S of src.values()) expect(JSON.stringify(O.deal(D))).not.toContain(S);
  expect((await O.fact(D, 'o', 'accepted')).ok).toBe(true);
  await C.wallet.waitBalance('THB', 750);
  expect(C.wallet.balance('THB')).toBe(750);
  // X has not moved its line and is switched off before the deadline: after startup the party finds the line itself and takes the contribution back at the deadline
  const until = X.deal(src.get(X)!)!.lines[0]!.hidden!.until;
  X.close();
  await new Promise(r => setTimeout(r, Math.max(0, until - Date.now()) + 1000));
  const X2 = await Party.open({ dir: dir + 'hx', keys: kx, url: node.url, chain: W.g.chain });
  parties.push(X2);
  await X2.wallet.waitBalance('THB', 200);
}, 300_000);

test('the deal closed while the party was switched off: after startup the outcome arrives as the closed event in replay', async () => {
  const issuer = await open(W.issuerA, 'issuer4'), verifier = await open(W.verifier, 'verifier4');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const ka = generateKeyPair();
  const [A, V] = await Promise.all([open(ka, 'ca'), open(generateKeyPair(), 'cv')]) as [Party, Party];
  expect((await issuer.wallet.mintTo(A.address, 100, 'THB')).ok).toBe(true);
  await A.wallet.waitBalance('THB', 100);
  const S = hashId({ deal: crypto.randomUUID() });
  A.bind('s', S); V.bind('s', S);
  const plan: PlanPublic = { payer: 'a', payouts: [{ to: 'v', release: { fact: 'done', by: 'a' } }], refund_all: { fact: 'no', by: 'v' } };
  expect((await A.lock(S, { plan, keys: { a: A.dealKey('s').did, v: V.dealKey('s').did }, currency: 'THB', lines: [{ cap: 100, to: V.address }] })).ok).toBe(true);
  await new Promise<void>(r => { const ok = () => !!V.deal(S)?.lines[0]?.opening; const off = V.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
  expect((await A.fact(S, 'a', 'done')).ok).toBe(true);
  A.close();
  // V claims the payout — the deal closes without A
  await V.wallet.waitBalance('THB', 100);
  await new Promise<void>(r => { const ok = () => !!V.deal(S)?.closed; const off = V.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });
  const A2 = await Party.open({ dir: dir + 'ca', keys: ka, url: node.url, chain: W.g.chain });
  parties.push(A2);
  const seen: string[] = [];
  A2.replay(e => { if (e.escrow === S) seen.push(e.kind); });
  expect(seen).toEqual(['closed']);
  expect(A2.missedClosure(S)).toMatchObject({ agreement: S });
}, 120_000);

test('spending by power of attorney: the line\'s recipient spends it into the named deal; the money and refunds are the payer\'s, more than the line is not allowed', async () => {
  const issuer = await open(W.issuerA, 'issuer5'), verifier = await open(W.verifier, 'verifier5');
  await verifier.client.send('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: Date.now() + 3600_000 });
  const [P, R, S] = await Promise.all(['sp-p', 'sp-r', 'sp-s'].map(n => open(generateKeyPair(), n))) as [Party, Party, Party];
  expect((await issuer.wallet.mintTo(P.address, 1000, 'THB')).ok).toBe(true);
  await P.wallet.waitBalance('THB', 1000);
  const seen = (p: Party, escrow: string, ok: () => boolean) => new Promise<void>(r => { const off = p.on(() => { if (ok()) { off(); r(); } }); if (ok()) { off(); r(); } });

  // allowance: P puts in 100 in the name of R; R spends only by moving into deals, P closes it — the remainder goes back
  const A = hashId({ deal: crypto.randomUUID() });
  P.bind('a', A); R.bind('a', A);
  const aplan: PlanPublic = { payer: 'principal', payouts: [{ to: 'representative', release: { fact: 'give', by: 'principal' }, move: { fact: 'spend', by: 'representative', delegate: true } }],
    refund_all: { fact: 'close', by: 'principal' } };
  expect((await P.lock(A, { plan: aplan, keys: { principal: P.dealKey('a').did, representative: R.dealKey('a').did }, currency: 'THB', lines: [{ cap: 100, to: R.address }] })).ok).toBe(true);
  await P.wallet.waitBalance('THB', 900);
  await seen(R, A, () => !!R.deal(A)?.lines[0]?.opening);

  // a purchase: R is the buyer, S the seller; R opens the deal by spending from P's allowance
  const D = hashId({ deal: crypto.randomUUID() });
  R.bind('d', D); S.bind('d', D);
  const dplan: PlanPublic = { payer: 'buyer', payouts: [{ to: 'seller', release: { fact: 'ok', by: 'buyer' } }], refund_all: { fact: 'cancel', by: 'seller' } };
  const dkeys = { buyer: R.dealKey('d').did, seller: S.dealKey('d').did };
  const to = { escrow: D, plan: dplan, keys: dkeys };
  expect((await R.fact(A, 'representative', 'spend', { moves: [{ escrow: D, terms: hashId({ plan: dplan, keys: dkeys } as unknown as Json) }] })).ok).toBe(true);
  // R cannot make a payer's move (not a spend): the line was not put in by R
  await expect(R.move({ escrow: A, line: 0 }, to, [{ payout: 0, cap: 30, to: S.address }])).rejects.toThrow('whoever put it in');
  // more than the line — not allowed
  await expect(R.spend({ escrow: A, line: 0 }, to, [{ payout: 0, cap: 130, to: S.address }])).rejects.toThrow('cannot spend');
  expect((await R.spend({ escrow: A, line: 0 }, to, [{ payout: 0, cap: 30, to: S.address }])).error).toBe(null);
  await seen(S, D, () => !!S.deal(D)?.lines[0]?.opening);
  // the payer P sees the destination line too — a refund on it is P's
  await seen(P, D, () => !!P.deal(D)?.lines[0]?.opening);
  expect(P.deal(D)!.lines[0]!.opening!.payer.owner).toBe(P.address.owner);
  // the seller cancelled — 30 went back to P, not R
  expect((await S.fact(D, 'seller', 'cancel')).ok).toBe(true);
  await P.wallet.waitBalance('THB', 930);
  expect(R.wallet.balance('THB')).toBe(0);

  // once more: the remainder of 70 is line 1 of the allowance (again after the spend fact); the payout to the seller is the seller's
  const D2 = hashId({ deal: crypto.randomUUID() });
  R.bind('d2', D2); S.bind('d2', D2);
  const d2keys = { buyer: R.dealKey('d2').did, seller: S.dealKey('d2').did };
  await seen(R, A, () => !!R.deal(A)?.lines[1]?.opening);
  expect(R.deal(A)!.lines[1]!.opening!.cap).toBe(70);
  expect((await R.fact(A, 'representative', 'spend', { moves: [{ escrow: D2, terms: hashId({ plan: dplan, keys: d2keys } as unknown as Json) }] })).ok).toBe(true);
  expect((await R.spend({ escrow: A, line: 1 }, { escrow: D2, plan: dplan, keys: d2keys }, [{ payout: 0, cap: 50, to: S.address }])).error).toBe(null);
  await seen(R, D2, () => !!R.deal(D2));
  expect((await R.fact(D2, 'buyer', 'ok')).ok).toBe(true);
  await S.wallet.waitBalance('THB', 50);

  // P closed the allowance — the remainder of 20 goes back to P
  await seen(P, A, () => !!P.deal(A)?.lines[2]?.opening);
  expect((await P.fact(A, 'principal', 'close')).ok).toBe(true);
  await P.wallet.waitBalance('THB', 950);
  expect([P.wallet.balance('THB'), R.wallet.balance('THB'), S.wallet.balance('THB')]).toEqual([950, 0, 50]);
}, 300_000);
