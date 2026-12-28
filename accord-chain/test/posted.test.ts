// Common facts (spec 12 §Common facts, ADR 0112): one record settles every deal that refers to it.
import { expect, test } from 'bun:test';
import { generateKeyPair, createOffer, acceptOffer, offerId, postedTopic, type KeyPair, type Json, type EscrowPlan } from 'accord-core';
import { genesisState, Machine, nextDeadline, signTx, stateHash, type TxType } from '../src/index.ts';
import { world } from './helpers.ts';

test('one common fact settles many deals at once; it is posted once; a bound and a delay are respected', () => {
  let now = Date.parse('2026-12-28T10:00:00Z');
  const W = world(1, now), s = genesisState(W.g), station = generateKeyPair(), other = generateKeyPair(), carrier = generateKeyPair();
  const block = (t: number) => { now = t; const m = new Machine(s, now); m.begin(); return m; };
  const run = (k: KeyPair, type: TxType, body: unknown) => { const m = block(now + 1000); const r = m.apply(signTx(k, { chain: W.g.chain, type, body: body as Json, at: now })); s.time = now; return r; };
  const at = (t: number) => { block(t); s.time = t; };
  expect(run(W.verifier, 'reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000, until: now + 1e9 }).ok).toBe(true);

  const topic = postedTopic({ trip: 'X1', what: 'arrival' }), by = station.did;
  const late = { posted: { by, topic, field: 'late_min', min: 60 } }, fine = { posted: { by, topic, field: 'late_min', max: 59, ms: 10_000 } };
  const deal = () => {
    const p = generateKeyPair();
    expect(run(W.issuerA, 'issue', { to: p.did, currency: 'THB', amount: 1000 }).ok).toBe(true);
    const plan: EscrowPlan = { mode: 'escrow', ledger: W.g.ledger, payer: 'passenger', currency: 'THB', payouts: [{ to: 'carrier', cap: 1000, release: fine }], refund_all: late };
    const offer = createOffer(p, { profile: 'x/v0', roles: { passenger: p.did, carrier: carrier.did }, terms: { payment: plan as never }, ttlMs: 60_000, now: new Date(now) });
    expect(run(p, 'escrow.open', { agreement: { offer, acceptances: [acceptOffer(carrier, offer, new Date(now))] } })).toMatchObject({ ok: true });
    return { p, id: offerId(offer) };
  };
  const ds = [deal(), deal(), deal()];
  // someone else's word on the same topic means nothing
  expect(run(other, 'fact.post', { topic, values: { late_min: 500 } }).ok).toBe(true);
  expect(ds.map(d => s.escrows[d.id]!.state)).toEqual(['locked', 'locked', 'locked']);
  expect(run(other, 'fact.post', { topic: postedTopic({ trip: 'X2' }), values: { late_min: -1 } }).code).toBe('bad_request');
  // on time: the payout comes after the delay from the posting — a one-shot deadline known in advance
  const before = stateHash(s);
  expect(run(station, 'fact.post', { topic, values: { late_min: 12 } }).ok).toBe(true);
  expect(stateHash(s)).not.toBe(before);
  const due = nextDeadline(s)!;
  expect(due).toBe(s.posted![by]![topic]!.at + 10_000);
  at(due);
  expect(ds.map(d => s.escrows[d.id]!.state)).toEqual(['settled', 'settled', 'settled']);
  expect(run(station, 'fact.post', { topic, values: { late_min: 90 } }).code).toBe('conflict');
});
