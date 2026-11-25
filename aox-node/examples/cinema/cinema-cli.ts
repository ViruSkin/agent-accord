// Командная строка кинотеатра (tickets/v0, ADR 0016): каталог, контроль на входе, отмена сеанса, продажи.
//   bun examples/cinema/cinema-cli.ts publish --data <папка> --indexer <did>
//   bun examples/cinema/cinema-cli.ts admit <код со страницы зрителя> --data <папка>
//   bun examples/cinema/cinema-cli.ts cancel <сеанс> --data <папка>
//   bun examples/cinema/cinema-cli.ts sales --data <папка>
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { TrustFeed, type Did } from 'aox-core';
import { Node } from '../../src/index.ts';
import { Cinema, type CinemaFile } from './cinema-service.ts';
import { PROFILE } from './profile.ts';

const { values: o, positionals: [cmd, arg] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, indexer: { type: 'string' }, file: { type: 'string' } } });
const node = await Node.open(o.data ?? 'data/cinema');
const data = JSON.parse(readFileSync(o.file ?? new URL('./cinema.json', import.meta.url).pathname, 'utf8')) as CinemaFile;
const cinema = new Cinema(node, data, { chains: [], view: new TrustFeed(node.keys, {}).view, idRegistries: [] });
const chain = async () => { const c = node.config().chain; if (!c) throw new Error('узел не подключён к сети'); await node.connectChain(c); };
try {
  switch (cmd) {
    case 'publish': await cinema.publish(o.indexer as Did); node.stopIndexers(); console.log(`опубликовано: площадка и ${cinema.sessions.size} сеансов`); break;
    case 'admit': {
      await chain();
      const r = await cinema.admit(arg ?? '');
      console.log(r.ok ? `проходите: ${r.ticket.title}, ${r.ticket.hall}, ряд ${r.ticket.row}, место ${r.ticket.seat}` : `не пропускать: ${r.error}`);
      process.exit(r.ok ? 0 : 1);
    }
    case 'cancel': { await chain(); console.log(`сеанс отменён, покупок: ${await cinema.cancelSession(arg ?? '')}`); break; }
    case 'sales': for (const d of node.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${String((d.agreement.offer.terms as { session?: string }).session)}  ${d.updated_at}`); break;
    default: console.log('команды: publish | admit | cancel | sales'); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
process.exit(0);
