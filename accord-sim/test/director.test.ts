// World stories: each one reaches its own outcome by itself, driven by events.
import { expect, test, beforeAll, afterAll } from 'bun:test';
import type { HashId } from 'accord-core';
import { generateWorld } from '../src/spec.ts';
import { startSimWorld, type SimWorld } from '../src/world.ts';
import { Director, type Story } from '../src/director.ts';

let w: SimWorld, d: Director;
beforeAll(async () => {
  // shortened deadlines: 8 s to confirm after "delivered"
  w = await startSimWorld(generateWorld({ seed: 42 }), { dir: new URL('../.test-data/director/', import.meta.url).pathname, spheres: [], policy: { confirm_ms: 8000, handover_ms: 60_000 } });
  d = new Director(w, { speed: 50 });
}, 120_000);
afterAll(() => { d?.stop(); w?.stop(); });

const closed = (id: HashId) => new Promise<{ state: string }>(res => {
  const done = d.outcomes.find(o => o.id === id);
  if (done) return res(done);
  const off = d.onClosed(o => { if (o.id === id) { off(); res(o); } });
});

/** Deal facts as the buyer's wallet sees them (from network events). */
const facts = (buyer: number, id: HashId) => (w.buyers[buyer]!.agent.party!.deal(id)?.facts ?? []).map(f => f.event);

async function story(s: Story, buyer: number) {
  let id: HashId | null = null;
  for (let i = 0; i < 4 && !id; i++) id = await d.shop(w.buyers[buyer]!, s);   // the need is random — sometimes there is no delivery
  expect(id).not.toBeNull();
  return { id: id!, out: await closed(id!) };
}

test('an ordinary purchase: handed over, delivered, received — payouts; the buyer left a review', async () => {
  const { id, out } = await story('happy', 0);
  expect(out.state).toBe('settled');
  expect(facts(0, id)).toContain('received');
  const reviewed = new Promise<void>(res => { const t = () => (w.buyers[0]!.agent.log as { list(): Promise<{ type: string }[]> }).list().then(l => l.some(r => r.type === 'accord.review') ? res() : void 0); const off = w.buyers[0]!.agent.log.onAppend(() => { void t(); }); void t(); void off; });
  await reviewed;
}, 60_000);

test('the buyer is silent — the payout happens by itself at the deadline', async () => {
  const { out } = await story('silent', 1);
  expect(out.state).toBe('settled');
}, 120_000);

test('the wrong item arrived — a dispute: nothing to the shop, the money for the goods back to the buyer', async () => {
  const { id, out } = await story('wrong_item', 2);
  expect(out.state).toBe('settled');
  // with an arbiter — its ruling; a cheap purchase goes without an arbiter (the fee exceeds the caps) — then a settlement; amounts are hidden on the network
  expect(facts(2, id).some(e => e === 'ruling' || e === 'settlement')).toBe(true);
  expect(facts(2, id)).toContain('disputed');
}, 60_000);

test('a lost parcel — a dispute; if the cargo is insured, the insurer pays the shop', async () => {
  const { id, out } = await story('lost', 3);
  expect(out.state).toBe('settled');
  expect(facts(3, id)).not.toContain('delivered');
  expect(facts(3, id).some(e => e === 'ruling' || e === 'settlement')).toBe(true);
}, 90_000);

test('settlement: 70% to the shop, the rest to the buyer — without an arbiter', async () => {
  const { id, out } = await story('settlement', 4);
  expect(out.state).toBe('settled');
  expect(facts(4, id).filter(e => e === 'settlement').length).toBe(3);
}, 60_000);

test('the revocation of an arbiter\'s accreditation is visible in the accreditor\'s journal', async () => {
  await d.revokeArbiter();
  expect((await w.accreditor.log.list()).some(r => r.type === 'accord.accreditation.revoke')).toBe(true);
}, 60_000);
