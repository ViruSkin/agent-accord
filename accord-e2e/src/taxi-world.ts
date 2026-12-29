// The world of the "taxi" sphere (ADR 0012): an accreditor, a taxi registry (drivers and cars, a reputation anchor), a medical station,
// an Accord network, a taxi indexer with live presence, car nodes with driver changes, passengers.
import { rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, applyForCredential, awaitCredential, selectDisclosures, TrustFeed, type ArbiterTariff, type Did, type Json, type KeyPair } from '../../accord-core/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/taxi/ride.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier, type VerifierPolicy } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { taxiRegistryPolicy, medicalPolicy } from '../../accord-verifier/examples/taxi-registry/policy.ts';
import { TaxiIndexer } from '../../accord-indexer/examples/taxi-indexer/taxi-indexer.ts';
import { serveTaxiIndexer } from '../../accord-indexer/examples/taxi-indexer/service.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Car, type CarOptions } from '../../accord-node/examples/taxi/car-service.ts';
import { signShift, type TaxiPolicy, type Geo, type BundleT } from '../../accord-node/examples/taxi/profile.ts';
import { Agent } from '../../accord-agent/src/index.ts';

export const CUR = 'RUB';
/** The taxi arbiter's tariff — brackets by ride price. */
export const TAXI_ARBITER_TARIFF: ArbiterTariff = { currency: CUR, brackets: [{ upto: 20_000, fee: 1_000 }, { upto: 200_000, fee: 10_000 }, { upto: null, fee: 20_000 }] };
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;

export interface TaxiWorld {
  dir: string;
  accreditor: Accreditor; accreditorUrl: string;
  registry: Verifier; registryUrl: string;
  medical: Verifier; medicalUrl: string;
  chain: { did: Did; url: string; chain: string }; chainNode: ChainNode;
  trustedChains: { chain: Did; validators: Did[] }[];
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  indexer: TaxiIndexer; indexerUrl: string;
  policy: TaxiPolicy;
  /** An arbiter accredited by a stake in the network: the "court" for ride disputes. */
  arbiter: { a: Arbiter; url: string };
  /** The passenger's choice of arbiters: those accredited now (a subscription to the accreditor's journal). */
  arbiters: ArbiterChoice;
  /** A car with a driver on shift (or a driverless one), on the line at the taxi indexer. */
  addCar(name: string, o: { at: Geo; vin: string; plate: string; opts: Omit<CarOptions, 'chains' | 'policy'>; driver?: { document: string; medical?: boolean } | null; autonomous?: boolean; online?: boolean }): Promise<Car>;
  /** A passenger: a person's passport, a trusted accreditor, the taxi indexer, the network, money. */
  addPassenger(name: string, funds: number): Promise<Agent>;
  /** A person's passport with disclosed claims (for a driver change). */
  personBundle(keys: KeyPair, v: 'registry' | 'medical', claims: Record<string, Json>, show: string[]): Promise<BundleT>;
  stop(): void;
}

