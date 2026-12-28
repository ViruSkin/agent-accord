// Issuer command line: the bank service and client accounts (spec 12 §Issuer account, ADR 0102).
import { parseArgs } from 'node:util';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadKeyFile, tap, tapActive, toB64u, type Did, type Envelope, type Json } from 'accord-core';
import { Party, shutdownZk } from '../../accord-chain/src/index.ts';
import { FileAccounts } from './accounts.ts';
import { Issuer, issuerServe } from './bank.ts';

const HELP = `
Usage: bun run cli <command> [options]    bank data: --data <directory>

  serve --keys <issuer key file> --chain <url> --chain-id <network> --port N [--currency RUB] [--name <name>]
                                     bank service: payment from the account (minting the missing amount) and cash-out to the account (redemption)
  open <did> [--amount N] [--currency RUB]   open an account for a client or credit it (while the service is stopped)
  accounts                           accounts and balances
`;

const { values: o, positionals: [cmd, arg] } = parseArgs({
  allowPositionals: true,
  options: { data: { type: 'string' }, keys: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, port: { type: 'string' },
    currency: { type: 'string' }, name: { type: 'string' }, amount: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
});
const need = (v: string | undefined, what: string) => { if (!v) throw new Error(`missing ${what}`); return v; };
const dir = o.data ?? 'data';
const cur = o.currency ?? 'RUB';

try {
  mkdirSync(dir, { recursive: true });
  const accounts = new FileAccounts(join(dir, 'accounts.json'));
  switch (cmd) {
    case 'serve': {
      const keys = loadKeyFile(need(o.keys, '--keys <issuer key file>'));
      const party = await Party.open({ dir: join(dir, 'chain'), keys, url: need(o.chain, '--chain <network node url>'), chain: need(o['chain-id'], '--chain-id <network name>') });
      const bank = new Issuer(party, accounts, { currencies: [cur], log: s => console.log(s) });
      const srv = issuerServe(bank, Number(need(o.port, '--port')), '127.0.0.1', o.name ?? 'Issuing bank');
      // for the observer (core tap): the client's account balance at startup and at the moment of change — like a statement, outside the protocol
      const statement = (holder: Did, c: string, balance: number) => {
        if (tapActive()) tap({ seen_by: holder, dir: 'in', channel: 'ws', envelope: { v: 0, id: toB64u(crypto.getRandomValues(new Uint8Array(16))), from: keys.did, to: holder,
          type: 'chain.bank', created_at: new Date().toISOString(), body: { did: holder, balances: { [c]: balance } } as Json } as unknown as Envelope });
      };
      for (const a of accounts.list()) statement(a.holder, a.currency, a.balance);
      accounts.listen((holder, c, balance) => { console.log(`account ${holder}: ${balance} ${c}`); statement(holder, c, balance); });
      console.log(`bank ${keys.did} listening on http://127.0.0.1:${srv.port}`);
      process.on('SIGINT', () => { srv.stop(true); party.close(); void shutdownZk().then(() => process.exit(0)); });
      process.on('SIGTERM', () => { srv.stop(true); party.close(); void shutdownZk().then(() => process.exit(0)); });
      break;
    }
    case 'open': {
      const amount = Number(o.amount ?? 0);
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('the amount must be an integer in minor units');
      accounts.open(need(arg, '<did>') as Did, cur, amount);
      console.log(`account ${arg}: ${accounts.balance(arg as Did, cur)} ${cur}`);
      break;
    }
    case 'accounts': for (const a of accounts.list()) console.log(`${a.holder}  ${a.balance} ${a.currency}`); break;
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('error:', (e as Error).message);
  process.exit(1);
}
