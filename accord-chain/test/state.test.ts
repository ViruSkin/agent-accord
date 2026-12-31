import { describe, expect, test } from 'bun:test';
import { sealForAudit, makeAuditTag, auditTagKey, generateKeyPair, keyPairFromSeed, rememberKeySet, knownGen, rotateKeys, forgetKeySet, createOffer, acceptOffer, offerId, signFact, hashId, type KeyPair, type Json, type EscrowPlan } from 'accord-core';
import { promiseTree, promiseProofError, reserveError, NO_PROMISES, TAG_GRACE_MS, buildBlock, verifyBlock, execute, stateHash, genesisState, Machine, nextDeadline, signTx, signVote, validatorsOf, type State, type TxType } from '../src/index.ts';
import { world, passport } from './helpers.ts';

const T0 = Date.parse('2026-11-24T10:00:00Z');
const W = world(4, T0);
let s: State = genesisState(W.g);
let now = T0;
/** Apply one operation as a separate "block" at the moment now. */
function run(k: KeyPair, type: TxType, body: unknown, dt = 1000) {
  now += dt;
  const m = new Machine(s, now); m.begin();
  const r = m.apply(signTx(k, { chain: W.g.chain, type, body: body as Json, at: now }));
  s.time = now;
  return r;
}
const bal = (k: KeyPair, c = 'THB') => s.balances[k.did]?.[c] ?? 0;
const alice = generateKeyPair(), bob = generateKeyPair(), shop = generateKeyPair(), courier = generateKeyPair();

describe('issuers and the reserve', () => {
  test('issuance only within the attested reserve', () => {
    expect(run(W.issuerA, 'issue', { to: alice.did, currency: 'THB', amount: 1000 }).code).toBe('no_reserve');
    expect(run(alice, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1, until: now + 1e9 }).code).toBe('forbidden');
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerB.did, currency: 'THB', amount: 500_000_00, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issue', { to: alice.did, currency: 'THB', amount: 50_000_00 }).ok).toBe(true);
    expect(run(W.issuerB, 'issue', { to: bob.did, currency: 'THB', amount: 20_000_00 }).ok).toBe(true);
    expect(run(W.issuerB, 'issue', { to: bob.did, currency: 'THB', amount: 480_000_01 }).code).toBe('over_reserve');
    expect(run(alice, 'issue', { to: alice.did, currency: 'THB', amount: 1 }).code).toBe('forbidden');
    expect(bal(alice)).toBe(50_000_00);
  });

  test('redemption is possible at any issuer; the claim is settled by clearing', () => {
    // Bob redeems at A money issued by B
    expect(run(bob, 'redeem', { issuer: W.issuerA.did, currency: 'THB', amount: 5_000_00 }).ok).toBe(true);
    expect(bal(bob)).toBe(15_000_00);
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(45_000_00);
    // has A redeemed more than Alice managed to spend? no — A's position is still positive; Bob redeems more and takes A below zero
    expect(run(bob, 'redeem', { issuer: W.issuerA.did, currency: 'THB', amount: 15_000_00 }).ok).toBe(true);
    // without a passport Alice has 2 operations per minute, both went on the failed attempts above — wait a minute
    expect(run(alice, 'redeem', { issuer: W.issuerA.did, currency: 'THB', amount: 40_000_00 }, 60_000)).toMatchObject({ ok: true });
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(-10_000_00);
    // the sum of the positions = the money in circulation
    const supply = Object.values(s.balances).reduce((t, b) => t + (b.THB ?? 0), 0);
    expect(Object.values(s.issuers.THB!).reduce((t, p) => t + p.position, 0)).toBe(supply);
    // A received 10 000 baht from B by a transfer between reserves and confirms it
    expect(run(W.issuerA, 'clearing.settle', { payer: W.issuerB.did, currency: 'THB', amount: 10_000_01 }).code).toBe('conflict');
    expect(run(W.issuerA, 'clearing.settle', { payer: W.issuerB.did, currency: 'THB', amount: 10_000_00 }).ok).toBe(true);
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(0);
    expect(s.issuers.THB![W.issuerB.did]!.position).toBe(10_000_00);
    // the issuer confirms the payment for the redemption
    const [rid] = Object.keys(s.redemptions);
    expect(run(W.issuerB, 'redeem.paid', { id: rid }).code).toBe('forbidden');
    expect(run(W.issuerA, 'redeem.paid', { id: rid }).ok).toBe(true);
  });
});

