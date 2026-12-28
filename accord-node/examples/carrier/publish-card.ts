// bun examples/carrier/publish-card.ts --data data/carrier --indexer <did> [--file examples/carrier/carrier.json]
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Node } from '../../src/index.ts';
import { publishCard, type CarrierFile } from './carrier-service.ts';
import type { Did } from 'accord-core';

const { values: o } = parseArgs({ options: { data: { type: 'string' }, indexer: { type: 'string' }, file: { type: 'string' }, schema: { type: 'string' } } });
if (!o.indexer) { console.error('--indexer <did> is required'); process.exit(2); }
const data = JSON.parse(readFileSync(o.file ?? new URL('./carrier.json', import.meta.url).pathname, 'utf8')) as CarrierFile;
console.log(`records published: ${await publishCard(await Node.open(o.data ?? 'data/carrier'), o.indexer as Did, data, o.schema ?? 'goods')}`);
