// Agents with light wallets (spec 12 §Light wallet, ADR 0180): the bank and the payer say where the note is, also to one who was away;
// a joint purse; the device is lost — the wallet comes back from the copy in a storage.
import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair, serveParticipant, type PurseCharter } from '../../accord-core/src/index.ts';
import { ChainNode, Party, shutdownZk } from '../../accord-chain/src/index.ts';
import { passport, personAnchor, world } from '../../accord-chain/test/helpers.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Issuer, MemoryAccounts, issuerServe } from '../../accord-issuer/src/index.ts';
import { Storage } from '../../accord-storage/src/index.ts';
setDefaultTimeout(240_000);

const dir = new URL('../.test-data/light/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const W = world(1), node = new ChainNode({ dir: dir + 'node', genesis: W.g, keys: W.nodes[0]!, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
const agents: Agent[] = [], parties: Party[] = [], servers = new Map<string, ReturnType<typeof serveParticipant>>();
const party = async (keys: typeof W.verifier, name: string) => { const p = await Party.open({ dir: dir + name, keys, url: node.url, chain: W.g.chain }); parties.push(p); return p; };
mkdirSync(dir, { recursive: true });
const [ann, bob, carl] = await Promise.all(['ann', 'bob', 'carl'].map(n => Agent.init(dir + n))) as [Agent, Agent, Agent];
const st = Storage.init(dir + 'storage', { owners: [ann.did, bob.did, carl.did] }), ss = st.serve({ port: 0 }), copy = { did: st.did, url: `http://127.0.0.1:${ss.port}` };
const serve = (a: Agent, port = 0) => { const s = serveParticipant({ keys: a.keys, handlers: { ...a.purses.handlers(), ...a.will.handlers(), ...a.paid.handlers() }, log: a.log, port, hostname: '127.0.0.1' }); servers.set(a.did, s); a.purses.online(`http://127.0.0.1:${s.port}`); return s; };
const at = (a: Agent) => ({ did: a.did, url: `http://127.0.0.1:${servers.get(a.did)!.port}` });
const join_ = async (a: Agent) => { await a.connectChain({ url: node.url, chain: W.g.chain, light: { bits: 8 }, copy }); agents.push(a); };
afterAll(async () => { for (const s of servers.values()) s.stop(true); for (const a of agents) a.close(); parties.forEach(p => p.close()); ss.stop(true); node.stop(); await shutdownZk(); rmSync(dir, { recursive: true, force: true }); });

test('the bank, a person who was away, a joint purse, a lost device', async () => {
  const verifier = await party(W.verifier, 'verifier');
  await verifier.client.must('reserve.attest', { issuer: W.issuerA.did, currency: 'THB', amount: 1_000_000_00, until: Date.now() + 3600_000 });
  const accounts = new MemoryAccounts(), bank = new Issuer(await party(W.issuerA, 'bank'), accounts, { currencies: ['THB'] }), bs = issuerServe(bank, 0);
  for (const [a, n] of [[ann, 'ann'], [bob, 'bob']] as const) { await join_(a); serve(a); expect((await a.party!.wallet.enroll(passport(W.verifier, a.did, 'person', { anchor_network: personAnchor(n) }))).error ?? null).toBe(null); }

  accounts.open(ann.did, 'THB', 1_000_00);
  ann.setBankAccount({ did: bank.did, url: `http://127.0.0.1:${bs.port}` });
  await ann.fundFromBank(600_00, 'THB');
  expect(ann.party!.wallet.balance('THB')).toBe(600_00);

  await ann.paid.pay(at(bob), 100_00, 'THB');
  expect(bob.party!.wallet.balance('THB')).toBe(100_00);
  expect(ann.paid.untold()).toEqual([]);

  // Bob's agent answers where to pay, but is not connected: the message waits, and survives Ann's restart
  const live = bob.party!; bob.party = null;
  const addr = live.address, payTo = bob.payTo; bob.payTo = () => addr;
  await ann.paid.pay(at(bob), 50_00, 'THB');
  expect(ann.paid.untold().length).toBe(1);
  bob.party = live; bob.payTo = payTo;
  ann.paid.stop(); ann.paid.resume();
  await live.wallet.waitBalance('THB', 150_00);

  // a joint purse: both see what each has put in
  const member = (a: Agent, name: string) => ({ did: a.did, name, url: at(a).url });
  ann.purses.propose({ name: 'flat', share: 'contributed', members: [member(ann, 'Ann'), member(bob, 'Bob')], rules: [{ name: 'small', of: [ann.did, bob.did], votes: 1, max: { amount: 50_00, currency: 'THB' }, per: { count: 5, ms: 86_400_000 } }], change: { of: [ann.did, bob.did], votes: 2 } } as unknown as PurseCharter);
  const q = await bob.purses.until(() => bob.purses.questions()[0]) as { id: string };
  await bob.purses.answer(q.id, true);
  const [id] = await Promise.all([ann, bob].map(a => a.purses.until(() => a.purses.ids()[0]))) as [string];
  expect((await ann.purses.put(id, { amount: 200_00, currency: 'THB' })).error ?? '').toBe('');
  await bob.party!.purseWallet(id).waitUntil(() => bob.purses.balance(id, 'THB') === 200_00);

  // the device is lost, the keys are kept elsewhere
  await ann.walletCopy!.saved();
  const left = ann.party!.wallet.balance('THB');
  expect(left).toBe(250_00);
  servers.get(ann.did)!.stop(true); ann.close();
  const stored = readdirSync(dir + 'storage', { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => readFileSync(join(f.parentPath, f.name), 'latin1')).join('');
  for (const secret of ['"rho"', 'flat', ann.party?.address.owner ?? 'openings']) expect(stored.includes(secret)).toBe(false);
  mkdirSync(dir + 'ann2'); copyFileSync(Agent.paths(dir + 'ann').keys, Agent.paths(dir + 'ann2').keys);
  expect(await Agent.restore(dir + 'ann2', copy)).toBe(true);
  await expect(Agent.restore(dir + 'ann2', copy)).rejects.toThrow('already');
  const again = await Agent.open(dir + 'ann2');
  await join_(again); serve(again);
  expect(again.party!.wallet.balance('THB')).toBe(left);
  expect(again.purses.balance(id, 'THB')).toBe(200_00);
  await again.paid.pay(at(bob), 250_00, 'THB');
  await bob.party!.wallet.waitBalance('THB', 400_00);
  // nobody else's copy is given out as ours
  expect(await Agent.restore(dir + 'carl', copy)).toBe(false);
  await again.walletCopy!.saved();
  bs.stop(true);
});
