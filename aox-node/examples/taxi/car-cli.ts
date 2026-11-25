// Водитель отмечает ход поездки со своей машины (профиль taxi/v0):
//   bun examples/taxi/car-cli.ts rides   --data data/car1
//   bun examples/taxi/car-cli.ts arrived --data data/car1 <id поездки>
//   bun examples/taxi/car-cli.ts met     --data data/car1 <id поездки> <код встречи пассажира>
//   bun examples/taxi/car-cli.ts dropped --data data/car1 <id поездки>
import { parseArgs } from 'node:util';
import { meetingFromQr, type HashId, type Json } from 'aox-core';
import { Node } from '../../src/index.ts';
import { PROFILE } from './profile.ts';

const { values: o, positionals: [cmd, id, code] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' } } });
const n = await Node.open(o.data ?? 'data/car');
try {
  if (cmd === 'rides') { for (const d of n.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${d.updated_at}`); process.exit(0); }
  if (!id || !['arrived', 'met', 'dropped'].includes(cmd ?? '')) throw new Error('команды: rides | arrived <id> | met <id> <код> | dropped <id>');
  const c = n.config().chain;
  if (!c) throw new Error('машина не подключена к сети');
  await n.connectChain(c);
  const data: Record<string, Json> = cmd === 'met' ? { cosign: meetingFromQr(code ?? '') as unknown as Json } : {};
  const r = await n.fact(id as HashId, cmd!, data);
  console.log(r.ok ? `«${cmd}» в блоке ${r.height}` : `отказ: ${r.error}`);
  process.exit(r.ok ? 0 : 1);
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
