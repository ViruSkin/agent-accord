// The driver marks the progress of a ride from their car (profile taxi/v0):
//   bun examples/taxi/car-cli.ts rides   --data data/car1
//   bun examples/taxi/car-cli.ts arrived --data data/car1 <ride id>
// Boarding ("met") is a meeting with the passenger over the near channel from the car's device (CarService.board, ADR 0026).
//   bun examples/taxi/car-cli.ts dropped --data data/car1 <ride id>
import { parseArgs } from 'node:util';
import type { HashId } from 'accord-core';
import { Node } from '../../src/index.ts';
import { PROFILE } from './profile.ts';

const { values: o, positionals: [cmd, id] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' } } });
const n = await Node.open(o.data ?? 'data/car');
try {
  if (cmd === 'rides') { for (const d of n.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${d.updated_at}`); process.exit(0); }
  if (cmd === 'met') throw new Error('the meeting is confirmed over the near channel (Bluetooth LE, NFC) from the car\'s device, not from the command line (ADR 0026)');
  if (!id || !['arrived', 'dropped'].includes(cmd ?? '')) throw new Error('commands: rides | arrived <id> | dropped <id>');
  const c = n.config().chain;
  if (!c) throw new Error('the car is not connected to the network');
  await n.connectChain(c);
  const r = await n.fact(id as HashId, cmd!, {});
  console.log(r.ok ? `"${cmd}" in block ${r.height}` : `refused: ${r.error}`);
  process.exit(r.ok ? 0 : 1);
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
