// The world of purchases between enterprises (ADR 0167): the world of works (registry, network, arbiter) plus a tender board, suppliers and buyers.
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { serveParticipant, type Did, type MessageHandler } from '../../accord-core/src/index.ts';
import { Indexer, startServer as ixServe } from '../../accord-indexer/src/index.ts';
import { Node, startServer as nodeServe } from '../../accord-node/src/index.ts';
import { Holder } from '../../accord-node/examples/parcel/holder-service.ts';
import { nodeSender } from '../../accord-node/examples/parcel/sender.ts';
import { recipientBehavior } from '../../accord-agent/examples/parcel/parcel.ts';
import { Supplier } from '../../accord-node/examples/supply/supplier.ts';
import { Procurement } from '../../accord-agent/examples/supply/buyer.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import type { OwnersBook } from '../../accord-verifier/examples/works-registry/policy.ts';
import { startWorksWorld, CUR, type WorksWorld } from './works-world.ts';

export interface SupplyWorld { w: WorksWorld; board: Did; /** an enterprise with a passport: it buys through its people */ company(name: string): Promise<Node>; supplier(name: string, permits?: string[], joins?: boolean): Promise<Supplier>; /** a delivery service from parcel/v0, as it is */ courier(name: string): Promise<Holder>; buyer(name: string, funds: number, extra?: (a: Agent) => Record<string, MessageHandler>): Promise<{ agent: Agent; p: Procurement; url: string }>; stop(): void }

export async function startSupplyWorld(dir: string, x: { owners?: OwnersBook } = {}): Promise<SupplyWorld> {
  const w = await startWorksWorld({ dir, timing: { day_ms: 8_000, grace_ms: 8_000, accept_ms: 6_000 }, ...x }), stops: (() => void)[] = [];
  const schema = JSON.parse(readFileSync(new URL('../../accord-indexer/examples/supply-indexer/schema.json', import.meta.url), 'utf8'));
  const ix = await Indexer.init(join(dir, 'board'), [schema as never], { accreditors: { [w.accreditor.did]: w.accreditorUrl }, required_claims: [], require_credential: ['organization', 'person'], chains: w.trustedChains });
  const is = await ixServe(ix, 0), iu = `http://127.0.0.1:${is.port}`; stops.push(() => is.stop(true));
  const node = async (name: string, permits: string[]) => {
    const n = await Node.init(join(dir, name));
    await n.applyCredential(w.registry.did, w.registryUrl, { legal_name: name, permits }, 'organization');
    await n.awaitCredential(); await n.fetchSchemas(ix.did, iu);
    return n;
  };
  const online = async (n: Node, s: { port: number | undefined; stop(f?: boolean): void }) => { n.setConfig({ public_url: `http://127.0.0.1:${s.port}`, chain: { url: w.chain.url, chain: w.chain.chain } }); stops.push(() => { n.stopWatching(); s.stop(true); }); };
  return {
    w, board: ix.did,
    async company(name) { const n = await node(name, []); await n.connectChain(w.chain); stops.push(() => n.stopWatching()); return n; },
    async supplier(name, permits = [], joins = false) {
      const n = await node(name, permits);
      await n.connectChain(w.chain);
      const sup = new Supplier(n, { chains: [w.chain.did], ...(joins ? { joins: () => true } : {}), trust: w.feed, parcels: gives => recipientBehavior(nodeSender(n), { chains: [w.chain.did], expects: () => false, gives }), arbiters: w.arbiters.trusted.map(a => a.did), ...(process.env.LOG ? { log: s => console.log(name, s) } : {}) });
      await online(n, nodeServe(n, 0, '127.0.0.1', { behavior: sup.behavior(), extra: sup.handlers() })); stops.push(() => sup.stop());
      await sup.publish(ix.did, { name, categories: ['packaging'] });
      await n.register(ix.did, ['organization', 'legal_name']);
      await w.mint(n.payTo(), 3_000_000); await n.party!.wallet.waitBalance(CUR, 3_000_000);
      return sup;
    },
    async courier(name) {
      const n = await Node.init(join(dir, name)); await n.connectChain(w.chain);
      const h = new Holder(n, { chains: [w.chain.did], arbiters: w.arbiters.trusted.map(a => a.did), value_max: 500_000, ...(process.env.LOG ? { log: (s: string) => console.log(name, s) } : {}), storage_ms: 12_000, claim_ms: 4_000, inspect: () => [], routes: [{ from: 'factory', to: 'gate', per_kg: 1_000, currency: CUR, hold_ms: 60_000 }] });
      await online(n, nodeServe(n, 0, '127.0.0.1', { behavior: h.behavior(), extra: h.handlers() }));
      await w.mint(n.payTo(), 1_000_000); await n.party!.wallet.waitBalance(CUR, 1_000_000);
      return h;
    },
    async buyer(name, funds, extra = () => ({})) {
      const agent = await w.addClient(name, funds);
      await agent.addIndexer(ix.did, iu);
      const o: Procurement['o'] = { chain: w.chain, arbiters: w.arbiters, chains: w.trustedChains, publicUrl: '', ...(process.env.LOG ? { log: (s: string) => console.log(name, s) } : {}) }, p = new Procurement(agent, o);
      const srv = serveParticipant({ keys: agent.keys, handlers: { ...agent.handlers(p.behavior() as never), ...p.handlers(), ...agent.purses.handlers(), ...extra(agent) }, log: agent.log, port: 0, hostname: '127.0.0.1' });
      o.publicUrl = `http://127.0.0.1:${srv.port}`; stops.push(() => { p.stop(); srv.stop(true); });
      return { agent, p, url: o.publicUrl };
    },
    stop() { for (const s of stops.reverse()) s(); w.stop(); },
  };
}
