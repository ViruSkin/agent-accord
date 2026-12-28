// Your shop: bun examples/start/shop.ts [shop.json]. Goods and prices are in the file; the behaviour is the ready-made shop from accord-node.
import { readFileSync } from 'node:fs';
import type { HashId } from '../../../accord-core/src/index.ts';
import { publishCatalog, type ShopFile } from '../../../accord-node/examples/shop/publish-catalog.ts';
import { shopBehavior } from '../../../accord-node/examples/shop/shop-service.ts';
import { network, organization } from './network.ts';

const net = await network();
const data = JSON.parse(readFileSync(process.argv[2] ?? new URL('./shop.json', import.meta.url).pathname, 'utf8')) as ShopFile;
const { node, serve } = await organization(net, 'shop', 7450, String(data.organization_claims.legal_name));
const shop = shopBehavior(node, { chains: [net.chain.did], arbiters: [], log: console.log });
serve({ behavior: { ...shop, escrow: async e => {
  await shop.escrow?.(e);
  // the buyer's money is locked for us: a real shop packs the order here and hands it to the courier
  if (e.kind === 'line' && e.line?.opening?.recipient.owner === node.payTo().owner && e.line.state === 'locked') {
    const r = await node.fact(e.escrow as HashId, 'handed_over');
    console.log(r.ok ? `paid order ${e.escrow}: handed over to the courier` : `not handed over: ${r.error}`);
  }
  if (e.kind === 'claimed' && e.line?.opening?.recipient.owner === node.payTo().owner) { await node.party!.idle(); console.log(`money received; in the wallet: ${node.party!.wallet.balance(net.currency) / 100} ${net.currency}`); }
} } });

// the catalog goes to the shop's own signed journal; the indexer reads it from there
await node.fetchSchemas(net.indexer.did, net.indexer.url);
await publishCatalog(node, net.indexer.did, 'goods', data);
const receipt = await node.register(net.indexer.did, data.disclose);
for (const x of receipt.rejected) console.log(`the indexer rejected ${x.id}: ${x.errors.join('; ')}`);
console.log(`"${node.config().name}" is open: ${node.config().public_url}  ${node.did}`);