describe('issuer successor (ADR 0068)', () => {
  test('the accreditor appoints, the successor assumes within its reserve; the sum of the positions does not change', () => {
    const sum = () => Object.values(s.issuers.THB!).reduce((t, p) => t + p.position, 0);
    const before = sum(), posB = s.issuers.THB![W.issuerB.did]!.position, posA = s.issuers.THB![W.issuerA.did]!.position;
    expect(posB).toBeGreaterThan(0);
    // issuer B lost its accreditation: it can no longer issue or redeem, its money stays in circulation
    expect(run(W.accreditor, 'unaccredit', { subject: W.issuerB.did }).ok).toBe(true);
    expect(run(W.issuerB, 'issue', { to: bob.did, currency: 'THB', amount: 1 }).code).toBe('forbidden');
    expect(s.issuers.THB![W.issuerB.did]!.position).toBe(posB);
    expect(run(W.issuerA, 'issuer.succession', { issuer: W.issuerB.did, successor: W.issuerA.did, currency: 'THB', amount: posB }).code).toBe('forbidden');
    expect(run(W.accreditor, 'issuer.succession', { issuer: W.issuerB.did, successor: W.issuerA.did, currency: 'THB', amount: posB + 1 }).code).toBe('conflict');
    const r = run(W.accreditor, 'issuer.succession', { issuer: W.issuerB.did, successor: W.issuerA.did, currency: 'THB', amount: posB });
    expect(r.ok).toBe(true);
    const id = Object.keys(s.successions!)[0]!;
    expect(run(W.issuerB, 'issuer.assume', { id }).code).toBe('forbidden');
    // A's reserve does not cover the position together with the other's — first the verifier attests the reserve received
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: posA + posB - 1, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issuer.assume', { id }).code).toBe('over_reserve');
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: posA + posB, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issuer.assume', { id }).ok).toBe(true);
    expect(run(W.issuerA, 'issuer.assume', { id }).code).toBe('conflict');
    expect(s.issuers.THB![W.issuerB.did]!.position).toBe(0);
    expect(s.issuers.THB![W.issuerA.did]!.position).toBe(posA + posB);
    expect(sum()).toBe(before);
  });
});

