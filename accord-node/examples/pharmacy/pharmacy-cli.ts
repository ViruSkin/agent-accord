// Командная строка аптеки: заказы, «готово к выдаче». Выдача у прилавка — встреча по ближнему каналу с терминала
// (handOut в shop-service.ts, ADR 0026): рецепт гасится в сети перед выдачей.
//   bun examples/pharmacy/pharmacy-cli.ts orders   --data <папка>
//   bun examples/pharmacy/pharmacy-cli.ts ready <id> --data <папка>
import { parseArgs } from 'node:util';
import type { HashId } from 'accord-core';
import { Node } from '../../src/index.ts';
import { dealDocuments } from '../shop/shop-service.ts';

const { values: o, positionals: [cmd, id] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' } } });
const node = await Node.open(o.data ?? 'data/pharmacy');
const chain = async () => { const c = node.config().chain; if (!c) throw new Error('узел не подключён к сети'); await node.connectChain(c); };
try {
  switch (cmd) {
    case 'orders': for (const d of node.deals().deals()) console.log(`${d.id}  ${d.status}  ${dealDocuments(node, d.id as HashId).length ? 'по рецепту' : ''}  ${d.updated_at}`); break;
    case 'ready': { await chain(); const r = await node.fact(id as HashId, 'ready'); console.log(r.ok ? 'готово к выдаче' : `отказ: ${r.error}`); process.exit(r.ok ? 0 : 1); }
    case 'hand-out': console.error('встреча подтверждается по ближнему каналу (Bluetooth LE, NFC) с устройства аптеки у прилавка, а не из командной строки (ADR 0026)'); process.exit(2);
    default: console.log('команды: orders | ready'); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
process.exit(0);
