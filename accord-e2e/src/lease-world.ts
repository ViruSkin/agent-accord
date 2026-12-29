// The world of the "home lease" sphere (ADR 0037): an accreditor, a registry of tenants and landlords, a real estate registry (issues ownership
// documents), an Accord network, an arbiter, a housing indexer, landlords with homes, tenants.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, TrustFeed, draftDocument, signDocument, selectDisclosures, type Did, type Json, type HeldDocument } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { leaseRegistryPolicy } from '../../accord-verifier/examples/lease-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Landlord, publishUnits, type Unit } from '../../accord-node/examples/lease/landlord-service.ts';
import { TITLE_TYPE, type LeaseTiming } from '../../accord-node/examples/lease/profile.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/lease/lease.ts';

export const CUR = 'RUB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export type UnitSpec = Omit<Unit, 'title'>;
export interface LeaseWorld {
  dir: string; chain: { did: Did; url: string; chain: string }; trustedChains: { chain: Did; validators: Did[] }[];
  registry: Verifier; registryUrl: string; accreditor: Accreditor; accreditorUrl: string;
  indexer: { ix: Indexer; url: string };
  arbiter: { a: Arbiter; url: string }; arbiters: ArbiterChoice;
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  /** The real estate registry: issue an ownership document for a home (the owner is holder). */
  issueTitle(holder: Did, unit: string, address: string): HeldDocument;
  /** A landlord with a home; titleFrom — a home whose document belongs to another landlord (a fraudster renting out someone else's home). */
  addLandlord(name: string, o: { kind: 'company' | 'private'; units: UnitSpec[]; titleFrom?: Landlord; early_exit?: { notice_ms: number; penalty_months: number } }): Promise<Landlord>;
  addTenant(name: string, funds: number): Promise<Agent>;
  stop(): void;
}

export async function startLeaseWorld(o: { dir: string; timing: LeaseTiming }): Promise<LeaseWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [], landlords: Landlord[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), leaseRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Registry of tenants and landlords', kinds: ['person', 'organization'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-lease', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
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

  // an arbiter is required in a home lease: a stake in the network, accreditation
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
  const arbiter = await Arbiter.init(d('arbiter'), { dispute_answer_ms: 0, name: 'Housing Arbitration Court', tariff: { currency: CUR, brackets: [{ upto: 100_000, fee: 2_000 }, { upto: 1_000_000, fee: 20_000 }, { upto: null, fee: 50_000 }] } });
  const ars = arbiterServe(arbiter, 0); stops.push(ars);
  arbiter.node.setConfig({ public_url: url(ars) });
  parties.push(await arbiter.node.connectChain(chain));
  await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
  await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Housing Arbitration Court' });
  const ad = arbiter.awaitAccreditation();
  await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter.did)!.id);
  await ad;
  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/lease-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);

  // the real estate registry is an organization with a title_registry passport: it signs ownership documents
  const land = await Node.init(d('land-registry'));
  await land.applyCredential(registry.did, url(rs), { legal_name: 'Phuket Land Department', title_registry: true }, 'organization');
  await land.awaitCredential();
  const landPassport = () => { const c = land.credentialState()!; return { credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name', 'title_registry', 'organization']) }; };
  const issueTitle = (holder: Did, unit: string, address: string): HeldDocument => {
    const { document, disclosures } = draftDocument({ type: TITLE_TYPE, holder, fields: { property: unit, kind: 'realty', description: address }, ttlMs: YEAR, decoys: 2 });
    return { document: signDocument(land.keys, document), disclosures, signers: [landPassport()] };
  };

  return {
    dir: o.dir, chain, trustedChains, registry, registryUrl: url(rs), accreditor, accreditorUrl: url(as), indexer: { ix, url: url(is) },
    arbiter: { a: arbiter, url: url(ars) }, arbiters: { get trusted() { return feed.arbiters(); } }, mint, issueTitle,
    async addLandlord(name, c) {
      const node = await Node.init(d(name));
      const arbiters: Did[] = [];
      const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
      sync(); feed.onChange(sync);
      await node.applyCredential(registry.did, url(rs), c.kind === 'company' ? { legal_name: name } : { name, document: { country: 'TH', number: `landlord-${name}` } }, c.kind === 'company' ? 'organization' : 'person');
      await node.awaitCredential();
      const l = new Landlord(node, { chains: [chain.did], trust: feed, arbiters, timing: o.timing, ...(c.early_exit ? { early_exit: c.early_exit } : {}) });
      for (const u of c.units) l.addUnit({ ...u, title: c.titleFrom ? c.titleFrom.units.values().next().value!.title : issueTitle(node.did, u.id, `Phuket, ${u.id}`) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: l.behavior(), extra: l.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.fetchSchemas(ix.did, url(is));
      await publishUnits(l, ix.did, { name, kind: c.kind });
      await node.register(ix.did, c.kind === 'company' ? ['organization', 'legal_name'] : ['human']);
      await mint(node.payTo(), 200_000);
      await node.party!.wallet.waitBalance(CUR, 200_000);
      landlords.push(l);
      return l;
    },
    async addTenant(name, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'RU', number: `tenant-${name}` } });
      await a.awaitCredential();
      a.addAccreditor(accreditor.did, url(as));
      await a.addIndexer(ix.did, url(is));
      await a.connectChain(chain);
      await mint(a.payTo(), funds);
      await a.party!.wallet.waitBalance(CUR, funds);
      agents.push(a);
      return a;
    },
    stop() { for (const l of landlords) l.stop(); for (const f of feeds) f.stop(); for (const a of agents) a.close(); for (const s of stops) s.stop(true); for (const p of parties) p.close(); accreditor.disconnectChain(); chainNode.stop(); },
  };
}