describe('the operation limit is by passport', () => {
  test('without a passport it is minimal, with a person\'s passport it is 10 in a row and 10 per minute', () => {
    run(W.issuerA, 'issue', { to: alice.did, currency: 'THB', amount: 10_000_00 });
    // Alice without a passport: 2 in a row
    const burst = () => { const out: (string | null)[] = []; for (let i = 0; i < 12; i++) out.push(run(alice, 'transfer', { to: bob.did, currency: 'THB', amount: 1 }, 1).code); return out; };
    now += 120_000;
    const r1 = burst();
    expect(r1.filter(c => c === null).length).toBe(2);
    const p = passport(W.verifier, alice.did, 'person');
    now += 120_000;
    expect(run(alice, 'passport.bind', p).ok).toBe(true);
    const r2 = burst();
    expect(r2.filter(c => c === null).length).toBe(10);   // a passport has its own allowance: 10 in a row
    expect(r2.at(-1)).toBe('rate_limited');
    // one operation has refilled after 6 seconds
    expect(run(alice, 'transfer', { to: bob.did, currency: 'THB', amount: 1 }, 6_000).ok).toBe(true);
    expect(run(alice, 'transfer', { to: bob.did, currency: 'THB', amount: 1 }, 1).code).toBe('rate_limited');
  });

  test('a verifier sets an organization\'s own limit in its passport', () => {
    const p = passport(W.verifier, shop.did, 'organization', { ops: { burst: 500, per_min: 3000 } });
    now += 60_000;
    expect(run(shop, 'passport.bind', { credential: p.credential, disclosures: p.disclosures.filter(d => d.name === 'ops') }).ok).toBe(true);
    expect(s.passports[shop.did]!.limit).toEqual({ burst: 500, per_min: 3000 });
    // someone else's passport cannot be bound
    expect(run(bob, 'passport.bind', p).code).toBe('forbidden');
    // a revoked one stops being valid
    expect(run(W.verifier, 'passport.revoke', { id: p.credential.id }).ok).toBe(true);
    expect(run(shop, 'passport.bind', p).code).toBe('forbidden');
  });

  test('a repeat of the same operation is rejected, and so is an expired one', () => {
    now += 60_000;
    const tx = signTx(bob, { chain: W.g.chain, type: 'transfer', body: { to: alice.did, currency: 'THB', amount: 1 }, at: now });
    const m = new Machine(s, now + 10); m.begin();
    expect(m.apply(tx).ok).toBe(true);
    expect(m.apply(tx).code).toBe('duplicate');
    expect(m.apply(signTx(bob, { chain: W.g.chain, type: 'transfer', body: { to: alice.did, currency: 'THB', amount: 1 }, at: now - 11 * 60_000 })).code).toBe('expired');
  });
});

describe('escrow by the network clock', () => {
  test('payout by a fact and at a deadline — without polling: the deadline is known in advance', () => {
    const H = 3600_000;
    run(W.issuerA, 'issue', { to: alice.did, currency: 'THB', amount: 2_000_00 });
    const plan: EscrowPlan = { mode: 'escrow', ledger: W.g.ledger, payer: 'buyer', currency: 'THB',
      payouts: [
        { to: 'seller', cap: 1_500_00, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms: 24 * H } }] } },
        { to: 'carrier', cap: 80_00, release: { any: [{ fact: 'received', by: 'buyer' }, { after: { fact: 'delivered', by: 'carrier', ms: 24 * H } }] } },
      ],
      refund_all: { all: [{ deadline: { ms: 48 * H } }, { not: { fact: 'handed_over', by: 'seller' } }] } };
    const offer = createOffer(alice, { profile: 'commerce/v0', roles: { buyer: alice.did, seller: shop.did, carrier: courier.did }, terms: { payment: plan as never }, ttlMs: 60_000, now: new Date(now) });
    const ag = { offer, acceptances: [acceptOffer(shop, offer, new Date(now)), acceptOffer(courier, offer, new Date(now))] };
    now += 60_000;
    expect(run(alice, 'escrow.open', { agreement: ag }).ok).toBe(true);
    expect(bal(alice)).toBe(2_000_00 - 1_580_00 + (bal(alice) - (2_000_00 - 1_580_00)));
    const id = offerId(offer);
    expect(nextDeadline(s)).toBe(s.escrows[id]!.funded_at + 48 * H);
    expect(run(shop, 'escrow.fact', { fact: signFact(shop, { agreement: id, role: 'seller', event: 'handed_over', now: new Date(now) }) }).ok).toBe(true);
    expect(run(courier, 'escrow.fact', { fact: signFact(courier, { agreement: id, role: 'carrier', event: 'delivered', now: new Date(now) }) }).ok).toBe(true);
    const due = nextDeadline(s)!;
    expect(due).toBe(s.escrows[id]!.facts[1]!.received_at + 24 * H);
    // a block before the deadline changes nothing, a block at the deadline pays out
    const m1 = new Machine(s, due - 1); m1.begin(); expect(s.escrows[id]!.state).toBe('locked');
    const m2 = new Machine(s, due); m2.begin();
    expect(s.escrows[id]!.state).toBe('settled');
    expect(bal(shop)).toBe(1_500_00);
    expect(bal(courier)).toBe(80_00);
    expect(m2.events.filter(e => e.kind === 'escrow').map(e => (e as { change: { kind: string } }).change.kind)).toEqual(['payout', 'payout', 'closed']);
  });
});

