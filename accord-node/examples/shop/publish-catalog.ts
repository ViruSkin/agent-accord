// Example: the shop publishes its profile, locations and catalog by the indexer's schema.
// bun examples/shop/publish-catalog.ts --data <node folder> --indexer <did> [--schema goods] [--catalog examples/shop/shop.json]
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Node } from '../../src/index.ts';
import type { Did, Json } from 'accord-core';

export interface ShopFile {
  organization_claims: Record<string, Json>;
  disclose: string[];
  shop: Json;
  locations: Json[];
  listings: Json[];
}

/** Publishes only what changed compared to what is already published under this schema (by object key). */
export async function publishCatalog(node: Node, indexer: Did, schema: string, data: ShopFile): Promise<number> {
  const sid = node.schema(indexer, schema).id;
  const published = new Map<string, string>();
  for (const r of await node.log.list()) {
    if (r.schema !== sid) continue;
    const b = r.body as Record<string, Json>;
    const key = r.type === 'commerce.shop' ? 'shop' : String(b?.code ?? b?.product_code ?? '');
    published.set(`${r.type} ${key}`, JSON.stringify(r.body));
  }
  let n = 0;
  const put = async (type: string, key: string, body: Json) => {
    if (published.get(`${type} ${key}`) === JSON.stringify(body)) return;
    await node.publish(indexer, schema, type, body);
    n++;
  };
  await put('commerce.shop', 'shop', data.shop);
  for (const l of data.locations) await put('commerce.location', String((l as { code: string }).code), l);
  for (const l of data.listings) await put('commerce.listing', String((l as { product_code: string }).product_code), l);
  return n;
}

if (import.meta.main) {
  const { values: o } = parseArgs({ options: { data: { type: 'string' }, indexer: { type: 'string' }, schema: { type: 'string' }, catalog: { type: 'string' } } });
  if (!o.indexer) { console.error('--indexer <did> is required'); process.exit(2); }
  const node = await Node.open(o.data ?? 'data');
  const data = JSON.parse(readFileSync(o.catalog ?? new URL('./shop.json', import.meta.url).pathname, 'utf8')) as ShopFile;
  console.log(`records published: ${await publishCatalog(node, o.indexer as Did, o.schema ?? 'goods', data)}`);
}
