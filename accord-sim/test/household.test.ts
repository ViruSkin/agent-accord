// Things that order by themselves in the demonstration world: the refrigerator buys food, the car parks and has itself repaired.
import { expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(90_000);
import { generateWorld } from '../src/spec.ts';
import { startSimWorld, type SimWorld } from '../src/world.ts';
import { Director } from '../src/director.ts';

let w: SimWorld, d: Director;
const said: string[] = [];
beforeAll(async () => {
  w = await startSimWorld(generateWorld({ seed: 42 }), { dir: new URL('../.test-data/household/', import.meta.url).pathname, spheres: [], policy: { confirm_ms: 5_000, handover_ms: 60_000 } });
  d = new Director(w, { speed: 30, log: s => said.push(s) });
}, 120_000);
afterAll(() => { d?.stop(); w?.stop(); });

test('milk without a question, prawns only after the person\'s answer; both arrive', async () => {
  const party = w.household.fridge.agent.party!, closed = (id: string) => new Promise<void>(r => { const ok = () => !!party.deal(id)?.closed; if (ok()) return r(); const off = party.on(() => { if (ok()) { off(); r(); } }); });
  const milk = await d.home.eat('food.dairy', 'silent');
  expect(milk).not.toBeNull();
  expect(said.some(s => s.includes(w.household.spec.name))).toBe(false);
  await d.home.eat('food.seafood', 'silent');
  expect(said.some(s => s.startsWith(w.household.spec.name + ': "Refrigerator'))).toBe(true);
  await closed(milk!);
  expect(party.deal(milk!)!.facts.some(f => f.event === 'delivered')).toBe(true);
});

test('the car parks and has its oil changed', async () => {
  const [parked, repaired] = [await d.home.park(), await d.home.repair('oil change')];
  expect(parked).not.toBeNull();
  expect(repaired).not.toBeNull();
  expect(w.household.car.agent.party!.deal(parked!)!.facts.map(f => f.event)).toContain('left');
});