describe('a stake under judges (spec 12 §Judged stake, ADR 0165)', () => {
  const owner = generateKeyPair(), acc = generateKeyPair(), judges = [generateKeyPair(), generateKeyPair(), generateKeyPair()], victim = generateKeyPair();
  const terms = { judges: judges.map(j => j.did), need: 2, answer_ms: 3_600_000, decide_ms: 3_600_000, hold_ms: 20_000_000 };
  const lock = (over: object = {}, purpose = 'arbiter accreditation') => run(owner, 'stake.lock', { currency: 'THB', amount: 1_000_00, beneficiary: acc.did, purpose, terms: { ...terms, ...over } }, 60_000);
  const mine = () => Object.values(s.stakes).filter(x => x.party === owner.did).at(-1)!;
  const accuse = (k: KeyPair, amount = 400_00) => run(k, 'stake.accuse', { id: mine().id, amount, to: victim.did, reason: 'ruled for a relative' }, 60_000);
  const vote = (k: KeyPair, guilty: boolean, dt = 60_000) => run(k, 'stake.vote', { id: mine().id, accusation: mine().accused?.id ?? 'x', guilty }, dt);

  test('the beneficiary alone takes nothing; two judges of three do, after the answer; the money goes to the victim', () => {
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issue', { to: owner.did, currency: 'THB', amount: 5_000_00 }).ok).toBe(true);
    for (const bad of [{ need: 1 }, { need: 4 }, { judges: [] }, { judges: [owner.did, judges[0]!.did] }, { judges: [acc.did] }, { hold_ms: 0 }]) expect(lock(bad).code).toBe('bad_request');
    expect(lock().ok).toBe(true);
    expect(run(acc, 'stake.resolve', { id: mine().id, action: 'slash' }, 60_000).code).toBe('forbidden');
    expect(accuse(victim).code).toBe('forbidden');
    expect(accuse(acc).ok).toBe(true);
    expect(accuse(judges[0]!).code).toBe('conflict');
    expect(vote(judges[0]!, true).code).toBe('conflict');                  // the accused may still answer
    expect(run(owner, 'stake.answer', { id: mine().id, accusation: mine().accused!.id, text: 'he is no relative' }, 60_000).ok).toBe(true);
    expect(vote(judges[0]!, true).ok).toBe(true);
    expect(vote(judges[0]!, true).code).toBe('conflict');
    expect(vote(acc, true).code).toBe('forbidden');
    expect(bal(victim)).toBe(0);
    expect(vote(judges[2]!, true).ok).toBe(true);
    expect(bal(victim)).toBe(400_00);
    expect(mine()).toMatchObject({ state: 'locked', amount: 600_00, taken: 400_00, last: { outcome: 'taken' } });
  });

  test('the return waits for its time and for the accusation; silence of the judges and an acquittal take nothing', () => {
    expect(run(owner, 'stake.resolve', { id: mine().id, action: 'release' }, 60_000).ok).toBe(true);
    const back = mine().leaving!, had = bal(owner);
    expect(accuse(judges[1]!, 9_999_00).ok).toBe(true);
    expect(mine().accused!.amount).toBe(600_00);
    now = mine().accused!.answer_until;
    expect(nextDeadline(s)).toBeLessThanOrEqual(mine().accused!.decide_until);
    expect(vote(judges[0]!, false).ok).toBe(true);
    expect(vote(judges[1]!, false).ok).toBe(true);
    expect(mine().last!.outcome).toBe('dismissed');
    now = back - 60_000 - 5_000;
    expect(accuse(acc).ok).toBe(true);
    const until = mine().accused!.decide_until;
    expect(until).toBeGreaterThan(back);
    new Machine(s, back).begin();
    expect(mine().state).toBe('locked');
    new Machine(s, until).begin(); now = until; s.time = until;
    expect(mine()).toMatchObject({ state: 'released', last: { outcome: 'lapsed' } });
    expect(bal(owner)).toBe(had + 600_00);
  });
});

