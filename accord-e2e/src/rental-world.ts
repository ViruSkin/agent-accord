// The world of the "rental" sphere (ADR 0013): an accreditor, a registry of vehicles and drivers, an Accord network, an arbiter, a rental indexer,
// owners (a rental company and a private person) with a fleet, renters.
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, generateKeyPair, applyForCredential, awaitCredential, selectDisclosures, TrustFeed, draftDocument, signDocument, type Did, type Json, type KeyPair, type HeldDocument } from '../../accord-core/src/index.ts';
import { ChainNode, ChainClient, Party, bindGenesis, DEFAULT_PARAMS, type Genesis, type ShieldedAddress } from '../../accord-chain/src/index.ts';
import { Accreditor } from '../../accord-accreditor/src/accreditor.ts';
import { startServer as accServe } from '../../accord-accreditor/src/server.ts';
import { statePolicy } from '../../accord-accreditor/examples/state/policy.ts';
import { Verifier } from '../../accord-verifier/src/verifier.ts';
import { startServer as verServe } from '../../accord-verifier/src/server.ts';
import { rentalRegistryPolicy } from '../../accord-verifier/examples/rental-registry/policy.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { RentalOwner, publishFleet, type Unit } from '../../accord-node/examples/rental/owner-service.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { Arbiter, startServer as arbiterServe } from '../../accord-arbiter/src/index.ts';
import type { ArbiterChoice } from '../../accord-agent/examples/rental/rent.ts';

export const CUR = 'RUB';
type Stoppable = { stop(force?: boolean): void; port: number | undefined };
const url = (s: Stoppable) => `http://127.0.0.1:${s.port}`;
const REPO = (n: string) => new URL(`../../${n}/`, import.meta.url).pathname;

export interface RentalTiming { day_ms: number; handover_grace_ms: number; return_grace_ms: number; claim_ms: number }
export interface RentalWorld {
  dir: string; chain: { did: Did; url: string; chain: string }; trustedChains: { chain: Did; validators: Did[] }[];
  registry: Verifier; registryUrl: string; accreditor: Accreditor; accreditorUrl: string;
  indexer: { ix: Indexer; url: string };
  arbiter: { a: Arbiter; url: string }; arbiters: ArbiterChoice;
  mint(to: ShieldedAddress, amount: number): Promise<void>;
  addOwner(name: string, o: { kind: 'company' | 'private'; units: Omit<Unit, 'keys' | 'bundle'>[]; extend_max_days?: number }): Promise<RentalOwner>;
  /** An authority that issues fines (authority: a right from the registry), or an impostor without the right. Issues a fine document to the vehicle's owner. */
  addPolice(name: string, authority: boolean): Promise<{ did: Did; fine(holder: Did, f: { plate: string; at: string; amount: { amount: number; currency: string }; offense: string }): HeldDocument }>;
  addRenter(name: string, licenses: ('A' | 'B')[], funds: number): Promise<Agent>;
  stop(): void;
}

