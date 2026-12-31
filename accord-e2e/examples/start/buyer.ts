// Your agent buys goods: bun examples/start/buyer.ts <words to search for> [--pickup]
import { shutdownZk, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { HashId } from '../../../accord-core/src/index.ts';
import { buy } from '../../../accord-agent/examples/commerce/buy.ts';
import { network, person } from './network.ts';

const pickup = process.argv.includes('--pickup'), words = process.argv.slice(2).filter(x => x !== '--pickup').join(' ') || 'mug';
const net = await network(), agent = await person(net, 'buyer', 'First Buyer');
await agent.addIndexer(net.indexer.did, net.indexer.url);
const handed = new Set<string>(); let wake = () => {};
agent.deals.watch((e: DealEvent) => { if (e.kind === 'fact' && (e.change.fact as { event?: string }).event === (pickup ? 'ready' : 'handed_over')) { handed.add(e.escrow); wake(); } });

const r = await buy(agent, { query: { schema: 'goods', type: 'commerce.listing', text: words }, quantity: 1, ...(pickup ? { fulfillment: 'pickup' as const } : {}),
  zone: { lat_e6: 55_760_000, lon_e6: 37_640_000 }, address: { street: 'Test street', house: '5', recipient: 'First Buyer', phone: '+0 000 000-00-02' }, chain: net.chain, arbiters: { trusted: [] }, log: console.log });
if (!r.ok) throw new Error(`refused: ${r.refusals?.map(x => x.reason).join('; ')}`);
console.log(`agreement ${r.agreementId}: the payment is locked in the network, waiting for the shop`);
if (!handed.has(r.agreementId!)) await new Promise<void>(ok => { wake = () => { if (handed.has(r.agreementId!)) ok(); }; });
if (pickup) console.log('the order is ready, we have come for it');
// the goods are here: the buyer's word releases the money to the shop and the courier
const f = await agent.deals.fact(r.agreementId as HashId, 'received');
console.log(f.ok ? `received: the shop ${pickup ? 'is' : 'and the courier are'} paid` : `refused: ${f.error}`);
agent.close(); await shutdownZk();