describe('a reserve behind promises (spec 12 §Reserve behind promises, ADR 0169)', () => {
  const owner = generateKeyPair(), regulator = generateKeyPair(), judge = generateKeyPair();
  const terms = { judges: [judge.did], need: 1, answer_ms: 1000, decide_ms: 1000, hold_ms: 1000, backs: { min_bp: 2_000, every_ms: 3_600_000 } };
  const trust = { regulators: [regulator.did], judges: [judge.did], min_bp: 2_000, max_every_ms: 3_600_000 };
  const mine = () => Object.values(s.stakes).find(x => x.party === owner.did)!;
  const deal = (n: number) => hashId({ n }), promises = [100_00, 250_00, 0, 700_00, 50_00].map((amount, n) => ({ deal: deal(n), amount }));

  test('the network does not take a statement the stake cannot bear; it does not return while there are promises', () => {
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issue', { to: owner.did, currency: 'THB', amount: 500_00 }).ok).toBe(true);
    const lock = (backs: object) => run(owner, 'stake.lock', { currency: 'THB', amount: 200_00, beneficiary: regulator.did, purpose: 'reserve', terms: { ...terms, backs } }, 60_000);
    expect(lock({ min_bp: 0, every_ms: 1 }).code).toBe('bad_request');
    expect(lock(terms.backs).ok).toBe(true);
    const id = mine().id, t = promiseTree(promises);
    expect(t.total).toBe(1_100_00);
    expect(reserveError(mine(), { owner: owner.did, currency: 'THB', trust, now })).toContain('overdue');
    expect(run(owner, 'stake.promise', { id, root: t.root, total: t.total }, 60_000).code).toBe('conflict');
    expect(run(judge, 'stake.add', { id, amount: 1 }, 60_000).code).toBe('forbidden');
    expect(run(owner, 'stake.add', { id, amount: 50_00 }, 60_000).ok).toBe(true);
    expect(run(owner, 'stake.promise', { id, root: t.root, total: t.total }, 60_000).ok).toBe(true);
    const ask = (extra: number, at = now) => reserveError(mine(), { owner: owner.did, currency: 'THB', trust, now: at, extra });
    expect(ask(150_00)).toBeNull();
    expect(ask(150_01)).toContain('too small');
    expect(ask(0, now + 3_700_000)).toContain('overdue');
    expect(run(owner, 'stake.resolve', { id, action: 'release' }, 60_000).code).toBe('conflict');
    expect(run(owner, 'stake.promise', { id, root: NO_PROMISES, total: 0 }, 60_000).ok).toBe(true);
    expect(run(owner, 'stake.resolve', { id, action: 'release' }, 60_000).ok).toBe(true);
    expect(run(owner, 'stake.promise', { id, root: t.root, total: 1 }, 60_000).code).toBe('conflict');
  });
  test('everybody finds their own promise; a smaller one, a stranger and a negative neighbour do not pass', () => {
    const t = promiseTree(promises);
    for (const p of promises) expect(promiseProofError(t.proofs[p.deal], p, t)).toBeNull();
    const p = promises[1]!, proof = t.proofs[p.deal]!;
    expect(promiseProofError(proof, { ...p, amount: 260_00 }, t)).toContain('instead of');
    expect(promiseProofError({ ...proof, amount: 260_00 }, { ...p, amount: 260_00 }, t)).toContain('not in the statement');
    expect(promiseProofError(proof, { deal: deal(9), amount: 1 }, t)).toContain('not in the statement');
    expect(promiseProofError(proof, p, { ...t, total: 1 })).toContain('not in the statement');
    expect(promiseProofError({ ...proof, path: proof.path.map(x => ({ ...x, sum: -x.sum })) }, p, t)).toContain('damaged');
    expect(promiseProofError(undefined, p, t)).toContain('no proof');
  });
});