export async function startRentalWorld(o: { dir: string; timing: RentalTiming }): Promise<RentalWorld> {
  rmSync(o.dir, { recursive: true, force: true });
  mkdirSync(o.dir, { recursive: true });
  const stops: Stoppable[] = [], parties: Party[] = [], agents: Agent[] = [], feeds: TrustFeed[] = [];
  const d = (n: string) => join(o.dir, n);

  const accreditor = await Accreditor.init(d('accreditor'), statePolicy);
  const as = accServe(accreditor, 0); stops.push(as);
  const registry = await Verifier.init(d('registry'), rentalRegistryPolicy());
  const rs = verServe(registry, 0); stops.push(rs);
  await registry.applyForAccreditation(new HttpChannel(url(as)), accreditor.did, url(as), { name: 'Vehicle registry', kinds: ['person', 'organization', 'vehicle'], url: url(rs), contact: 'claims@registry.example' });
  const accd = registry.awaitAccreditation();
  await accreditor.approve(accreditor.applications()[0]!.id);
  await accd;

  const [validator, chainAccreditor, chainId, issuerKeys, reserveVerifier] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const YEAR = 365 * 86_400_000, t0 = Date.now();
  const genesis = bindGenesis({ v: 0, chain: 'accord-rental', ledger: chainId.did, time: t0, accreditors: [chainAccreditor.did],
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

  // an arbiter is required in rentals: a stake in the network, accreditation
  accreditor.setConfig({ chain, arbiter_min_stake: { amount: 100_000, currency: CUR } });
  const arbiter = await Arbiter.init(d('arbiter'), { dispute_answer_ms: 0, name: 'Rental Arbitration Court', tariff: { currency: CUR, brackets: [{ upto: 100_000, fee: 2_000 }, { upto: 1_000_000, fee: 20_000 }, { upto: null, fee: 50_000 }] } });
  const ars = arbiterServe(arbiter, 0); stops.push(ars);
  arbiter.node.setConfig({ public_url: url(ars) });
  parties.push(await arbiter.node.connectChain(chain));
  await issuer.client.must('issue', { to: arbiter.did, currency: CUR, amount: 100_000 });
  await arbiter.applyForAccreditation({ accreditor: accreditor.did, url: url(as), stake: 100_000, currency: CUR, name: 'Rental Arbitration Court' });
  const ad = arbiter.awaitAccreditation();
  await accreditor.approve(accreditor.applications().find(p => p.verifier === arbiter.did)!.id);
  await ad;
  const feed = new TrustFeed(generateKeyPair(), { [accreditor.did]: url(as) }, { verifiers: true });
  await feed.start(); feeds.push(feed);

  const schema = JSON.parse(readFileSync(join(REPO('accord-indexer'), 'examples/rental-indexer/schema.json'), 'utf8')) as Json;
  const ix = await Indexer.init(d('indexer'), [schema as never], { accreditors: { [accreditor.did]: url(as) }, required_claims: [], require_credential: ['organization', 'person'], chains: trustedChains });
  const is = await ixServe(ix, 0); stops.push(is);

  const passport = async (keys: KeyPair, kind: 'person' | 'organization' | 'vehicle', claims: Record<string, Json>) => {
    const a = await applyForCredential(new HttpChannel(url(rs)), keys, registry.did, { kind, claims });
    const r = a.credential ? a : await awaitCredential(url(rs), keys, registry.did, a.id);
    if (!r.credential || !r.disclosures) throw new Error(`passport not issued: ${r.reason ?? r.status}`);
    return r;
  };

  return {
    dir: o.dir, chain, trustedChains, registry, registryUrl: url(rs), accreditor, accreditorUrl: url(as), indexer: { ix, url: url(is) },
    arbiter: { a: arbiter, url: url(ars) }, arbiters: { get trusted() { return feed.arbiters(); } }, mint,
    async addOwner(name, c) {
      const node = await Node.init(d(name));
      const arbiters: Did[] = [];
      const sync = () => arbiters.splice(0, arbiters.length, ...feed.arbiters().map(a => a.did));
      sync(); feed.onChange(sync);
      const owner = new RentalOwner(node, { chains: [chain.did], trust: feed, arbiters, ...o.timing, ...(c.extend_max_days ? { extend_max_days: c.extend_max_days } : {}) });
      const s = nodeServe(node, 0, '127.0.0.1', { behavior: owner.behavior(), extra: owner.handlers() }); stops.push(s);
      node.setConfig({ public_url: url(s), chain: { url: chain.url, chain: chain.chain } });
      parties.push(await node.connectChain(chain));
      await node.applyCredential(registry.did, url(rs), c.kind === 'company' ? { legal_name: name } : { name, document: { country: 'TH', number: `owner-${name}` } }, c.kind === 'company' ? 'organization' : 'person');
      await node.awaitCredential();
      for (const u of c.units) {
        const keys = generateKeyPair();
        const r = await passport(keys, 'vehicle', { vin: `VIN-${u.plate}`, country: 'TH', plate: u.plate, model: u.model, category: u.category, keeper: node.did,
          inspection_until: new Date(Date.now() + 180 * 86_400_000).toISOString() });
        owner.addUnit({ ...u, keys, bundle: { credential: r.credential!, disclosures: selectDisclosures(r.disclosures!, ['vehicle', 'plate', 'model', 'category', 'inspection_until', 'keeper', 'anchor']) } });
      }
      await node.fetchSchemas(ix.did, url(is));
      await publishFleet(owner, ix.did, { name, kind: c.kind });
      await node.register(ix.did, c.kind === 'company' ? ['organization', 'legal_name'] : ['human']);
      await mint(node.payTo(), 200_000);
      await node.party!.wallet.waitBalance(CUR, 200_000);
      return owner;
    },
    async addPolice(name, authority) {
      const keys = generateKeyPair();
      const r = await passport(keys, 'organization', { legal_name: name, ...(authority ? { traffic_authority: true } : {}) });
      const signer = { credential: r.credential!, disclosures: selectDisclosures(r.disclosures!, ['legal_name', 'organization', 'traffic_authority']) };
      return { did: keys.did, fine: (holder, f) => {
        const c = draftDocument({ type: 'traffic.fine', fields: f as unknown as Record<string, Json>, ttlMs: 365 * 86_400_000, holder });
        return { document: signDocument(keys, c.document), disclosures: c.disclosures, signers: [signer] };
      } };
    },
    async addRenter(name, licenses, funds) {
      const a = await Agent.init(d(name));
      await a.applyCredential(registry.did, url(rs), { name, document: { country: 'RU', number: `renter-${name}` }, licenses });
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
