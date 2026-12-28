// Pharmacy command line: orders, "ready for pickup". Handing out at the counter is a meeting over the near channel from the terminal
// (handOut in shop-service.ts, ADR 0026): the prescription use is recorded in the network before handing out.
//   bun examples/pharmacy/pharmacy-cli.ts orders   --data <folder>
//   bun examples/pharmacy/pharmacy-cli.ts ready <id> --data <folder>
import { parseArgs } from 'node:util';
import type { HashId } from 'accord-core';
import { Node } from '../../src/index.ts';
import { dealDocuments } from '../shop/shop-service.ts';

const { values: o, positionals: [cmd, id] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' } } });
const node = await Node.open(o.data ?? 'data/pharmacy');
const chain = async () => { const c = node.config().chain; if (!c) throw new Error('the node is not connected to the network'); await node.connectChain(c); };
try {
  switch (cmd) {
    case 'orders': for (const d of node.deals().deals()) console.log(`${d.id}  ${d.status}  ${dealDocuments(node, d.id as HashId).length ? 'by prescription' : ''}  ${d.updated_at}`); break;
    case 'ready': { await chain(); const r = await node.fact(id as HashId, 'ready'); console.log(r.ok ? 'ready for pickup' : `refused: ${r.error}`); process.exit(r.ok ? 0 : 1); }
    case 'hand-out': console.error('the meeting is confirmed over the near channel (Bluetooth LE, NFC) from the pharmacy\'s device at the counter, not from the command line (ADR 0026)'); process.exit(2);
    default: console.log('commands: orders | ready'); if (cmd) process.exit(2);
  }
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
process.exit(0);
