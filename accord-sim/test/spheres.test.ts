// Every sphere of the demonstration world lives one story from a wish to the money paid out.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(180_000);
import { generateWorld } from '../src/spec.ts';
import { startSimWorld, type SimWorld } from '../src/world.ts';
import { SPHERES } from '../src/spheres/index.ts';
import { makeRand } from '../src/random.ts';

let w: SimWorld;
beforeAll(async () => {
  const spec = generateWorld({ seed: 42 });
  w = await startSimWorld({ ...spec, shops: spec.shops.slice(0, 1), carriers: spec.carriers.slice(0, 1), buyers: spec.buyers.slice(0, 1) }, { dir: new URL('../.test-data/spheres/', import.meta.url).pathname });
}, 240_000);
afterAll(() => w?.stop());

for (const id of Object.keys(SPHERES)) test.concurrent(id, async () => {
  const said: string[] = [];
  await w.spheres.find(s => s.id === id)!.story({ r: makeRand(3), pause: a => Bun.sleep(a * 100), log: s => said.push(s) });
  expect(said.length).toBeGreaterThan(0);
});
