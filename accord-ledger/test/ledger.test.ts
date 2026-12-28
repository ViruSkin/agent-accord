import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { watchEscrows, type EscrowUpdate, generateKeyPair, createOffer, acceptOffer, offerId, signFact, HttpChannel, openEscrow, submitFact, ledgerTransfer, watchLedger, depositToEscrow, type AccountUpdate,
  type EscrowPlan, type Agreement, type KeyPair } from 'accord-core';
import { Ledger, startServer } from '../src/index.ts';

const dir = new URL('../.test-data/ledger/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
let now = Date.parse('2026-11-23T12:00:00Z');
const H = 3600_000;
const ledger = await Ledger.init(dir, () => now);
const srv = startServer(ledger, 0, '127.0.0.1');
afterAll(() => { srv.stop(true); rmSync(dir, { recursive: true, force: true }); });
const ch = new HttpChannel(`http://127.0.0.1:${srv.port}`);

// A made-up sphere: a cake order. A client, a confectioner, a courier.
const client = generateKeyPair(), baker = generateKeyPair(), courier = generateKeyPair();
const roles = { client: client.did, baker: baker.did, courier: courier.did };
const plan = (): EscrowPlan => ({ mode: 'escrow', ledger: ledger.did, payer: 'client', currency: 'XTS',
  payouts: [
    { to: 'baker', cap: 5000, amount_from: { fact: 'baked', by: 'baker', field: 'amount' },
      release: { any: [{ fact: 'got', by: 'client' }, { all: [{ after: { fact: 'brought', by: 'courier', ms: 24 * H } }, { not: { fact: 'complaint', by: 'client' } }] }] } },
    { to: 'courier', cap: 500, release: { any: [{ fact: 'got', by: 'client' }, { all: [{ after: { fact: 'brought', by: 'courier', ms: 24 * H } }, { not: { fact: 'complaint', by: 'client' } }] }] } },
  ],
  refund_all: { all: [{ deadline: { ms: 48 * H } }, { not: { fact: 'handed', by: 'baker' } }] } });

function deal(): Agreement {
  const offer = createOffer(client, { profile: 'cake-demo/v0', roles, terms: { payment: plan() as never }, ttlMs: 60_000, now: new Date(now) });
  return { offer, acceptances: [acceptOffer(baker, offer, new Date(now)), acceptOffer(courier, offer, new Date(now))] };
}
const fact = (k: KeyPair, a: Agreement, role: string, event: string, data: object | null = null) =>
  submitFact(ch, k, ledger.did, signFact(k, { agreement: offerId(a.offer), role, event, data: data as never }));
const bal = (k: KeyPair) => ledger.balance(k.did, 'XTS');

describe('sending changes', () => {
  test('the parties get the lock, facts and payouts at once; an outsider gets nothing', async () => {
    ledger.mint(client.did, 100000, 'XTS');
    const got: Record<string, EscrowUpdate[]> = { client: [], baker: [], courier: [], stranger: [] };
    const stranger = generateKeyPair();
    const url = `http://127.0.0.1:${srv.port}`;
    // each party waits for the "closed" event — on the event, without waiting "just in case"
    const closedFor: Record<string, Promise<void>> = {};
    const resolvers: Record<string, () => void> = {};
    for (const n of ['client', 'baker', 'courier']) closedFor[n] = new Promise(r => { resolvers[n] = r; });
    const subs = ([['client', client], ['baker', baker], ['courier', courier], ['stranger', stranger]] as const)
      .map(([n, k]) => watchEscrows(url, k, ledger.did, u => { got[n]!.push(u); if (u.change.kind === 'closed') resolvers[n]?.(); }));
    await Promise.all(subs.map(s => s.ready));
    const a = deal();
    await openEscrow(ch, client, ledger.did, a);
    await fact(baker, a, 'baker', 'handed');
    await fact(courier, a, 'courier', 'brought');
    await fact(client, a, 'client', 'got');
    await Promise.all(Object.values(closedFor));
    const kinds = (n: string) => got[n]!.filter(u => u.escrow?.id === offerId(a.offer)).map(u => u.change.kind === 'fact' ? 'fact:' + u.change.fact.event : u.change.kind);
    for (const n of ['client', 'baker', 'courier']) expect(kinds(n)).toEqual(['opened', 'fact:handed', 'fact:brought', 'fact:got', 'payout', 'payout', 'closed']);
    expect(kinds('stranger')).toEqual([]);
    // the fact in the event is the party's signed original
    const f = got.baker!.find(u => u.change.kind === 'fact' && u.change.fact.event === 'brought')!.change as { fact: { party: string } };
    expect(f.fact.party).toBe(courier.did);
    subs.forEach(s => s.close());
  });
});

describe('ledger', () => {
  test('issuance and transfer', async () => {
    const b0 = bal(client);
    // the balance comes by subscription: a snapshot, then every movement of funds
    const seen: AccountUpdate[] = [];
    let first!: () => void; const snap = new Promise<void>(r => { first = r; });
    const minted = new Promise<void>(res => {
      const sub = watchLedger(`http://127.0.0.1:${srv.port}`, client, ledger.did, { account: a => { seen.push(a); if (seen.length === 1) first(); if ((a.balances.XTS ?? 0) === b0 + 100000) { sub.close(); res(); } } });
    });
    await snap;
    ledger.mint(client.did, 100000, 'XTS');
    await minted;
    expect(seen[0]!.balances.XTS ?? 0).toBe(b0);
    const k0 = bal(baker);
    await ledgerTransfer(ch, client, ledger.did, baker.did, 100, 'XTS');
    expect(bal(baker)).toBe(k0 + 100);
    await expect(ledgerTransfer(ch, baker, ledger.did, client.did, k0 + 1000, 'XTS')).rejects.toThrow(/insufficient_funds/);
  });

  test('happy path: lock → facts → "received" → payouts, the remainder goes back', async () => {
    const a = deal();
    const before = { c: bal(client), b: bal(baker), k: bal(courier) };
    const e0 = await openEscrow(ch, client, ledger.did, a);
    expect(e0.state).toBe('locked');
    expect(bal(client)).toBe(before.c - 5500);
    await fact(baker, a, 'baker', 'baked', { amount: 4700 });   // it came out cheaper than the maximum
    await fact(baker, a, 'baker', 'handed');
    await fact(courier, a, 'courier', 'brought');
    const e = await fact(client, a, 'client', 'got');
    expect(e.state).toBe('settled');
    expect(bal(baker)).toBe(before.b + 4700);
    expect(bal(courier)).toBe(before.k + 500);
    expect(bal(client)).toBe(before.c - 5200);   // 300 came back
    expect(e.refunded).toBe(300);
    // closure certificate: roles and shares, without prices
    expect(e.closure?.state).toBe('settled');
    expect(e.closure?.shares).toEqual({ baker: 9400, courier: 10000 });
    expect(e.closure?.roles.client).toBe(client.did);
  });

  test('the nearest deadline is counted from the facts', async () => {
    const a = deal();
    await openEscrow(ch, client, ledger.did, a);
    expect(ledger.nextDeadline()).toBe(now + 48 * H);                    // the deadline for handing over the order
    await fact(courier, a, 'courier', 'brought');
    expect(ledger.nextDeadline()).toBe(now + 24 * H);                    // a day for confirmation is nearer
    await fact(client, a, 'client', 'got');
  });

  test('the client is silent: a payout at the deadline after "delivered"', async () => {
    const a = deal();
    await openEscrow(ch, client, ledger.did, a);
    await fact(baker, a, 'baker', 'handed');
    await fact(courier, a, 'courier', 'brought');
    now += 23 * H; ledger.fireDue();
    expect((ledger.view(ledger.escrow(offerId(a.offer))!)).state).toBe('locked');
    now += 2 * H; ledger.fireDue();
    expect((ledger.view(ledger.escrow(offerId(a.offer))!)).state).toBe('settled');
  });

  test('the client\'s complaint blocks the payout at the deadline — the funds wait (the arbiter comes later)', async () => {
    const a = deal();
    await openEscrow(ch, client, ledger.did, a);
    await fact(baker, a, 'baker', 'handed');
    await fact(courier, a, 'courier', 'brought');
    await fact(client, a, 'client', 'complaint', { text: 'the wrong cake' });
    now += 100 * H; ledger.fireDue();
    const s = ledger.view(ledger.escrow(offerId(a.offer))!);
    expect(s.state).toBe('locked');
    expect(s.payouts.every(p => p.paid === null)).toBe(true);
  });

  test('the contractor did not hand over the order in time — a full refund', async () => {
    const a = deal();
    const c0 = bal(client);
    await openEscrow(ch, client, ledger.did, a);
    now += 49 * H; ledger.fireDue();
    expect((ledger.view(ledger.escrow(offerId(a.offer))!)).state).toBe('refunded');
    expect(bal(client)).toBe(c0);
  });

  test('protections', async () => {
    const a = deal();
    await expect(openEscrow(ch, baker, ledger.did, a)).rejects.toThrow(/payer/);
    await expect(openEscrow(ch, client, ledger.did, { ...a, acceptances: a.acceptances.slice(0, 1) })).rejects.toThrow(/not everyone has signed/);
    await openEscrow(ch, client, ledger.did, a);
    await expect(openEscrow(ch, client, ledger.did, a)).rejects.toThrow(/already/);
    // a fact in someone else's role, a fact from an outsider, the status to an outsider
    await expect(fact(courier, a, 'baker', 'handed')).rejects.toThrow(/role/);
    // an outsider cannot send a fact for someone else's deal
    const stranger = generateKeyPair();
    await expect(submitFact(ch, stranger, ledger.did, signFact(baker, { agreement: offerId(a.offer), role: 'baker', event: 'handed' }))).rejects.toThrow(/forbidden/);
    const poor = generateKeyPair();
    const offer = createOffer(poor, { profile: 'cake-demo/v0', roles: { ...roles, client: poor.did }, terms: { payment: plan() as never }, ttlMs: 60_000, now: new Date(now) });
    await expect(openEscrow(ch, poor, ledger.did, { offer, acceptances: [acceptOffer(baker, offer, new Date(now)), acceptOffer(courier, offer, new Date(now))] })).rejects.toThrow(/insufficient_funds/);
  });
});

describe('deposits, payout cancellation, settlement', () => {
  const arbiter = generateKeyPair();
  const roles3 = { client: client.did, baker: baker.did, arbiter: arbiter.did };
  const plan3 = (): EscrowPlan => ({ mode: 'escrow', ledger: ledger.did, payer: 'client', currency: 'XTS',
    payouts: [
      { to: 'baker', cap: 1000, amount_from: [{ fact: 'ruling', by: 'arbiter', field: 'baker' }, { fact: 'settle', by: 'client', field: 'baker' }],
        release: { any: [{ fact: 'got', by: 'client' }, { fact: 'ruling', by: 'arbiter' }, { agree: { fact: 'settle', by: ['client', 'baker'] } }] } },
      // the arbiter's fee: only by a ruling; cancelled if the deal was resolved without it
      { to: 'arbiter', cap: 100, amount_from: { fact: 'ruling', by: 'arbiter', field: 'arbiter' }, release: { fact: 'ruling', by: 'arbiter' },
        cancel: { any: [{ fact: 'got', by: 'client' }, { agree: { fact: 'settle', by: ['client', 'baker'] } }] }, from_deposits: true },
    ],
    refund_all: { deadline: { ms: 1000 * H } }, forfeit_from: { fact: 'ruling', by: 'arbiter', field: 'forfeit' } });
  const deal3 = (): Agreement => {
    const offer = createOffer(client, { profile: 'cake-demo/v0', roles: roles3, terms: { payment: plan3() as never }, ttlMs: 60_000, now: new Date(now) });
    return { offer, acceptances: [acceptOffer(baker, offer, new Date(now)), acceptOffer(arbiter, offer, new Date(now))] };
  };

  test('without a dispute the arbiter\'s fee is cancelled, the deal closes', async () => {
    const a = deal3(); const c0 = bal(client);
    await openEscrow(ch, client, ledger.did, a);
    const e = await fact(client, a, 'client', 'got');
    expect(e.state).toBe('settled');
    expect(e.payouts.find(p => p.role === 'arbiter')!.cancelled).toBe(true);
    expect(c0 - bal(client)).toBe(1000);   // paid only for the goods
  });

  test('dispute: the opener\'s deposit, a ruling — the loser loses the deposit, the winner gets theirs back', async () => {
    ledger.mint(baker.did, 1000, 'XTS');
    const a = deal3(); const c0 = bal(client), b0 = bal(baker), r0 = bal(arbiter);
    await openEscrow(ch, client, ledger.did, a);
    await depositToEscrow(ch, client, ledger.did, offerId(a.offer), 100);       // opened a dispute — put in the arbiter's fee
    await depositToEscrow(ch, baker, ledger.did, offerId(a.offer), 100);        // the respondent put it in too, to contest
    const e = await fact(arbiter, a, 'arbiter', 'ruling', { baker: 300, arbiter: 100, forfeit: ['baker'], reason: 'the confectioner is in the wrong' });
    expect(e.state).toBe('settled');
    expect(bal(arbiter) - r0).toBe(100);
    expect(bal(baker) - b0).toBe(300 - 100);              // got 300, lost the deposit of 100
    expect(c0 - bal(client)).toBe(300);                    // 300 for the cake; its own deposit came back
  });

  test('settlement: both parties signed the same thing — a payout by it, no arbiter needed', async () => {
    const a = deal3(); const c0 = bal(client), b0 = bal(baker);
    await openEscrow(ch, client, ledger.did, a);
    await fact(client, a, 'client', 'settle', { baker: 600 });
    expect(ledger.escrow(offerId(a.offer))!.state).toBe('locked');            // one signature is not enough
    await fact(baker, a, 'baker', 'settle', { baker: 500 });
    expect(ledger.escrow(offerId(a.offer))!.state).toBe('locked');            // the data did not match
    // the confectioner reconsidered the offer and signed the same as the client — the latest signatures count
    const e = await fact(baker, a, 'baker', 'settle', { baker: 600 });
    expect(e.state).toBe('settled');
    expect(bal(baker) - b0).toBe(600);
    expect(e.payouts.find(p => p.role === 'arbiter')!.cancelled).toBe(true);
    void c0;
  });
});
