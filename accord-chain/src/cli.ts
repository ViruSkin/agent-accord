// A local Accord network: keys and genesis, a node, and commands for the issuer and the reserve verifier.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createKeyFile, loadKeyFile, rememberKeySet, type Did, type KeySet } from 'accord-core';
import { bindGenesis, ChainNode, ChainClient, Party, Wallet, DEFAULT_PARAMS, shutdownZk, type Genesis, type Peer, type ShieldedAddress } from './index.ts';

const [cmd, ...args] = process.argv.slice(2);
const opt = (name: string, def?: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const need = (name: string) => { const v = opt(name); if (!v) { console.error(`missing --${name}`); process.exit(2); } return v; };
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
    // the issuer and the verifier of its reserve are in genesis, so that the local network can be used at once
    const issuer = createKeyFile(join(dir, 'issuer.json'), { root: true });
    const reserve = createKeyFile(join(dir, 'reserve-verifier.json'));
    const nodes = Array.from({ length: n }, (_, i) => ({ keys: createKeyFile(join(dir, `node${i + 1}`, 'keys.json')), url: `http://127.0.0.1:${port + i}` }));
    const now = Date.now();
    const g = bindGenesis({ v: 0, chain: opt('chain', 'accord-local')!, ledger: ledger.did, time: now, accreditors: [acc.did],
      accreditations: [...nodes.map(x => ({ subject: x.keys.did, roles: ['validator'], until: now + 10 * YEAR })),
        { subject: issuer.did, roles: ['issuer'], until: now + 10 * YEAR }, { subject: reserve.did, roles: ['verifier', 'reserve'], until: now + 10 * YEAR }], params: DEFAULT_PARAMS });
    writeFileSync(join(dir, 'genesis.json'), JSON.stringify(g, null, 2) + '\n');
    writeFileSync(join(dir, 'peers.json'), JSON.stringify(nodes.map(x => ({ did: x.keys.did, url: x.url })), null, 2) + '\n');
    console.log(`network ${g.chain}: ${n} nodes, genesis and keys in ${dir}`);
  } else if (cmd === 'node') {
    // bun run cli node --dir data --node 1
    const i = Number(opt('node', '1'));
    const g = genesisOf();
    const peers = JSON.parse(readFileSync(join(dir, 'peers.json'), 'utf8')) as Peer[];
    const keysPath = join(dir, `node${i}`, 'keys.json');
    if (!existsSync(keysPath)) throw new Error(`no keys for node ${i}`);
    const keys = loadKeyFile(keysPath);
    const me = peers.find(p => p.did === keys.did) ?? { did: keys.did as Did, url: `http://127.0.0.1:${opt('port')}` };
    const node = new ChainNode({ dir: join(dir, `node${i}`), genesis: g, keys, port: Number(new URL(me.url).port), peers });
    node.onBlock(b => console.log(`block ${b.height}: ${b.txs.length} ops`));
    console.log(`node ${i} ${keys.did} listening on ${node.url}, height ${node.height}`);
  } else if (cmd === 'info') {
    // the network's did (for agreements), name, node, validators — for the participants' settings
    const g = genesisOf();
    console.log(JSON.stringify({ chain: g.ledger, name: g.chain, url: firstNode(), validators: g.accreditations.filter(a => a.roles.includes('validator')).map(a => a.subject) }));
  } else if (cmd === 'reserve') {
    // bun run cli reserve --dir data --amount 100000000 [--currency RUB]: the verifier attests the issuer's reserve
    const c = await ChainClient.connect(firstNode(), loadKeyFile(join(dir, 'reserve-verifier.json')), genesisOf().chain);
    await c.must('reserve.attest', { issuer: loadKeyFile(join(dir, 'issuer.json')).did, currency: opt('currency', 'RUB')!, amount: Number(need('amount')), until: Date.now() + YEAR });
    c.close();
    console.log('reserve attested');
  } else if (cmd === 'address') {
    // a participant's shielded address from their key file (local network: all keys are on one machine); with the public key
    // set, like a card: an issuance in another process knows which key to encrypt the note to
    const k = loadKeyFile(need('keys'));
    console.log(JSON.stringify({ ...new Wallet(k).address, keyset: k.keyset }));
  } else if (cmd === 'mint') {
    // bun run cli mint --dir data --to '<shielded address>' --amount 1000000 [--currency RUB]: the issuer issues to a shielded wallet
    const p = await Party.open({ dir: join(dir, 'issuer-party'), keys: loadKeyFile(join(dir, 'issuer.json')), url: firstNode(), chain: genesisOf().chain });
    const { keyset, ...to } = JSON.parse(need('to')) as ShieldedAddress & { keyset?: KeySet };
    if (keyset && rememberKeySet(keyset) !== to.did) throw new Error('the key set is not for this address');
    const r = await p.wallet.mintTo(to as ShieldedAddress, Number(need('amount')), opt('currency', 'RUB')!);
    p.close(); await shutdownZk();
    if (!r.ok) throw new Error(r.error ?? 'the issuance did not go through');
    console.log(`issued in block ${r.height}`);
  } else if (cmd === 'issue') {
    // an open account (for example, an arbiter's stake with an accreditor is an open operation)
    const c = await ChainClient.connect(firstNode(), loadKeyFile(join(dir, 'issuer.json')), genesisOf().chain);
    await c.must('issue', { to: need('to'), currency: opt('currency', 'RUB')!, amount: Number(need('amount')) });
    c.close();
    console.log('issued to an open account');
  } else if (cmd === 'accredit') {
    // the network's accreditor recognizes a participant in a role: for example, a verifier — then the passports it issues give an operation limit
    const c = await ChainClient.connect(firstNode(), loadKeyFile(opt('keys', join(dir, 'accreditor.json'))!), genesisOf().chain);
    // the others vote for the same words, so the term is rounded: two accreditors rarely type the command in the same millisecond
    await c.must('accredit', { subject: need('subject'), roles: need('roles').split(','), until: Number(opt('until', String(Math.ceil((Date.now() + YEAR) / 86_400_000) * 86_400_000))) });
    c.close();
    const { k } = await (await fetch(new URL('/council', firstNode()))).json() as { k: number };
    console.log(k > 1 ? `voted; the decision needs ${k} votes — see: council` : 'accredited on the network');
  } else if (cmd === 'council') {
    // who is in the council, how many votes a decision needs, what is being decided
    console.log(JSON.stringify(await (await fetch(new URL('/council', firstNode()))).json(), null, 2));
  } else if (cmd === 'council-vote' || cmd === 'council-withdraw' || cmd === 'council-change' || cmd === 'unaccredit') {
    const c = await ChainClient.connect(firstNode(), loadKeyFile(opt('keys', join(dir, 'accreditor.json'))!), genesisOf().chain);
    if (cmd === 'council-change') await c.must('council.change', { accreditors: need('accreditors').split(','), k: Number(need('k')), wait_ms: Math.round(Number(opt('wait-days', '7')) * 86_400_000) });
    else if (cmd === 'unaccredit') await c.must('unaccredit', { subject: need('subject') });
    else await c.must(cmd === 'council-vote' ? 'council.vote' : 'council.withdraw', { decision: need('decision') });
    c.close();
    console.log('accepted by the network — see: council');
  } else {
    console.log(`commands:
  init [--dir data --nodes 4 --base-port 7700 --chain accord-local]   keys of the nodes, the network's accreditor, the issuer and the reserve verifier; genesis
  node --dir data --node N                                     a network node
  info --dir data                                              the network's did, name, node, validators (JSON)
  reserve --dir data --amount N [--currency RUB]               the verifier attests the issuer's reserve
  address --keys <participant key file>                        a participant's shielded address with the public key set (JSON)
  mint --dir data --to '<address JSON>' --amount N [--currency RUB]   issue to a shielded wallet
  issue --dir data --to <did> --amount N [--currency RUB]      issue to an open account
  accredit --dir data --subject <did> --roles verifier,… [--until ms] [--keys file]   an accreditor votes to recognize a participant in roles
  unaccredit --dir data --subject <did> [--keys file]          an accreditor votes to remove the roles
  council --dir data                                           the accreditors, how many votes a decision needs, open decisions (JSON)
  council-vote | council-withdraw --dir data --decision <id> [--keys file]   vote for an open decision, take the vote back
  council-change --dir data --accreditors <did>,… --k N [--wait-days 7] [--keys file]   vote for another council`);
  }
} catch (e) {
  console.error('error:', (e as Error).message);
  process.exit(1);
}
if (cmd && cmd !== 'node') process.exit(0);
