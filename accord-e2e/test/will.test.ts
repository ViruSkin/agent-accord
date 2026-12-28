// A will (ADR 0133) through the people's own gateways: made in words, filed with the registry; a mistaken record is stopped by the person;
// after the death the heirs' agents receive everything by themselves.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(40_000);
import { createEnvelope, generateKeyPair, HttpChannel, request, serveParticipant, MT_WILL_FILE, type Did } from '../../accord-core/src/index.ts';
import { Party } from '../../accord-chain/src/index.ts';
import { coreTools, HitBook, type Gateway } from '../../accord-gateway/src/index.ts';
import { CivilRegistry } from '../../accord-verifier/examples/civil-registry/registry.ts';
import { startBoardWorld, type BoardWorld, type Person } from '../src/board-world.ts';
import { CUR } from '../src/world.ts';

const dir = new URL('../.test-data/will/', import.meta.url).pathname;
let w: BoardWorld, ann: Person, son: Person, friend: Person, registry: CivilRegistry, office: { did: Did; url: string }, party: Party, srv: ReturnType<typeof serveParticipant>;
const run = (g: Gateway, name: string, a: Record<string, unknown> = {}) => coreTools(g, new HitBook()).find(t => t.name === name)!.run(a) as Promise<Record<string, any>>;
const event = async (g: Gateway, kind: string, text = '') => { for (let seq = 0; ;) { const e = await g.nextEvent(seq); seq = e.seq; if (e.kind === kind && JSON.stringify(e.data).includes(text)) return e.data as Record<string, any>; } };
const who = (p: Person) => ({ name: p.name, did: p.gw.did, url: p.url });
const has = (p: Person) => p.gw.agent.party!.wallet.balance(CUR);

beforeAll(async () => {
  w = await startBoardWorld({ dir });
  [ann, son, friend] = [await w.person('Ann', 'W-1', 90_000), await w.person('Son', 'W-2', 0), await w.person('Friend', 'W-3', 0)];
  await w.accreditChain(ann.gw.agent.credentialState()!.credential!.issuer, ['verifier']);
  for (const p of [ann, son, friend]) await p.gw.agent.enrollPassport();
  const keys = generateKeyPair();
  party = await Party.open({ dir: dir + 'civil', keys, url: w.chain.url, chain: w.chain.chain });
  registry = new CivilRegistry(dir + 'civil', keys, party);
  srv = serveParticipant({ keys, handlers: registry.handlers(), port: 0, hostname: '127.0.0.1' });
  office = { did: keys.did, url: `http://127.0.0.1:${srv.port}` };
}, 90_000);
afterAll(() => { srv?.stop(true); party?.close(); w?.stop(); });

describe('a will', () => {
  test('the person confirms it on their page; the registry learns whose it is, the heirs learn nothing', async () => {
    const reg = { name: 'Civil registry', ...office }, keepers = [who(friend)];
    await expect(run(ann.gw, 'accord_will_make', { heirs: [{ ...who(son), percent: 60 }], registry: reg, keepers })).rejects.toThrow(/100/);
    const q = await run(ann.gw, 'accord_will_make', { heirs: [{ ...who(son), percent: 66.67 }, { ...who(friend), percent: 33.33 }], registry: reg, keepers });
    expect(ann.gw.agent.party!.myWill()).toBeNull();                          // the AI alone makes nothing
    await ann.gw.decide(q.confirmation, true);
    expect(await run(ann.gw, 'accord_will')).toMatchObject({ state: 'set', will: { filed: true } });
    expect(await run(son.gw, 'accord_will')).toMatchObject({ state: null, will: null });
    // nobody files another's will as their own, to open it by their own record
    const id = ann.gw.agent.party!.myWill()!.id, k = son.gw.agent.keys;
    await expect(request(new HttpChannel(office.url), k, createEnvelope(k, { to: office.did, type: MT_WILL_FILE, body: { will: id, sig: 'AAAA' } }), MT_WILL_FILE)).rejects.toThrow(/not shown/);
  });

  test('a mistaken record: only the person says they are alive, and nothing is opened', async () => {
    const asked = event(ann.gw, 'confirmation.requested', 'recorded your death');
    await registry.died(ann.gw.did);
    const q = await asked;
    expect((await run(ann.gw, 'accord_will')).state).toBe('due');
    // turned away by mistake — asked again
    await ann.gw.decide(q.id, false);
    const again = ann.gw.confirmations().find(c => c.status === 'pending' && c.title.includes('recorded your death'))!;
    await ann.gw.decide(again.id, true);
    expect((await run(ann.gw, 'accord_will')).state).toBe('set');
  });

  test('after the death everything goes to the heirs by shares, with nobody asking for it', async () => {
    const a = ann.gw.agent, wish = a.will.wish()!;
    await a.will.make({ ...wish, wait: 300 });
    await a.party!.wallet.waitBalance(CUR, 90_000);
    const got = event(son.gw, 'will.inherited');
    ann.srv.stop(true);
    await registry.died(a.did);
    await son.gw.agent.party!.wallet.waitBalance(CUR, 60_003);
    await friend.gw.agent.party!.wallet.waitBalance(CUR, 29_997);
    await got;
    expect([has(son), has(friend)]).toEqual([60_003, 29_997]);
  });
});
