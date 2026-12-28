// Manual demonstration: the whole Accord world on fixed ports, data in ./data.
// Run: bun run demo   (stop with Ctrl+C). ACCORD_DEMO_EXIT=1 — bring up, show and exit at once.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startWorld, REPO, CUR } from './world.ts';
import { Issuer, MemoryAccounts, issuerServe } from '../../accord-issuer/src/index.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import type { Did } from '../../accord-core/src/index.ts';
import { commerceTools } from '../../accord-gateway/examples/commerce/purchase.ts';

const dir = new URL('../data/', import.meta.url).pathname;
// newcomers (examples/start, the getting started guide) get a passport at once: the demo verifier believes everyone
let welcome = false;
const w = await startWorld({ dir, second: true, verifierCheck: () => welcome ? { approve: true } : 'manual', ports: { accreditor: 7100, verifier: 7200, indexer: 7300, indexer2: 7301, shop: 7400, shop2: 7401, carrier: 7500, chain: 7600 } });
// a gateway for external AI agents: its own person identity, the zone and address from the example order
const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
const gw = await Gateway.init(dir + 'gateway', { zone: order.zone, address: order.address });
const gs = await startGateway(gw, { port: 7700, chain: w.chain, extraTools: commerceTools({ chain: w.chain, arbiters: w.buyerArbiters }) });
// the world's issuer is a bank (ADR 0102): people and organizations have accounts; the bank issues what is missing for a payment from the account
// at the moment of the deal, participants cash out their revenue to the account
// and a newcomer's bank account opens by itself with play money
class DemoAccounts extends MemoryAccounts {
  private known(h: Did, c: string) { if (this.balance(h, c) === null) this.open(h, c, 1_000_000); }
  override debit(h: Did, amount: number, c: string, ref: string) { this.known(h, c); return super.debit(h, amount, c, ref); }
  override credit(h: Did, amount: number, c: string, ref: string) { this.known(h, c); super.credit(h, amount, c, ref); }
}
const accounts = new DemoAccounts();
const bank = new Issuer(w.issuer, accounts, { currencies: [CUR] });
const bs = issuerServe(bank, 7800, '127.0.0.1', 'Issuing Bank');
const bankRef = { did: bank.did, url: `http://127.0.0.1:${bs.port}` };
const holders = new Map<string, string>([[w.agent.did, 'buyer'], [gw.agent.did, 'person behind the gateway'], [w.shop.node.did, 'shop'], [w.shop2!.node.did, 'shop 2'], [w.carrier.node.did, 'delivery service']]);
accounts.open(w.agent.did, CUR, 5_000_000);
accounts.open(gw.agent.did, CUR, 1_000_000);
for (const d of [w.shop.node.did, w.shop2!.node.did, w.carrier.node.did]) accounts.open(d, CUR);
w.agent.setBankAccount(bankRef);
gw.agent.setBankAccount(bankRef);
accounts.listen((h, c, b) => console.log(`${new Date().toISOString().slice(11, 19)}  bank: account "${holders.get(h) ?? h}" — ¤${b / 100} (${c})`));
welcome = true;
const peer = (did: Did, url: string) => ({ did, url });
writeFileSync(dir + 'network.json', JSON.stringify({ currency: CUR, chain: w.chain, accreditor: peer(w.accreditor.did, w.accreditorUrl), verifier: peer(w.verifier.did, w.verifierUrl),
  indexer: peer(w.indexers[0]!.ix.did, w.indexers[0]!.url), bank: bankRef }, null, 2) + '\n');
const rel = (p: string) => p.replace(new URL('../../', import.meta.url).pathname, '../');

console.log(`
The Accord world is up. Data: ${dir}

  accreditor        ${w.accreditorUrl}   ${w.accreditor.did}
  verifier          ${w.verifierUrl}   ${w.verifier.did}
  Accord network    ${w.chain.url}   ${w.chain.did}   (network "${w.chain.chain}", one validator)
  indexer 1         ${w.indexers[0]!.url}   ${w.indexers[0]!.ix.did}
  indexer 2         ${w.indexers[1]!.url}   ${w.indexers[1]!.ix.did}
  shop              ${w.shop.url}   ${w.shop.node.did}
  shop 2            ${w.shop2!.url}   ${w.shop2!.node.did}   (another city, only at indexer 1)
  delivery service  ${w.carrier.url}   ${w.carrier.node.did}
  issuing bank      ${bankRef.url}   ${bank.did}   (accounts in ${CUR}; only minting and redemption go to the network)
  buyer's agent     ${rel(w.dir)}me   ${w.agent.did}   wallet ¤${w.bal(w.agent.party) / 100}, bank account ¤${accounts.balance(w.agent.did, CUR)! / 100}

Join with your own shop or service: accord-project/docs/getting-started.md

Payment comes from the bank account: when the wallet is short, the bank issues the missing amount at the moment the payment is locked
and debits the account. The wallet of the AI agent behind the gateway is empty: everything is paid from the person's account (¤${accounts.balance(gw.agent.did, CUR)! / 100}).
The bank prints account movements right here, at the moment of change.

An AI agent through the gateway — a single link: ${gs.url}
  MCP:                    ${gs.mcpUrl}
  A2A (agent card):       ${gs.agentCardUrl}
  as plain text:          ${gs.docUrl}
  confirmations (for you only, don't give the link to the AI):
                          ${gs.confirmUrl}
  connect Claude Code:    claude mcp add --transport http accord ${gs.mcpUrl}
  and tell it, for example: "connect to the indexer ${w.indexers[0]!.url} and buy 2–3 liters of white paint with delivery"

Or by hand (in another terminal):

  cd ../accord-agent
  bun run cli search --data ../accord-e2e/data/me --query examples/queries/paint-large.json
  bun examples/commerce/buy.ts --data ../accord-e2e/data/me --chain ${w.chain.did}=${w.chain.url} --chain-id ${w.chain.chain} --arbiter ${w.arbiters[0]!.a.did}=${w.arbiters[0]!.url} --query examples/queries/paint-large.json --quantity 1
  bun run cli deals --data ../accord-e2e/data/me
  bun run cli watch --data ../accord-e2e/data/me --chain ${w.chain.url} --chain-id ${w.chain.chain}   # in a separate terminal: deal events, instantly

  # fulfillment (the agreement id is in the output of buy):
  cd ../accord-node
  bun run cli fact <id> handed_over --data ../accord-e2e/data/shop
  bun run cli fact <id> delivered --data ../accord-e2e/data/carrier
  cd ../accord-agent
  bun run cli fact <id> received --data ../accord-e2e/data/me --chain ${w.chain.url} --chain-id ${w.chain.chain}

  # the wallet's remainder goes to the bank account (in the network, a redemption without the holder's name; the bank credits it by a secret):
  bun run cli cash-out 10000 --currency ${CUR} --data ../accord-e2e/data/me --chain ${w.chain.url} --chain-id ${w.chain.chain}
  # the bank is set by the demonstration; to set your own: bun run cli bank-set ${bank.did}=${bankRef.url} --data …

  # events arrive by themselves: see the output of watch at the buyer; the parties claim their lines themselves.
  # Amounts and parties are hidden in the network: blocks contain only line hashes and one-time deal keys.

Stop with Ctrl+C.
`);

if (process.env.ACCORD_DEMO_EXIT) { gs.stop(true); bs.stop(true); w.stop(); process.exit(0); }
process.on('SIGINT', () => { gs.stop(true); bs.stop(true); w.stop(); console.log('\nstopped'); process.exit(0); });
