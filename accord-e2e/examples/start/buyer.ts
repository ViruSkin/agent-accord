// Your agent buys goods: bun examples/start/buyer.ts <words to search for>
import { shutdownZk, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { HashId } from '../../../accord-core/src/index.ts';
import { buy } from '../../../accord-agent/examples/commerce/buy.ts';
import { network, person } from './network.ts';

const net = await network(), agent = await person(net, 'buyer', 'First Buyer');
await agent.addIndexer(net.indexer.did, net.indexer.url);
const handed = new Set<string>(); let wake = () => {};
agent.deals.watch((e: DealEvent) => { if (e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'handed_over') { handed.add(e.escrow); wake(); } });

const r = await buy(agent, { query: { schema: 'goods', type: 'commerce.listing', text: process.argv.slice(2).join(' ') || 'mug' }, quantity: 1,
  zone: { lat_e6: 55_760_000, lon_e6: 37_640_000 }, address: { street: 'Test street', house: '5', recipient: 'First Buyer', phone: '+0 000 000-00-02' }, chain: net.chain, arbiters: { trusted: [] }, log: console.log });
if (!r.ok) throw new Error(`refused: ${r.refusals?.map(x => x.reason).join('; ')}`);
console.log(`agreement ${r.agreementId}: the payment is locked in the network, waiting for the shop`);
if (!handed.has(r.agreementId!)) await new Promise<void>(ok => { wake = () => { if (handed.has(r.agreementId!)) ok(); }; });
// the parcel is here: the buyer's word releases the money to the shop and the courier
const f = await agent.deals.fact(r.agreementId as HashId, 'received');
console.log(f.ok ? 'received: the shop and the courier are paid' : `refused: ${f.error}`);
agent.close(); await shutdownZk();
