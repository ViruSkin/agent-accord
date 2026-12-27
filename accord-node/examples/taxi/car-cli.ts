// Водитель отмечает ход поездки со своей машины (профиль taxi/v0):
//   bun examples/taxi/car-cli.ts rides   --data data/car1
//   bun examples/taxi/car-cli.ts arrived --data data/car1 <id поездки>
// Посадка («met») — встреча с пассажиром по ближнему каналу с устройства машины (CarService.board, ADR 0026).
//   bun examples/taxi/car-cli.ts dropped --data data/car1 <id поездки>
import { parseArgs } from 'node:util';
import type { HashId } from 'accord-core';
import { Node } from '../../src/index.ts';
import { PROFILE } from './profile.ts';

const { values: o, positionals: [cmd, id] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' } } });
const n = await Node.open(o.data ?? 'data/car');
try {
  if (cmd === 'rides') { for (const d of n.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${d.updated_at}`); process.exit(0); }
  if (cmd === 'met') throw new Error('встреча подтверждается по ближнему каналу (Bluetooth LE, NFC) с устройства машины, а не из командной строки (ADR 0026)');
  if (!id || !['arrived', 'dropped'].includes(cmd ?? '')) throw new Error('команды: rides | arrived <id> | dropped <id>');
  const c = n.config().chain;
  if (!c) throw new Error('машина не подключена к сети');
  await n.connectChain(c);
  const r = await n.fact(id as HashId, cmd!, {});
  console.log(r.ok ? `«${cmd}» в блоке ${r.height}` : `отказ: ${r.error}`);
  process.exit(r.ok ? 0 : 1);
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
