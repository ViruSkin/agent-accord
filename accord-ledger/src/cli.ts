// Command line for the operator of the ledger simulator.
import { parseArgs } from 'node:util';
import { Ledger } from './ledger.ts';
import { startServer } from './server.ts';
import type { Did, HashId } from 'accord-core';

const HELP = `accord-ledger — a simulator of the Accord settlement network (concept: the money is not real)

Usage: bun run cli <command> [options]    data: --data <folder> or ACCORD_DATA (default ./data)

  init                                  create the ledger's keys
  info                                  did, number of accounts and escrows
  serve [--port 7600] [--host 127.0.0.1]   deadlines are triggered by a one-shot trigger at the deadline
  mint <did> <amount> [--currency RUB]  issue funds to an account (in minimal units)
  balance <did>                         account balances
  escrows                               all escrows
  show <id>                             an escrow in detail
`;

const { values: o, positionals: [cmd, a1, a2] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, currency: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';

try {
  switch (cmd) {
    case 'init': console.log(`ledger created ${(await Ledger.init(dir)).did}`); break;
    case 'info': { const l = await Ledger.open(dir); console.log(`did: ${l.did}\naccounts: ${Object.keys(l.balances()).length}\nescrows: ${l.escrows().length}`); break; }
    case 'serve': { const l = await Ledger.open(dir); const s = startServer(l, Number(o.port ?? 7600), o.host ?? '127.0.0.1'); console.log(`ledger ${l.did} listening on http://${s.hostname}:${s.port}`); break; }
    case 'mint': { if (!a1 || !a2) throw new Error('mint <did> <amount>'); const l = await Ledger.open(dir); l.mint(a1 as Did, Number(a2), o.currency ?? 'RUB'); console.log(`balance: ${l.balance(a1 as Did, o.currency ?? 'RUB')}`); break; }
    case 'balance': { if (!a1) throw new Error('balance <did>'); console.log(JSON.stringify((await Ledger.open(dir)).balances()[a1] ?? {})); break; }
    case 'escrows': for (const e of (await Ledger.open(dir)).escrows()) console.log(`${e.id}  ${e.state.padEnd(8)}  ${e.locked} ${e.plan.currency}  facts: ${e.facts.length}`); break;
    case 'show': { if (!a1) throw new Error('show <id>'); const l = await Ledger.open(dir); const e = l.escrow(a1 as HashId); if (!e) throw new Error('no such escrow'); console.log(JSON.stringify(l.view(e), null, 2)); break; }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