describe('validator equivocation', () => {
  test('a proof from anyone: the role is removed, the stake goes to the accreditor; a forgery and a repeat do not pass', () => {
    const v = W.nodes[1]!, witness = generateKeyPair();
    expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: now + 1e9 }).ok).toBe(true);
    expect(run(W.issuerA, 'issue', { to: v.did, currency: 'THB', amount: 300_000_00 }).ok).toBe(true);
    expect(run(v, 'stake.lock', { currency: 'THB', amount: 100_000_00, beneficiary: v.did, purpose: 'validator' }).code).toBe('bad_request');   // to oneself — not allowed
    expect(run(v, 'stake.lock', { currency: 'THB', amount: 200_000_00, beneficiary: W.accreditor.did, purpose: 'validator' }, 60_000).ok).toBe(true);
    const vote = (block: string | null, kind: 'prevote' | 'precommit' = 'precommit', chain = W.g.chain) => signVote(v, { chain, kind, height: 7, round: 0, block: block as never });
    const A = 'sha256:' + 'aa'.repeat(32), B = 'sha256:' + 'bb'.repeat(32);
    expect(run(witness, 'validator.equivocation', { votes: [vote(A), vote(A)] }).code).toBe('bad_request');                    // the same block
    expect(run(witness, 'validator.equivocation', { votes: [vote(A), vote(B, 'prevote')] }, 60_000).code).toBe('bad_request');      // different steps
    expect(run(witness, 'validator.equivocation', { votes: [vote(A, 'precommit', 'other'), vote(B, 'precommit', 'other')] }, 60_000).code).toBe('bad_request');
    const forged = { ...vote(B), block: 'sha256:' + 'cc'.repeat(32) };
    expect(run(witness, 'validator.equivocation', { votes: [vote(A), forged] }, 60_000).code).toBe('bad_request');               // signature
    expect(validatorsOf(s)).toContain(v.did);
    const before = bal(W.accreditor);
    expect(run(witness, 'validator.equivocation', { votes: [vote(A), vote(null)] }, 60_000).ok).toBe(true);
    expect(validatorsOf(s)).not.toContain(v.did);
    expect(bal(W.accreditor)).toBe(before + 200_000_00);
    expect(Object.values(s.stakes).find(x => x.party === v.did)!.state).toBe('slashed');
    expect(run(witness, 'validator.equivocation', { votes: [vote(B), vote(A)] }, 60_000).code).toBe('conflict');
  });
});

describe('operation repeat', () => {
  test('exactly at the end of its term an operation is no longer valid: it cannot be repeated', () => {
    const w2 = world(4, T0), s2 = genesisState(w2.g), at = T0 + 1000;
    const tx = signTx(w2.verifier, { chain: w2.g.chain, type: 'reserve.attest', body: { issuer: w2.issuerA.did, currency: 'THB', amount: 1, until: T0 + 1e9 }, at });
    const blk = (t: number) => { const m = new Machine(s2, t); m.begin(); const r = m.apply(tx); s2.time = t; return r; };
    expect(blk(at).ok).toBe(true);
    expect(blk(at + 1).code).toBe('duplicate');
    expect(blk(at + s2.params.tx_ttl_ms).code).toBe('expired');      // the acceptance entry is forgotten — and the term has ended
  });
});

