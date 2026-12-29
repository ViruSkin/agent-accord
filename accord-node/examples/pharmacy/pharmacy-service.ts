// Example: a pharmacy — a commerce shop (commerce/v1) that sells some of its items only by prescription.
// A prescription is the patient's document (ADR 0014): the pharmacy sees the prescribed medicine and quantity but not the diagnosis;
// before handing out it records the prescription use in the network — no pharmacy will accept it a second time.
import { TrustFeed, type Did } from 'accord-core';
import { Node, startServer } from '../../src/index.ts';
import { shopBehavior, type ShopOptions } from '../shop/shop-service.ts';
import { rxAccept } from './policy.ts';

/** Pharmacy behavior: a shop with pickup and a prescription check. */
export function pharmacyBehavior(node: Node, o: Omit<ShopOptions, 'documents'> & { feed: TrustFeed; healthRegistries: Did[] }) {
  const { feed, healthRegistries, ...shop } = o;
  return shopBehavior(node, { fulfillment: ['delivery', 'pickup'], ...shop, documents: { view: feed.view, accept: rxAccept(healthRegistries) } });
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util');
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, registry: { type: 'string', multiple: true } } });
  if (!o.chain?.includes('=') || !o['chain-id'] || !o.accreditor?.length || !o.registry?.length) { console.error('required: --chain <network did>=<node url> --chain-id <name> --accreditor <did>=<url> and --registry <license registry did>'); process.exit(2); }
  const { followAccreditedArbiters } = await import('../commerce.ts');
  const node = await Node.open(o.data ?? 'data/pharmacy');
  const chainDid = o.chain.slice(0, o.chain.indexOf('=')) as Did;
  await node.connectChain({ url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] });
  const accreditors = Object.fromEntries(o.accreditor.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>;
  // also subscribe to verifiers' journals: a revoked doctor's license is visible at the moment of revocation
  const feed = new TrustFeed(node.keys, accreditors, { verifiers: true });
  await feed.start();
  node.arbiterUrl = d => feed.view.arbiterUrl(d);
  const arbiters: Did[] = [];
  followAccreditedArbiters(feed, arbiters);
  const s = startServer(node, Number(o.port ?? 7450), o.host ?? '127.0.0.1', { behavior: pharmacyBehavior(node, { chains: [chainDid], arbiters, feed, healthRegistries: o.registry as Did[], log: console.log }) });
  console.log(`pharmacy ${node.did} at http://${s.hostname}:${s.port}`);
}
