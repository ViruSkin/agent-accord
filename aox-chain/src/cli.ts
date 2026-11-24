// Локальная сеть AOX: создать ключи и генезис, запустить узел.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createKeyFile, loadKeyFile, type Did } from 'aox-core';
import { ChainNode, DEFAULT_PARAMS, type Genesis, type Peer } from './index.ts';

const [cmd, ...args] = process.argv.slice(2);
const opt = (name: string, def?: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const YEAR = 365 * 24 * 3600_000;

if (cmd === 'init') {
  // bun run cli init --dir data --nodes 4 --base-port 7700
  const dir = opt('dir', 'data')!, n = Number(opt('nodes', '4')), port = Number(opt('base-port', '7700'));
  mkdirSync(dir, { recursive: true });
  const acc = createKeyFile(join(dir, 'accreditor.json'));
  const ledger = createKeyFile(join(dir, 'ledger-id.json'));
  const nodes = Array.from({ length: n }, (_, i) => ({ keys: createKeyFile(join(dir, `node${i + 1}`, 'keys.json')), url: `http://127.0.0.1:${port + i}` }));
  const now = Date.now();
  const g: Genesis = { v: 0, chain: opt('chain', 'aox-local')!, ledger: ledger.did, time: now, accreditors: [acc.did],
    accreditations: nodes.map(x => ({ subject: x.keys.did, roles: ['validator'], until: now + 10 * YEAR })), params: DEFAULT_PARAMS };
  writeFileSync(join(dir, 'genesis.json'), JSON.stringify(g, null, 2) + '\n');
  writeFileSync(join(dir, 'peers.json'), JSON.stringify(nodes.map(x => ({ did: x.keys.did, url: x.url })), null, 2) + '\n');
  console.log(`сеть ${g.chain}: ${n} узлов, генезис и ключи в ${dir}`);
} else if (cmd === 'node') {
  // bun run cli node --dir data --node 1
  const dir = opt('dir', 'data')!, i = Number(opt('node', '1'));
  const g = JSON.parse(readFileSync(join(dir, 'genesis.json'), 'utf8')) as Genesis;
  const peers = JSON.parse(readFileSync(join(dir, 'peers.json'), 'utf8')) as Peer[];
  const keysPath = join(dir, `node${i}`, 'keys.json');
  if (!existsSync(keysPath)) throw new Error(`нет ключей узла ${i}`);
  const keys = loadKeyFile(keysPath);
  const me = peers.find(p => p.did === keys.did) ?? { did: keys.did as Did, url: `http://127.0.0.1:${opt('port')}` };
  const node = new ChainNode({ dir: join(dir, `node${i}`), genesis: g, keys, port: Number(new URL(me.url).port), peers });
  node.onBlock(b => console.log(`блок ${b.height}: ${b.txs.length} опер.`));
  console.log(`узел ${i} ${keys.did} на ${node.url}, высота ${node.height}`);
} else {
  console.log('команды: init [--dir data --nodes 4 --base-port 7700 --chain aox-local] | node --dir data --node N');
}
