// Командная строка шлюза.
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Gateway } from './gateway.ts';
import { startGateway } from './server.ts';
import { commerceSphere } from '../examples/commerce/purchase.ts';
import { taxiSphere } from '../examples/taxi/ride.ts';
import { rentalSphere, RENTAL_PROFILES } from '../examples/rental/rent.ts';
import { clinicSphere, documentsSphere, documentsSection } from '../examples/clinic/visit.ts';
import { ticketsSphere, ticketsSection } from '../examples/cinema/tickets.ts';
import { mediaSphere } from '../examples/media/media.ts';
import { boardSphere } from '../examples/board/board.ts';
import { newsSphere } from '../examples/news/news.ts';
import type { Did } from 'aox-core';

const HELP = `aox-gateway — шлюз AOX для ИИ-агентов (MCP)

Использование: bun run cli <команда> [параметры]    данные: --data <папка> или AOX_DATA (по умолчанию ./data)

  init                          создать личность человека (ключи)
  owner --file <owner.json>     задать зону и адрес доставки: { "zone": {...}, "address": {...} }
  client add <имя>              выдать ключ подключения ИИ-агенту (показывается один раз)
  client list                   подключения ИИ-агентов
  client revoke <id>            отозвать ключ: этот ИИ больше не подключится
  keys rotate [--next <файл>] [--after <файл>]
                                сменить ключи на объявленный заранее набор (запасной секрет, по умолчанию next-key.json
                                в папке шлюза — его СЛЕДУЕТ хранить вне машины); did, паспорт и кошелёк те же
  serve [--port 7700] --chain <did сети>=<url узла> --chain-id <имя сети> [--accreditor <did>=<url> …] [--require-arbiter] [--indexer <url> …] [--taxi-indexer <did>=<url>] [--rental] [--clinic] [--insurer <did>=<url> …] [--tickets] [--media] [--board] [--news]
                                арбитры — все, кого аккредитовали ваши доверенные аккредиторы; конкретный —
                                жребием из общих со сторонами
                                поднять шлюз: MCP на /mcp, подтверждения для человека на /confirm
`;
const { values: o, positionals: [cmd, sub, arg] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, accreditor: { type: 'string', multiple: true }, 'require-arbiter': { type: 'boolean' }, indexer: { type: 'string', multiple: true }, file: { type: 'string' }, 'taxi-indexer': { type: 'string' }, rental: { type: 'boolean' }, clinic: { type: 'boolean' }, insurer: { type: 'string', multiple: true }, tickets: { type: 'boolean' }, media: { type: 'boolean' }, board: { type: 'boolean' }, news: { type: 'boolean' }, next: { type: 'string' }, after: { type: 'string' } } });
const dir = o.data ?? process.env.AOX_DATA ?? 'data';
try {
  switch (cmd) {
    case 'init': console.log(`создан шлюз, did человека: ${(await Gateway.init(dir)).did}`); break;
    case 'owner': { if (!o.file) throw new Error('--file'); (await Gateway.open(dir)).setOwner(JSON.parse(readFileSync(o.file, 'utf8'))); console.log('сохранено'); break; }
    case 'client': {
      const gw = await Gateway.open(dir);
      if (sub === 'add') {
        const { id, token } = gw.addClient(arg ?? 'ИИ-агент');
        console.log(`ключ для «${arg ?? 'ИИ-агент'}» (id ${id}) — сохраните, второй раз не покажу:\n  ${token}\nClaude Code:  claude mcp add --transport http aox http://127.0.0.1:7700/mcp --header "Authorization: Bearer ${token}"`);
      } else if (sub === 'list') for (const c of gw.clients()) console.log(`${c.id}  ${c.revoked_at ? 'отозван ' + c.revoked_at : 'действует'}  ${c.name}  с ${c.created_at}`);
      else if (sub === 'revoke') { if (!arg) throw new Error('client revoke <id>'); gw.revokeClient(arg); console.log('отозван: со следующего запроса этот ИИ не подключится'); }
      else throw new Error('client add <имя> | list | revoke <id>');
      break;
    }
    case 'keys': {
      // смена ключей — только человек и только здесь: ИИ запасного секрета не видит. Шлюз при этом остановлен.
      if (sub !== 'rotate') throw new Error('keys rotate [--next <файл запасного секрета>] [--after <куда записать новый>]');
      const gw = await Gateway.open(dir);
      const r = await gw.agent.rotateKeys({ ...(o.next ? { nextPath: String(o.next) } : {}), ...(o.after ? { afterPath: String(o.after) } : {}) });
      console.log(`ключи сменены: набор ${r.rotation.n}, did тот же (${gw.agent.did}). Новый запасной секрет — унесите с машины.`);
      gw.agent.close(); break;
    }
    case 'serve': {
      if (!o.chain?.includes('=') || !o['chain-id']) throw new Error('нужны --chain <did сети>=<url узла> и --chain-id <имя сети>');
      const { TrustFeed } = await import('aox-core');
      const chain = { did: o.chain.slice(0, o.chain.indexOf('=')) as Did, url: o.chain.slice(o.chain.indexOf('=') + 1), chain: o['chain-id'] };
      const gw = await Gateway.open(dir);
      const feed = new TrustFeed(gw.agent.keys, Object.fromEntries((o.accreditor ?? []).map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)])) as Record<Did, string>);
      await feed.start();
      // те же аккредиторы — для проверки паспортов узлов из своего списка человека
      for (const [d, u] of Object.entries(feed.accreditors) as [Did, string][]) gw.agent.addAccreditor(d, u);
      await gw.agent.nodes.start();
      for (const u of o.indexer ?? []) await gw.agent.addIndexer(u);
      const ti = o['taxi-indexer'];
      const taxi = ti?.includes('=') ? { did: ti.slice(0, ti.indexOf('=')) as Did, url: ti.slice(ti.indexOf('=') + 1) } : null;
      if (taxi) await gw.agent.addIndexer(taxi.did, taxi.url);
      // сферы создаются один раз на службу: у инструментов есть состояние (ответы машин такси); ИИ получает их по необходимости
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
        ...(o.news ? [newsSphere({ chain })] : []),
      ];
      const s = await startGateway(gw, { port: Number(o.port ?? 7700), hostname: o.host ?? '127.0.0.1', chain, spheres,
        actProfiles: RENTAL_PROFILES, ownerSections: [ticketsSection, documentsSection] });
      if (!gw.clients().some(c => !c.revoked_at)) console.log('ключей подключения для ИИ ещё нет — выдайте: bun run cli client add <имя>');
      console.log(`шлюз поднят — ссылка для любого ИИ-агента (подключается с ключом): ${s.url}\n  MCP:  ${s.mcpUrl}\n  A2A:  ${s.agentCardUrl}\n  текст: ${s.docUrl}\n  для вас (подтверждения, ссылку никому не давайте): ${s.confirmUrl}`);
      break;
    }
    default: console.log(HELP); if (cmd) process.exit(2);
  }
} catch (e) { console.error('ошибка:', (e as Error).message); process.exit(1); }
