// Локальная сеть Accord: ключи и генезис, узел, а также команды эмитента и верификатора резерва.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createKeyFile, loadKeyFile, rememberKeySet, type Did, type KeySet } from 'accord-core';
import { ChainNode, ChainClient, Party, Wallet, DEFAULT_PARAMS, shutdownZk, type Genesis, type Peer, type ShieldedAddress } from './index.ts';

const [cmd, ...args] = process.argv.slice(2);
const opt = (name: string, def?: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const need = (name: string) => { const v = opt(name); if (!v) { console.error(`нужен --${name}`); process.exit(2); } return v; };
const YEAR = 365 * 24 * 3600_000;
const dir = opt('dir', 'data')!;
const genesisOf = () => JSON.parse(readFileSync(join(dir, 'genesis.json'), 'utf8')) as Genesis;
const firstNode = () => (JSON.parse(readFileSync(join(dir, 'peers.json'), 'utf8')) as Peer[])[0]!.url;

try {
  if (cmd === 'init') {
    // bun run cli init --dir data --nodes 4 --base-port 7700 [--chain accord-local]
    const n = Number(opt('nodes', '4')), port = Number(opt('base-port', '7700'));
    mkdirSync(dir, { recursive: true });
    const acc = createKeyFile(join(dir, 'accreditor.json'), { root: true });
    const ledger = createKeyFile(join(dir, 'ledger-id.json'));
    // эмитент и верификатор его резерва — в генезисе, чтобы локальной сетью можно было сразу пользоваться
    const issuer = createKeyFile(join(dir, 'issuer.json'), { root: true });
    const reserve = createKeyFile(join(dir, 'reserve-verifier.json'));
    const nodes = Array.from({ length: n }, (_, i) => ({ keys: createKeyFile(join(dir, `node${i + 1}`, 'keys.json')), url: `http://127.0.0.1:${port + i}` }));
    const now = Date.now();
    const g: Genesis = { v: 0, chain: opt('chain', 'accord-local')!, ledger: ledger.did, time: now, accreditors: [acc.did],
      accreditations: [...nodes.map(x => ({ subject: x.keys.did, roles: ['validator'], until: now + 10 * YEAR })),
        { subject: issuer.did, roles: ['issuer'], until: now + 10 * YEAR }, { subject: reserve.did, roles: ['verifier'], until: now + 10 * YEAR }], params: DEFAULT_PARAMS };
    writeFileSync(join(dir, 'genesis.json'), JSON.stringify(g, null, 2) + '\n');
    writeFileSync(join(dir, 'peers.json'), JSON.stringify(nodes.map(x => ({ did: x.keys.did, url: x.url })), null, 2) + '\n');
    console.log(`сеть ${g.chain}: ${n} узлов, генезис и ключи в ${dir}`);
  } else if (cmd === 'node') {
    // bun run cli node --dir data --node 1
    const i = Number(opt('node', '1'));
    const g = genesisOf();
    const peers = JSON.parse(readFileSync(join(dir, 'peers.json'), 'utf8')) as Peer[];
    const keysPath = join(dir, `node${i}`, 'keys.json');
    if (!existsSync(keysPath)) throw new Error(`нет ключей узла ${i}`);
    const keys = loadKeyFile(keysPath);
    const me = peers.find(p => p.did === keys.did) ?? { did: keys.did as Did, url: `http://127.0.0.1:${opt('port')}` };
    const node = new ChainNode({ dir: join(dir, `node${i}`), genesis: g, keys, port: Number(new URL(me.url).port), peers });
    node.onBlock(b => console.log(`блок ${b.height}: ${b.txs.length} опер.`));
    console.log(`узел ${i} ${keys.did} слушает ${node.url}, высота ${node.height}`);
  } else if (cmd === 'info') {
    // did сети (для соглашений), имя, узел, валидаторы — для настроек участников
    const g = genesisOf();
    console.log(JSON.stringify({ chain: g.ledger, name: g.chain, url: firstNode(), validators: g.accreditations.filter(a => a.roles.includes('validator')).map(a => a.subject) }));
  } else if (cmd === 'reserve') {
    // bun run cli reserve --dir data --amount 100000000 [--currency RUB]: верификатор подтверждает резерв эмитента
    const c = await ChainClient.connect(firstNode(), loadKeyFile(join(dir, 'reserve-verifier.json')), genesisOf().chain);
    await c.must('reserve.attest', { issuer: loadKeyFile(join(dir, 'issuer.json')).did, currency: opt('currency', 'RUB')!, amount: Number(need('amount')), until: Date.now() + YEAR });
    c.close();
    console.log('резерв подтверждён');
  } else if (cmd === 'address') {
    // закрытый адрес участника по его файлу ключей (локальная сеть: все ключи на одной машине); с открытым набором
    // ключей — как карточка: выпуск в другом процессе знает, на какой ключ шифровать заметку
    const k = loadKeyFile(need('keys'));
    console.log(JSON.stringify({ ...new Wallet(k).address, keyset: k.keyset }));
  } else if (cmd === 'mint') {
    // bun run cli mint --dir data --to '<закрытый адрес>' --amount 1000000 [--currency RUB]: эмитент выпускает в закрытый кошелёк
    const p = await Party.open({ dir: join(dir, 'issuer-party'), keys: loadKeyFile(join(dir, 'issuer.json')), url: firstNode(), chain: genesisOf().chain });
    const { keyset, ...to } = JSON.parse(need('to')) as ShieldedAddress & { keyset?: KeySet };
    if (keyset && rememberKeySet(keyset) !== to.did) throw new Error('набор ключей — не этого адреса');
    const r = await p.wallet.mintTo(to as ShieldedAddress, Number(need('amount')), opt('currency', 'RUB')!);
    p.close(); await shutdownZk();
    if (!r.ok) throw new Error(r.error ?? 'выпуск не прошёл');
    console.log(`выпущено в блоке ${r.height}`);
  } else if (cmd === 'issue') {
    // открытый счёт (например, депозит арбитра у аккредитора — открытая операция)
    const c = await ChainClient.connect(firstNode(), loadKeyFile(join(dir, 'issuer.json')), genesisOf().chain);
    await c.must('issue', { to: need('to'), currency: opt('currency', 'RUB')!, amount: Number(need('amount')) });
    c.close();
    console.log('выпущено на открытый счёт');
  } else if (cmd === 'accredit') {
    // аккредитор сети признаёт участника в роли: например, верификатора — тогда паспорта его выдачи дают лимит операций
    const c = await ChainClient.connect(firstNode(), loadKeyFile(join(dir, 'accreditor.json')), genesisOf().chain);
    await c.must('accredit', { subject: need('subject'), roles: need('roles').split(','), until: Date.now() + YEAR });
    c.close();
    console.log('аккредитован в сети');
  } else {
    console.log(`команды:
  init [--dir data --nodes 4 --base-port 7700 --chain accord-local]   ключи узлов, аккредитора сети, эмитента и верификатора резерва; генезис
  node --dir data --node N                                     узел сети
  info --dir data                                              did сети, имя, узел, валидаторы (JSON)
  reserve --dir data --amount N [--currency RUB]               верификатор подтверждает резерв эмитента
  address --keys <файл ключей участника>                        закрытый адрес участника с открытым набором ключей (JSON)
  mint --dir data --to '<адрес JSON>' --amount N [--currency RUB]   выпуск в закрытый кошелёк
  issue --dir data --to <did> --amount N [--currency RUB]      выпуск на открытый счёт
  accredit --dir data --subject <did> --roles verifier,…       аккредитор сети признаёт участника в ролях`);
  }
} catch (e) {
  console.error('ошибка:', (e as Error).message);
  process.exit(1);
}
if (cmd && cmd !== 'node') process.exit(0);
