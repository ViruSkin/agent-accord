// The world of the "telecom" sphere (ADR 0075): an accreditor, a registry of subscribers and operators, an Accord network, an arbiter, a plan indexer,
// operators (with and without a telecom license), subscribers.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, selectDisclosures, type Did, type Json } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { telecomRegistryPolicy } from '../../accord-verifier/examples/telecom-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Operator, publishPlans } from '../../accord-node/examples/telecom/operator-service.ts';
import { EmergencyDesk } from '../../accord-node/examples/telecom/emergency.ts';
import { type TelecomPlan, type TelecomTiming } from '../../accord-node/examples/telecom/profile.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/telecom/telecom.ts';

export const CUR = 'THB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface TelecomWorld {
  dir: string; chain: { did: Did; url: string; chain: string };
  registry: Verifier; accreditor: Accreditor; indexer: { ix: Indexer; url: string };
  arbiter: { a: Arbiter; url: string }; arbiters: ArbiterChoice;
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** An operator with plans; licensed: false — no telecom license in the passport. */
  addOperator(name: string, o: { country: string; plans: TelecomPlan[]; licensed?: boolean; kind?: 'mobile' | 'home' }): Promise<Operator>;
  addSubscriber(name: string, funds: number): Promise<Agent>;
  /** The emergency service for areas (agency: emergency); fake — an organization without this claim. Connects to all operators. */
  addEmergency(name: string, areas: string[], fake?: boolean): Promise<EmergencyDesk>;
  stop(): void;
}

export async function startTelecomWorld(o: { dir: string; timing: Omit<TelecomTiming, 'period_ms'> }): Promise<TelecomWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [], operators: Operator[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), telecomRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Registry of telecom subscribers and operators', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-telecom', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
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

  accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
  const arbiter = await Arbiter.init(d('arbiter'), { dispute_answer_ms: 0, name: 'Telecom Arbitration Court', tariff: { currency: CUR, brackets: [{ upto: 100_000, fee: 2_000 }, { upto: 10_000_000, fee: 20_000 }, { upto: null, fee: 50_000 }] } });
  const ars = arbiterServe(arbiter, 0); stops.push(ars);
  arbiter.node.setConfig({ public_url: url(ars) });
  parties.push(await arbiter.node.connectChain(chain));
  await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
  await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Telecom Arbitration Court' });
  const ad = arbiter.awaitAccreditation();
  await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter.did)!.id);
  await ad;
  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/telecom-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);

  return {
    dir: o.dir, chain, registry, accreditor, indexer: { ix, url: url(is) },
    arbiter: { a: arbiter, url: url(ars) }, arbiters: { get trusted() { return feed.arbiters(); } }, mint,
    async addOperator(name, c) {
      const node = await Node.init(d(name));
      const arbiters: Did[] = [];
      const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
      sync(); feed.onChange(sync);
      await node.applyCredential(registry.did, url(rs), { legal_name: name, ...(c.licensed === false ? {} : { telecom_license: true }) }, 'organization');
      await node.awaitCredential();
      const op = new Operator(node, { chains: [chain.did], trust: feed, arbiters, timing: o.timing, plans: c.plans });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: op.behavior(), extra: op.handlers(), streams: op.streams() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.fetchSchemas(ix.did, url(is));
      await publishPlans(op, ix.did, { name, country: c.country, kind: c.kind ?? 'mobile' });
      await node.register(ix.did, ['organization', 'legal_name']);
      await mint(node.payTo(), 2_000_000);
      await node.party!.wallet.waitBalance(CUR, 2_000_000);
      operators.push(op);
      return op;
    },
    async addEmergency(name, areas, fake = false) {
      const node = await Node.init(d(name));
      await node.applyCredential(registry.did, url(rs), { legal_name: name, ...(fake ? {} : { agency: 'emergency' }) }, 'organization');
      await node.awaitCredential();
      const desk = new EmergencyDesk(node);
      const s = nodeServe(node, 0, '127.0.0.1', { extra: desk.handlers() }); stops.push(s);
      const c = node.credentialState()!;
      const credential = { credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name', 'organization', ...(fake ? [] : ['agency'])]) };
      for (const op of operators) op.addEmergency({ did: node.did, url: url(s), credential, areas });
      return desk;
    },
    async addSubscriber(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'RU', number: `sub-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      await mint(a.payTo(), funds);
      await a.party!.wallet.waitBalance(CUR, funds);
      agents.push(a);
      return a;
    },
    stop() { for (const op of operators) op.stop(); for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
