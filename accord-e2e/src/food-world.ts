// The world of the "food delivery" sphere (ADR 0038): an accreditor, a registry of kitchens and couriers, an Accord network, a food indexer, kitchens with
// menus, couriers, buyers; with arbiter: true — an arbiter everybody trusts (ADR 0158).
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, type Did, type Json } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { foodRegistryPolicy } from '../../accord-verifier/examples/food-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Kitchen, publishMenu, type Dish } from '../../accord-node/examples/food/kitchen-service.ts';
import { Courier, publishCourier } from '../../accord-node/examples/food/courier-service.ts';
import type { Cuisine, Geo, Money } from '../../accord-node/examples/food/profile.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';

export const CUR = 'THB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface FoodWorld {
  arbiter: Arbiter | null; arbiters: { trusted: { did: Did; url: string }[] };
  dir: string; chain: { did: Did; url: string; chain: string }; trustedChains: { chain: Did; validators: Did[] }[];
  registry: Verifier; registryUrl: string; accreditor: Accreditor; accreditorUrl: string;
  indexer: { ix: Indexer; url: string };
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  addKitchen(name: string, o: { cuisine: Cuisine; license: boolean; location: Geo; menu: Dish[]; cook_ms: number }): Promise<Kitchen>;
  addCourier(name: string, o: { location: Geo; base: Money; per_pickup: Money; ride_ms: number; late_fee?: Money }): Promise<Courier>;
  addBuyer(name: string, funds: number): Promise<Agent>;
  stop(): void;
}

export async function startFoodWorld(o: { dir: string; arbiter?: boolean; claim_ms?: number }): Promise<FoodWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), foodRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Registry of kitchens and couriers', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-food', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
    accreditations: [{ subject: validator.did, roles: ['validator'], until: t0 + YEAR }, { subject: issuerKeys.did, roles: ['issuer'], until: t0 + YEAR }, { subject: reserveVerifier.did, roles: ['verifier', 'reserve'], until: t0 + YEAR }],
    params: DEFAULT_PARAMS });
  const chainNode = new ChainNode({ dir: d('chain'), genesis, keys: validator, port: 0, timeouts: { propose: 2000, vote: 800, step: 200 } });
  const chain = { did: chainId.did, url: chainNode.url, chain: genesis.chain };
  const trustedChains = [{ chain: chainId.did, validators: [validator.did] }];
  const rv = await ChainClient.connect(chain.url, reserveVerifier, chain.chain);
  await rv.must('reserve.attest', { issuer: issuerKeys.did, currency: CUR, amount: 1_000_000_000_00, until: t0 + YEAR });
  rv.close();
  const issuer = await Party.open({ dir: d('issuer'), keys: issuerKeys, url: chain.url, chain: chain.chain });
  parties.push(issuer);
  const mint = async (to: ShieldedAddress, amount: number) => { const r = await issuer.wallet.mintTo(to, amount, CUR); if (!r.ok) throw new Error(`mint: ${r.error}`); };

  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  let arbiter: Arbiter | null = null;
  if (o.arbiter) {
    accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
    arbiter = await Arbiter.init(d('arbiter'), { dispute_answer_ms: 0, name: 'Food Disputes', tariff: { currency: CUR, brackets: [{ upto: 1_000_00, fee: 10_00 }, { upto: null, fee: 100_00 }] } });
    const s = arbiterServe(arbiter, 0); stops.push(s);
    arbiter.node.setConfig({ public_url: url(s) });
    parties.push(await arbiter.node.connectChain(chain));
    await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
    await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Food Disputes' });
    const decided = arbiter.awaitAccreditation();
    await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter!.did)!.id);
    await decided;
  }
  const rules = arbiter ? { arbiters: [arbiter.did], ...(o.claim_ms ? { claim_ms: o.claim_ms } : {}) } : {};

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/meals-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);

  return {
    dir: o.dir, chain, trustedChains, registry, registryUrl: url(rs), accreditor, accreditorUrl: url(as), indexer: { ix, url: url(is) },
    mint, arbiter, arbiters: { get trusted() { return feed.arbiters(); } },
    async addKitchen(name, c) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name, food_license: c.license }, 'organization');
      await node.awaitCredential();
      const k = new Kitchen(node, { chains: [chain.did], trust: () => feed.view, ...rules, menu: c.menu, location: c.location, cook_ms: c.cook_ms });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: k.behavior(), extra: k.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.fetchSchemas(ix.did, url(is));
      await publishMenu(k, ix.did, { name, cuisine: c.cuisine });
      if (arbiter) { await mint(node.payTo(), 1_000_00); await node.party!.wallet.waitBalance(CUR, 1_000_00); }   // for the arbiter's fee
      await node.register(ix.did, ['organization', 'legal_name']);
      return k;
    },
    async addCourier(name, c) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { name, document: { country: 'TH', number: `courier-${name}` } }, 'person');
      await node.awaitCredential();
      const cr = new Courier(node, { chains: [chain.did], trust: () => feed.view, ...rules, location: c.location, radius_m: 10_000, base: c.base, per_pickup: c.per_pickup, ride_ms: c.ride_ms, ...(c.late_fee ? { late_fee: c.late_fee } : {}) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: cr.behavior(), extra: cr.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.fetchSchemas(ix.did, url(is));
      await publishCourier(cr, ix.did, name);
      // the deposit for the late delivery discount comes from the courier's own money
      if (c.late_fee || arbiter) { await mint(node.payTo(), 1_000_00); await node.party!.wallet.waitBalance(CUR, 1_000_00); }
      await node.register(ix.did, ['human']);
      return cr;
    },
    async addBuyer(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'RU', number: `buyer-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      await mint(a.payTo(), funds);
      await a.party!.wallet.waitBalance(CUR, funds);
      agents.push(a);
      return a;
    },
    stop() { for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