export async function startTaxiWorld(o: { dir: string; policy: TaxiPolicy }): Promise<TaxiWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [];
  const parties: Party[] = [];
  const agents: Agent[] = [];
  const cars: Car[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const verifier = async (name: string, policy: VerifierPolicy, kinds: ('person' | 'vehicle')[]) => {
    const v = await Verifier.init(d(name), policy);
    const s = verServe(v, 0); stops.push(s);
    await v.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name, kinds, url: url(s), contact: `claims@${name}.example` });
    const decided = v.awaitAccreditation();
    await accreditor.approve(accreditor.applications().find(a => a.verifier === v.did)!.id);
    await decided;
    return { v, url: url(s) };
  };
  const registry = await verifier('registry', taxiRegistryPolicy(), ['person', 'vehicle']);
  const medical = await verifier('medical', medicalPolicy(12), ['person']);

  // the Accord network: one validator, an issuer of ¤RUB
  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-taxi', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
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

  // the arbiter: a stake in the network in favor of the accreditor, accreditation
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
  const arbiter = await Arbiter.init(d('arbiter'), { dispute_answer_ms: 0, name: 'Taxi Arbitration Court', tariff: TAXI_ARBITER_TARIFF });
  const ars = arbiterServe(arbiter, 0); stops.push(ars);
  arbiter.node.setConfig({ public_url: url(ars) });
  parties.push(await arbiter.node.connectChain(chain));
  await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
  await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Taxi Arbitration Court' });
  const arbDecision = arbiter.awaitAccreditation();
  await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter.did)!.id);
  await arbDecision;
  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) });
  await feed.start();
  /** Arbiters for the cars: a live list from the accreditor's journal. */
  const carArbiters: Did[] = [];
  const syncArb = () => carArbiters.splice(0, carArbiters.length, ...feed.arbiters().map(a => a.did));
  syncArb(); feed.onChange(syncArb);

  const indexer = await TaxiIndexer.init(d('taxi-indexer'), { accreditors: { [accreditor.did]: url(as) }, chains: trustedChains });
  const is = serveTaxiIndexer(indexer, 0); stops.push(is);

  const personBundle = async (keys: KeyPair, which: 'registry' | 'medical', claims: Record<string, Json>, show: string[]): Promise<BundleT> => {
    const v = which === 'registry' ? registry : medical;
    const a = await applyForCredential(new HttpChannel(v.url), keys, v.v.did, { kind: 'person', claims });
    const done = a.credential ? a : await awaitCredential(v.url, keys, v.v.did, a.id);
    if (!done.credential || !done.disclosures) throw new Error(`passport not issued: ${done.reason ?? done.status}`);
    return { credential: done.credential, disclosures: selectDisclosures(done.disclosures, show) };
  };

  return {
    dir: o.dir, accreditor, accreditorUrl: url(as), registry: registry.v, registryUrl: registry.url, medical: medical.v, medicalUrl: medical.url,
    chain, chainNode, trustedChains, mint, indexer, indexerUrl: url(is), policy: o.policy, personBundle,
    arbiter: { a: arbiter, url: url(ars) }, arbiters: { get trusted() { return feed.arbiters(); } },
    async addCar(name, c) {
      const node = await Node.init(d(name));
      const car = new Car(node, { ...c.opts, chains: [chain.did], policy: o.policy, arbiters: carArbiters }, c.at);
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: car.behavior(), streams: car.streams() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.applyCredential(registry.v.did, registry.url, { vin: c.vin, country: 'RU', plate: c.plate, model: 'Lada Vesta', color: 'white',
        inspection_until: new Date(Date.now() + 180 * 86_400_000).toISOString(), ...(c.autonomous ? { autonomous: true } : {}) }, 'vehicle');
      await node.awaitCredential();
      await mint(node.payTo(), 200_000);
      await node.party!.wallet.waitBalance(CUR, 200_000);
      if (c.driver) {
        const dk = generateKeyPair();
        const lic = await personBundle(dk, 'registry', { name, document: { country: 'RU', number: c.driver.document }, driver_license: `77 00 ${c.driver.document.slice(-6)}` }, ['taxi_driver', 'anchor', 'human']);
        const creds = [lic];
        if (c.driver.medical !== false) creds.push(await personBundle(dk, 'medical', { medical_ok: true }, ['medical_ok']));
        car.setShift(signShift(dk, { car: node.did, from: new Date(Date.now() - 60_000), until: new Date(Date.now() + 8 * 3600_000), credentials: creds }));
      }
      if (c.online !== false) await car.goOnline({ did: indexer.did, url: url(is) });
      cars.push(car);
      return car;
    },
    async addPassenger(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.v.did, registry.url, { name, document: { country: 'RU', number: `pass-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(indexer.did, url(is));
      await a.connectChain(chain);
      await mint(a.payTo(), funds);
      await a.party!.wallet.waitBalance(CUR, funds);
      agents.push(a);
      return a;
    },
    stop() { feed.stop(); for (const c of cars) c.goOffline(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); indexer.stop(); chainNode.stop(); },
  };
}
