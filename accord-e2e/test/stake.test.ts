// The stake of an arbiter and of a verifier under judges (spec 06 §Judging a stake, ADR 0165): the accreditor accuses, the judges decide, whoever has suffered gets the
// money, and the accreditation ends by itself.
import { expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(110_000);
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, type Did, type Json, type KeyPair } from '../../accord-core/src/index.ts';
import { ChainClient } from '../../accord-chain/src/index.ts';
import { Arbiter, startServer } from '../../accord-arbiter/src/index.ts';
import { Verifier, startServer as verServe } from '../../accord-verifier/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';

let w: World;
const judges = [generateKeyPair(), generateKeyPair(), generateKeyPair()], victim = generateKeyPair().did, stops: { (): void }[] = [];
const client = async (k: KeyPair) => { const c = await ChainClient.connect(w.chain.url, k, w.chain.chain); stops.push(() => c.close()); return c; };
const terms = { judges: judges.map(j => j.did), need: 2, answer_ms: 60_000, decide_ms: 60_000, hold_ms: 3_000 };
beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/stake/', import.meta.url).pathname });
  w.accreditor.setConfig({ stake_terms: terms, verifier_min_stake: { amount: 300_000, currency: CUR } });
  stops.push(await w.accreditor.watchStakes());
}, 110_000);
afterAll(() => { for (const s of stops) s(); w?.stop(); });
const seen = (t: () => boolean) => new Promise<void>(r => { const off = w.onTrustChange(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
const stakeOf = async (who: Did) => Object.values(w.chainNode.state.stakes).filter(s => s.party === who).at(-1)!;

test('an arbiter: judged by two of three, the victim is paid, it is no longer accredited', async () => {
  const a = await Arbiter.init(join(w.dir, 'biased'), { name: 'Biased', tariff: w.arbiterTariffs[0]! }), s = startServer(a, 0); stops.push(() => s.stop(true));
  a.node.setConfig({ public_url: `http://127.0.0.1:${s.port}` });
  const party = await a.node.connectChain(w.chain); stops.push(() => party.close());
  await w.issue(a.did, 500_000);
  await a.applyForAccreditation({ accreditor: w.accreditor.did, url: w.accreditorUrl, stake: 500_000, currency: CUR, name: 'Biased' });
  await w.accreditor.approve(w.accreditor.applications().at(-1)!.id, { days: 30 });
  await seen(() => w.trustView().accreditedArbiters().some(x => x.did === a.did));
  await expect(w.accreditor.revoke(a.did, 'bias', new Date(), { slash: true })).rejects.toThrow('only by its judges');
  const accusation = await w.accreditor.accuse(a.did, { amount: 200_000, to: victim, reason: 'ruled for a relative' }), stake = await stakeOf(a.did);
  await new Promise<void>(r => { const t = () => !!a.stakes()[0]?.accused, off = party.client.on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
  await a.answerAccusation(stake.id, 'he is no relative');
  for (const j of judges.slice(0, 2)) expect((await (await client(j)).send('stake.vote', { id: stake.id, accusation, guilty: true })).ok).toBe(true);
  expect(w.chainNode.state.balances[victim]![CUR]).toBe(200_000);
  expect(await stakeOf(a.did)).toMatchObject({ state: 'locked', amount: 300_000 });
  await seen(() => !w.trustView().accreditedArbiters().some(x => x.did === a.did));
});

test('a verifier: only with a stake; it asks the stake back and is no longer accredited', async () => {
  const v = await Verifier.init(join(w.dir, 'verifier-2')), s = verServe(v, 0); stops.push(() => s.stop(true));
  const ch = new HttpChannel(w.accreditorUrl), about = { name: 'Center No. 2', contact: 'claims@center2.example', kinds: ['person' as const], url: `http://127.0.0.1:${s.port}` };
  await expect(v.applyForAccreditation(ch, w.accreditor.did, w.accreditorUrl, about)).rejects.toThrow('requires a stake');
  await w.issue(v.did, 300_000);
  const c = await client(v.keys);
  await v.applyForAccreditation(ch, w.accreditor.did, w.accreditorUrl, about, async (body: Record<string, Json>) => { const r = await c.send('stake.lock', body); if (!r.ok) throw new Error(r.error!); return r.id; });
  await w.accreditor.approve(w.accreditor.applications().at(-1)!.id);
  await seen(() => !!w.trustView().accreditationFor(v.did, 'person', new Date()));
  const stake = await stakeOf(v.did);
  expect(stake).toMatchObject({ amount: 300_000, terms, purpose: 'verifier accreditation' });
  expect((await c.send('stake.resolve', { id: stake.id, action: 'release' })).ok).toBe(true);
  await seen(() => !w.trustView().accreditationFor(v.did, 'person', new Date()));
  await new Promise<void>(r => { const t = () => c.account?.stakes.find(x => x.id === stake.id)?.state === 'released', off = c.on(() => { if (t()) { off(); r(); } }); if (t()) { off(); r(); } });
  expect(w.chainNode.state.balances[v.did]![CUR]).toBe(300_000);
});