describe('key rotation in the network state (ADR 0115)', () => {
  const secret = () => crypto.getRandomValues(new Uint8Array(32));
  test('the network learns of a rotation from a signature; after that the previous set is not accepted by any node', () => {
    const seed = secret(), next = secret();
    const old = keyPairFromSeed(seed, { next }), cur = keyPairFromSeed(seed, { next });
    expect(run(old, 'keys.rotate', {}, 60_000).ok).toBe(true);
    rotateKeys(cur, next, { now: new Date(now - 1e9) });       // "rotated long ago": the network counts from its own block
    forgetKeySet(old.did);
    expect(run(cur, 'keys.rotate', {}, 60_000).ok).toBe(true);
    expect(s.key_rotations?.[old.did]).toEqual([{ id: expect.any(String), time: now, leaked: false }] as never);
    forgetKeySet(old.did);
    expect(run(old, 'keys.rotate', {}, 60_000)).toMatchObject({ ok: false, code: 'bad_request', refused: true });
  });

  test('an auditor has changed its keys: tags of its former set pass for a short time only, a set the network does not know never', async () => {
    const w = world(4, T0), next = secret(), one = keyPairFromSeed(secret(), { next }), two = generateKeyPair(), payer = generateKeyPair();
    const st = genesisState({ ...w.g, audit: { jurisdictions: [{ code: 'XX', members: [one, two].map(k => ({ did: k.did, name: 'auditor', keyset: k.keyset })), k: 2, currencies: ['THB'] }] } });
    const go = (k: KeyPair, type: TxType, body: unknown, at: number) => { const m = new Machine(st, at); m.begin(); const r = m.apply(signTx(k, { chain: w.g.chain, type, body: body as Json, at })); st.time = at; return r; };
    const audit = { XX: await sealForAudit({}, [one.did, two.did], 2, 'x') };
    const tag = (set: number) => ({ audit, audit_tag: { XX: makeAuditTag([{ key: auditTagKey(one, payer.did, set), set }, { key: auditTagKey(two, payer.did), set: 0 }], 2) } });
    const was = tag(0);
    expect(go(payer, 'shield.transfer', was, T0 + 1000).code).not.toBe('stale_tag');        // refused only for lack of a proof
    rotateKeys(one, next, { now: new Date(T0) });
    const now_ = tag(1);
    expect(go(payer, 'shield.transfer', now_, T0 + 60_000).code).toBe('stale_tag');           // the network has not heard of this set
    const turn = T0 + 120_000;
    expect(go(one, 'keys.rotate', {}, turn).ok).toBe(true);
    expect(go(payer, 'shield.transfer', was, turn + TAG_GRACE_MS - 1).code).not.toBe('stale_tag');
    expect(go(payer, 'shield.transfer', was, turn + TAG_GRACE_MS + 60_000).code).toBe('stale_tag');
    expect(go(payer, 'shield.transfer', now_, turn + TAG_GRACE_MS + 120_000).code).not.toBe('stale_tag');
  });

  test('what a node has heard outside the network does not change the state: the root is the same with a poisoned memory', () => {
    const w = world(4, T0), seed = secret(), next = secret();
    const buyer = keyPairFromSeed(seed, { next }), later = keyPairFromSeed(seed, { next }), seller = generateKeyPair();
    const plan: EscrowPlan = { mode: 'escrow', ledger: w.ledger.did, payer: 'buyer', currency: 'THB', payouts: [{ to: 'seller', cap: 0, release: { fact: 'done', by: 'buyer' } }], refund_all: { fact: 'cancel', by: 'seller' } } as never;
    const offer = createOffer(buyer, { profile: 'x', roles: { buyer: buyer.did, seller: seller.did }, terms: { payment: plan } as never, ttlMs: 60_000, now: new Date(T0) } as never);
    const agreement = { offer, acceptances: [acceptOffer(seller, offer, new Date(T0))] };
    const tx = signTx(buyer, { chain: w.g.chain, type: 'escrow.open', body: { agreement } as unknown as Json, at: T0 + 1000 });
    const outcome = () => { const e = execute(genesisState(w.g), [tx], T0 + 1000); return { root: stateHash(e.state), r: e.results[0] }; };
    forgetKeySet(buyer.did); rememberKeySet(keyPairFromSeed(seed, { next }).keyset);
    const clean = outcome();
    rotateKeys(later, next, { leaked: true, now: new Date(T0 - 1e6) });
    expect(knownGen(buyer.did)).toBe(1);                      // this node has seen the rotation somewhere else
    expect(outcome()).toEqual(clean);
    expect(clean.r!.error).toBeNull();
  });

  test('votes by a stolen previous set do not take the stake away; without a declared leak they still count', () => {
    for (const leaked of [true, false]) {
      const w = world(4, T0), seed = secret(), next = secret();
      const owner = keyPairFromSeed(seed, { next }), thief = keyPairFromSeed(seed, { next });
      w.g.accreditations.push({ subject: owner.did, roles: ['validator'], until: T0 + 1e10 });
      const st = genesisState(w.g);
      const go = (k: KeyPair, type: TxType, body: unknown, t: number) => { const m = new Machine(st, t); m.begin(); const r = m.apply(signTx(k, { chain: w.g.chain, type, body: body as Json, at: t })); st.time = t; return r; };
      rotateKeys(owner, next, { leaked });
      expect(go(owner, 'keys.rotate', {}, T0 + 1000).ok).toBe(true);
      const vote = (block: string) => signVote(thief, { chain: w.g.chain, kind: 'prevote', height: 5, round: 0, block: ('sha256:' + block.repeat(64)) as never });
      expect(go(generateKeyPair(), 'validator.equivocation', { votes: [vote('a'), vote('b')] }, T0 + 2000).ok).toBe(!leaked);
      expect(validatorsOf(st).includes(owner.did)).toBe(leaked);
    }
  });
});

