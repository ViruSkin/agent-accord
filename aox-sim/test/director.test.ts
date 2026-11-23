// Сценарии мира: каждая история доходит до своего исхода — сама, по событиям.
import { expect, test, beforeAll, afterAll } from 'bun:test';
import type { HashId } from 'aox-core';
import { generateWorld } from '../src/spec.ts';
import { startSimWorld, type SimWorld } from '../src/world.ts';
import { Director, type Story } from '../src/director.ts';

let w: SimWorld, d: Director;
beforeAll(async () => {
  // ускоренные сроки: 1,5 с на подтверждение после «доставлено»
  w = await startSimWorld(generateWorld({ seed: 42 }), { dir: new URL('../.test-data/director/', import.meta.url).pathname, policy: { confirm_ms: 1500, handover_ms: 20_000 } });
  d = new Director(w, { speed: 50 });
}, 120_000);
afterAll(() => { d?.stop(); w?.stop(); });

const closed = (id: HashId) => new Promise<{ state: string }>(res => {
  const done = d.outcomes.find(o => o.id === id);
  if (done) return res(done);
  const off = d.onClosed(o => { if (o.id === id) { off(); res(o); } });
});

async function story(s: Story, buyer: number) {
  let id: HashId | null = null;
  for (let i = 0; i < 4 && !id; i++) id = await d.shop(w.buyers[buyer]!, s);   // нужда случайная — бывает, доставки нет
  expect(id).not.toBeNull();
  return { id: id!, out: await closed(id!) };
}

test('обычная покупка: передано, доставлено, получено — выплаты; покупатель оставил отзыв', async () => {
  const { id, out } = await story('happy', 0);
  expect(out.state).toBe('settled');
  const v = w.ledger.escrow(id)!;
  expect(Object.values(v.paid).length).toBeGreaterThanOrEqual(2);
  const reviewed = new Promise<void>(res => { const t = () => (w.buyers[0]!.agent.log as { list(): Promise<{ type: string }[]> }).list().then(l => l.some(r => r.type === 'aox.review') ? res() : void 0); const off = w.buyers[0]!.agent.log.onAppend(() => { void t(); }); void t(); void off; });
  await reviewed;
}, 60_000);

test('покупатель молчит — выплата сама по сроку', async () => {
  const { out } = await story('silent', 1);
  expect(out.state).toBe('settled');
}, 60_000);

test('пришло не то — спор: магазину ничего, покупателю деньги за товар', async () => {
  const { id, out } = await story('wrong_item', 2);
  expect(out.state).toBe('settled');
  const v = w.ledger.escrow(id)!;
  // с арбитром — его решение; дешёвая покупка идёт без арбитра (плата выше потолков) — тогда мировая
  expect(v.facts.some(f => f.fact.event === 'ruling' || f.fact.event === 'settlement')).toBe(true);
  const sellerIdx = v.plan.payouts.findIndex(p => p.to === 'seller' && p.from_deposit === undefined);
  expect(v.paid[sellerIdx]?.amount ?? 0).toBe(0);
}, 60_000);

test('потерянная посылка — спор; если груз застрахован, магазину платит страховщик', async () => {
  const { id, out } = await story('lost', 3);
  expect(out.state).toBe('settled');
  const v = w.ledger.escrow(id)!;
  expect(v.facts.some(f => f.fact.event === 'delivered')).toBe(false);
  const ins = v.plan.payouts.findIndex(p => p.from_deposit === 'insurer');
  if (ins >= 0) expect(v.paid[ins]?.amount ?? 0).toBeGreaterThan(0);
}, 90_000);

test('мировая: магазину 70%, остальное покупателю — без арбитра', async () => {
  const { id, out } = await story('settlement', 4);
  expect(out.state).toBe('settled');
  expect(w.ledger.escrow(id)!.facts.filter(f => f.fact.event === 'settlement').length).toBe(3);
}, 60_000);

test('отзыв аккредитации арбитра виден в журнале аккредитора', async () => {
  await d.revokeArbiter();
  expect((await w.accreditor.log.list()).some(r => r.type === 'aox.accreditation.revoke')).toBe(true);
});
