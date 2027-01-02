// Gateway command line.
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Gateway } from './gateway.ts';
import { startGateway } from './server.ts';
import { ownerLink } from './owner.ts';
import { commerceSphere, returnsSection } from '../examples/commerce/purchase.ts';
import { taxiSphere } from '../examples/taxi/ride.ts';
import { rentalSphere } from '../examples/rental/rent.ts';
import { clinicSphere, documentsSphere, documentsSection } from '../examples/clinic/visit.ts';
import { ticketsSphere, ticketsSection } from '../examples/cinema/tickets.ts';
import { mediaSphere } from '../examples/media/media.ts';
import { boardSphere } from '../examples/board/board.ts';
import { newsSphere } from '../examples/news/news.ts';
import { jobsSphere } from '../examples/hire/jobs.ts';
import type { Did } from 'accord-core';

const HELP = `accord-gateway — the Accord gateway for AI agents (MCP)

Usage: bun run cli <command> [options]    data: --data <directory> or ACCORD_DATA (default ./data)

  init                          create the person's identity (keys)
  owner --file <owner.json>     set the area and the delivery address: { "zone": {...}, "address": {...} }
  client add <name>             issue a connection key to an AI agent (shown once)
  client list                   connections of AI agents
  client revoke <id>            revoke a key: this AI can no longer connect
  link [--port 7700]            a new one-time link to your confirmations page (works once, for 15 minutes, while the gateway is up)
  keys rotate [--next <file>] [--after <file>] [--leaked]
                                rotate the keys to the set announced in advance (the next-key secret, by default next-key.json
                                in the gateway directory — it SHOULD be kept off this machine); same did, passport and wallet
  serve [--port 7700] --chain <network did>=<node url> --chain-id <network name> [--accreditor <did>=<url> …] [--require-arbiter] [--indexer <url> …] [--taxi-indexer <did>=<url>] [--rental] [--clinic] [--insurer <did>=<url> …] [--tickets] [--media] [--board] [--news] [--jobs] [--light] [--copy <did>=<url>]
                                --light — do not keep the common history of the network; --copy — an encrypted copy of the wallet in a storage
                                arbiters: everyone accredited by the accreditors you trust; the one for a deal is
                                drawn by the network from those shared with the other parties
                                start the gateway: MCP on /mcp, confirmations for the person on /confirm
`;
const { values: o, positionals: [cmd, sub, arg] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, 'require-arbiter': { type: 'boolean' }, indexer: { type: 'string', multiple: true }, file: { type: 'string' }, 'taxi-indexer': { type: 'string' }, rental: { type: 'boolean' }, clinic: { type: 'boolean' }, insurer: { type: 'string', multiple: true }, tickets: { type: 'boolean' }, media: { type: 'boolean' }, board: { type: 'boolean' }, news: { type: 'boolean' }, jobs: { type: 'boolean' }, light: { type: 'boolean' }, copy: { type: 'string' }, next: { type: 'string' }, after: { type: 'string' }, leaked: { type: 'boolean' } } });
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
try {
  switch (cmd) {
    case 'init': console.log(`gateway created, the person's did: ${(await Gateway.init(dir)).did}`); break;
    case 'owner': { if (!o.file) throw new Error('--file'); (await Gateway.open(dir)).setOwner(JSON.parse(readFileSync(o.file, 'utf8'))); console.log('saved'); break; }
    case 'client': {
      const gw = await Gateway.open(dir);
      if (sub === 'add') {
        const { id, token } = gw.addClient(arg ?? 'AI agent');
        console.log(`key for "${arg ?? 'AI agent'}" (id ${id}) — save it, it will not be shown again:\n  ${token}\nClaude Code:  claude mcp add --transport http accord http://127.0.0.1:7700/mcp --header "Authorization: Bearer ${token}"`);
      } else if (sub === 'list') for (const c of gw.clients()) console.log(`${c.id}  ${c.revoked_at ? 'revoked ' + c.revoked_at : 'active'}  ${c.name}  since ${c.created_at}`);
      else if (sub === 'revoke') { if (!arg) throw new Error('client revoke <id>'); gw.revokeClient(arg); console.log('revoked: from the next request this AI can no longer connect'); }
      else throw new Error('client add <name> | list | revoke <id>');
      break;
    }
    case 'link': { const gw = await Gateway.open(dir); console.log(ownerLink(`http://${o.host ?? '127.0.0.1'}:${o.port ?? 7700}`, gw.ownerToken)); gw.agent.close(); break; }
    case 'keys': {
      // key rotation is done only by the person and only here: the AI never sees the next-key secret. The gateway is stopped meanwhile.
      if (sub !== 'rotate') throw new Error('keys rotate [--next <next-key secret file>] [--after <where to write the new one>] [--leaked]');
      const gw = await Gateway.open(dir);
      const r = await gw.agent.rotateKeys({ ...(o.next ? { nextPath: String(o.next) } : {}), ...(o.after ? { afterPath: String(o.after) } : {}), ...(o.leaked ? { leaked: true } : {}) });
      console.log(`keys rotated: set ${r.rotation.n}, same did (${gw.agent.did}). Move the new next-key secret off this machine.`);
      gw.agent.close(); break;
    }
    case 'serve': {
      if (!o.chain?.includes('=') || !o['chain-id']) throw new Error('--chain <network did>=<node url> and --chain-id <network name> are required');
      const { TrustFeed } = await import('accord-core');
      const chain = { did: o.chain.slice(0, o.chain.indexOf('=')) as Did, url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'],
        ...(o.light ? { light: true as const } : {}), ...(o.copy ? { copy: { did: o.copy.slice(0, o.copy.indexOf('=')) as Did, url: o.copy.slice(o.copy.indexOf('=') + 1) } } : {}) };
      const gw = await Gateway.open(dir);
      const feed = new TrustFeed(gw.agent.keys, Object.fromEntries((o.accreditor ?? []).map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>);
      await feed.start();
      // the same accreditors are used to check the passports of nodes from the person's own list
      for (const [d, u] of Object.entries(feed.accreditors) as [Did, string][]) gw.agent.addAccreditor(d, u);
      await gw.agent.nodes.start();
      for (const u of o.indexer ?? []) await gw.agent.addIndexer(u);
      const ti = o['taxi-indexer'];
      const taxi = ti?.includes('=') ? { did: ti.slice(0, ti.indexOf('=')) as Did, url: ti.slice(ti.indexOf('=') + 1) } : null;
      if (taxi) await gw.agent.addIndexer(taxi.did, taxi.url);
      // spheres are created once per service: tools have state (taxi cars' answers); the AI gets them on demand
      const arbiters = { get trusted() { return feed.arbiters(); } };
      const insurers = Object.fromEntries((o.insurer ?? []).map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>;
      const spheres = [
        commerceSphere({ chain, arbiters: { get trusted() { return feed.arbiters(); }, require: !!o['require-arbiter'] } }),
        documentsSphere({ insurers }),
        ...(taxi ? [taxiSphere({ chain, indexer: taxi, arbiters })] : []),
        ...(o.rental ? [rentalSphere({ chain, arbiters })] : []),
        ...(o.clinic ? [clinicSphere({ chain, arbiters, insurers })] : []),
        ...(o.tickets ? [ticketsSphere({ chain })] : []),
        ...(o.media ? [mediaSphere({ chain })] : []),
        ...(o.board ? [boardSphere({ chain })] : []),
        ...(o.jobs ? [jobsSphere()] : []),
        ...(o.news ? [newsSphere({ chain })] : []),
      ];
      const s = await startGateway(gw, { port: Number(o.port ?? 7700), hostname: o.host ?? '127.0.0.1', chain, spheres,
        ownerSections: [returnsSection, ticketsSection, documentsSection] });
      if (!gw.clients().some(c => !c.revoked_at)) console.log('there are no AI connection keys yet — issue one: bun run cli client add <name>');
      console.log(`the gateway is up — a link for any AI agent (it connects with a key): ${s.url}\n  MCP:  ${s.mcpUrl}\n  A2A:  ${s.agentCardUrl}\n  text: ${s.docUrl}\n  for you (confirmations; the link works once, for 15 minutes — do not give it to anyone; a new one: bun run cli link): ${s.confirmUrl}`);
      break;
    }
    default: console.log(HELP); if (cmd) process.exit(2);
  }
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