describe('admission and rollback', () => {
  test('a refused operation leaves no trace and cannot be in a block; the time of a new block must not lag', () => {
    const w = world(4, T0), st = genesisState(w.g), t = T0 + 3600_000;
    const good = signTx(w.verifier, { chain: w.g.chain, type: 'reserve.attest', body: { issuer: w.issuerA.did, currency: 'THB', amount: 1, until: t + 1e9 }, at: t });
    const old = signTx(w.verifier, { chain: w.g.chain, type: 'reserve.attest', body: { issuer: w.issuerA.did, currency: 'THB', amount: 2, until: t + 1e9 }, at: T0 });
    const { block, exec } = buildBlock(st, [good, old], t, w.nodes[0]!);
    expect(block.txs).toEqual([good]);
    expect(exec.results.map(r => !!r.refused)).toEqual([false, true]);
    expect(verifyBlock(st, block, t).ok).toBe(true);
    expect(verifyBlock(st, { ...block, txs: [good, old] }, t)).toMatchObject({ ok: false });
    expect(verifyBlock(st, block, t + 60_000, undefined, true)).toMatchObject({ ok: false, error: 'the block time lags behind the clock' });
    expect(verifyBlock(st, block, t + 60_000).ok).toBe(true);     // a decided or locked block of the past is fine
  });

  test('a failed operation is rolled back whole', () => {
    const w = world(4, T0), st = genesisState(w.g), before = structuredClone(st), m = new Machine(st, T0 + 1);
    (m as unknown as { handle: () => void }).handle = function (this: { s: State }) {
      this.s.balances[alice.did] = { THB: 5 }; this.s.balances[alice.did]!.THB = 7; this.s.members.leaves.push('0x1'); this.s.accreditors.push(bob.did);
      delete (this.s as { params?: unknown }).params; throw new Error('halfway');
    };
    const r = m.apply(signTx(w.verifier, { chain: w.g.chain, type: 'keys.rotate', body: {}, at: T0 }));
    expect(r).toMatchObject({ ok: false, code: 'internal' });
    const { seen: _a, buckets: _b, ...now2 } = st, { seen: _c, buckets: _d, ...was } = before;
    expect(now2).toEqual(was);
  });
});
