// Cinema command line (tickets/v0, ADR 0016): catalog, entry control, screening cancellation, sales.
//   bun examples/cinema/cinema-cli.ts publish --data <folder> --indexer <did>
// Entry control is a turnstile over the near channel (Cinema.admit, ADR 0027), not the command line.
//   bun examples/cinema/cinema-cli.ts cancel <screening> --data <folder>
//   bun examples/cinema/cinema-cli.ts sales --data <folder>
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { TrustFeed, type Did } from 'accord-core';
import { Node } from '../../src/index.ts';
import { Cinema, type CinemaFile } from './cinema-service.ts';
import { PROFILE } from './profile.ts';

const { values: o, positionals: [cmd, arg] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, indexer: { type: 'string' }, file: { type: 'string' } } });
const node = await Node.open(o.data ?? 'data/cinema');
const data = JSON.parse(readFileSync(o.file ?? new URL('./cinema.json', import.meta.url).pathname, 'utf8')) as CinemaFile;
const cinema = new Cinema(node, data, { chains: [], view: new TrustFeed(node.keys, {}).view, idRegistries: [] });
const chain = async () => { const c = node.config().chain; if (!c) throw new Error('the node is not connected to the network'); await node.connectChain(c); };
try {
  switch (cmd) {
    case 'publish': await cinema.publish(o.indexer as Did); node.stopIndexers(); console.log(`published: the venue and ${cinema.sessions.size} screenings`); break;
    case 'admit': console.error('entry is checked by a turnstile over the near channel (Bluetooth LE, NFC) with the viewer\'s phone, not by the command line (ADR 0027)'); process.exit(2);
    case 'cancel': { await chain(); console.log(`screening cancelled, purchases: ${await cinema.cancelSession(arg ?? '')}`); break; }
    case 'sales': for (const d of node.deals().deals().filter(x => x.agreement.offer.profile === PROFILE)) console.log(`${d.id}  ${d.status}  ${String((d.agreement.offer.terms as { session?: string }).session)}  ${d.updated_at}`); break;
    default: console.log('commands: publish | cancel | sales'); if (cmd) process.exit(2);
  }
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
process.exit(0);
