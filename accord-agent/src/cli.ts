// Command line of the agent, for manual checks. The agent's "brain" (AI) is plugged in on top of this framework.
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Agent, type QueryTemplate } from './agent.ts';
import { describeHit } from './format.ts';
import { shutdownZk } from '../../accord-chain/src/index.ts';
import type { Did, Json } from 'accord-core';

const HELP = `accord-agent — a person's agent

Usage: bun run cli <command> [options]    data: --data <folder> or ACCORD_DATA (default ./data)

  init                                          create keys
  info                                          did, passport, indexers
  indexer-add <url> | <did>=<url>               add an indexer by link (and fetch its schemas)
  schemas                                       schemas of all indexers
  search --query <file.json> [--indexer <did>]  search by query template (schema by name); by default — own node list and all indexers

  accreditor-add <did>=<url>                    trusted accreditor: the agent uses it to verify node passports itself
  node-add <url>                                add a node (shop, carrier) to the own list: passport, schemas, journal
  nodes                                         own node list
  node-remove <did>                             remove a node from the own list
  credential-apply --verifier <did>=<url> --claims <file.json>   apply for a person's passport
  credential-wait                               wait for the verifier's decision (the passport arrives by itself)

  deals                                         agreements
  fact <id> <event> [--payload <json>] --chain <url> --chain-id <network>   send a fact to the network (e.g. received or disputed)
  watch --chain <url> --chain-id <network>      deal events in the network as they happen (Ctrl+C to exit)

  bank-set <did>=<url>                          own issuing bank: the bank issues whatever a payment lacks from the account at the moment of the deal (ADR 0102)
  bank-fund <amount> --currency <code> --chain <url> --chain-id <network>  top up the wallet from the bank account
  cash-out <amount> --currency <code> --chain <url> --chain-id <network>   cash out from the wallet to the bank account

  pay <did>=<url> <amount> --currency <code> --chain <url> --chain-id <network>   send money to somebody: their agent says where to, and is told where the note is
  restore --copy <did>=<url> --chain <url> --chain-id <network>            the folder has only the key file: bring the wallet back from its copy
                                                in a storage; if there is none — by reading the whole history of the network (slow)

  With --chain: --light — do not keep the common history of the network (a phone); --copy <did>=<url> — keep an encrypted copy of the wallet in a storage
`;

const { values: o, positionals: [cmd, arg, arg2] } = parseArgs({
  allowPositionals: true,
  options: { data: { type: 'string' }, query: { type: 'string' }, indexer: { type: 'string' }, verifier: { type: 'string' }, claims: { type: 'string' }, payload: { type: 'string' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, currency: { type: 'string' }, light: { type: 'boolean' }, copy: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
const pair = (s: string): [Did, string] => { const i = s.indexOf('='); if (i < 0) throw new Error('expected <did>=<url>'); return [s.slice(0, i) as Did, s.slice(i + 1)]; };
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`missing ${what}`); process.exit(2); } return v; };
const storage = (s: string) => { const [did, url] = pair(s); return { did, url }; };
const network = () => ({ url: need(o.chain, '--chain <network node url>'), chain: need(o['chain-id'], '--chain-id <network name>'), ...(o.light ? { light: true as const } : {}), ...(o.copy ? { copy: storage(o.copy) } : {}) });

try {
  switch (cmd) {
    case 'init': console.log(`agent created: ${(await Agent.init(dir)).did}`); break;
    case 'info': {
      const a = await Agent.open(dir); const c = a.credentialState();
      console.log(`did: ${a.did}\npassport: ${c ? c.status : 'not requested'}`);
      for (const ix of a.indexers()) console.log(`indexer ${ix.did} ${ix.url}: ${ix.schemas.map(s => s.name + ' v' + s.version).join(', ')}`);
      for (const n of a.nodes.list()) console.log(`own node ${n.did} ${n.url}: ${String(n.claims.legal_name ?? n.name)}${n.dropped ? ' — dropped: ' + n.dropped : ''}`);
      break;
    }
    case 'accreditor-add': { const [d, u] = pair(need(arg, '<did>=<url>')); (await Agent.open(dir)).addAccreditor(d, u); console.log('accreditor added'); break; }
    case 'node-add': {
      const a = await Agent.open(dir);
      const n = await a.nodes.add(need(arg, '<url>'));
      a.close();
      console.log(`added: ${String(n.claims.legal_name ?? n.name)} (${n.did}), passport valid until ${n.credential.expires_at}`);
      process.exit(0);
    }
    case 'nodes': for (const n of (await Agent.open(dir)).nodes.list()) console.log(`${n.did}  ${n.url}  ${String(n.claims.legal_name ?? n.name)}${n.dropped ? '  DROPPED: ' + n.dropped : ''}`); break;
    case 'node-remove': (await Agent.open(dir)).nodes.remove(need(arg, '<did>') as Did); console.log('removed'); break;
    case 'indexer-add': { const v = need(arg, '<url>'); const e = v.startsWith('did:') ? await (await Agent.open(dir)).addIndexer(...pair(v)) : await (await Agent.open(dir)).addIndexer(v); console.log(`added, schemas: ${e.schemas.map(s => s.name).join(', ')}`); break; }
    case 'schemas': for (const ix of (await Agent.open(dir)).indexers()) for (const s of ix.schemas) console.log(`${ix.did.slice(0, 24)}…  ${s.name} v${s.version}  [${Object.keys(s.body.record_types).join(', ')}]`); break;
    case 'search': {
      const a = await Agent.open(dir);
      const t = JSON.parse(readFileSync(need(o.query, '--query'), 'utf8')) as QueryTemplate;
      let outcomes, hits;
      if (o.indexer) {
        const b = a.bind(o.indexer as Did, t);
        if (!b) throw new Error('the indexer has no such schema');
        const r = await a.searchAllPages(o.indexer as Did, b.query, b.schema);
        outcomes = [r]; hits = r.hits;
      } else { await a.nodes.start(); ({ outcomes, hits } = await a.searchEverywhere(t)); a.close(); }
      if (o.json) { console.log(JSON.stringify(hits.map(h => ({ indexer: h.indexer, author: h.author, id: h.id, variants: h.variants, distance_m: h.distance_m, body: h.record.body })), null, 2)); break; }
      for (const out of outcomes) console.log(`${out.own ? 'own list' : 'indexer ' + out.indexer.slice(0, 24) + '…'}: found ${out.total}${out.errors.length ? ', RESPONSE FAILED VERIFICATION: ' + out.errors.join('; ') : ''}`);
      for (const r of Agent.compare(outcomes)) console.log(`  ! ${r.indexer.slice(0, 24)}… did not show ${r.missing.length} records that others showed`);
      hits.forEach((h, i) => console.log(`${i + 1}. ${describeHit(h)}`));
      break;
    }
    case 'credential-apply': { const [d, u] = pair(need(o.verifier, '--verifier')); const s = await (await Agent.open(dir)).applyCredential(d, u, JSON.parse(readFileSync(need(o.claims, '--claims'), 'utf8')) as Record<string, Json>); console.log(`application submitted: ${s.application_id}`); break; }
    case 'credential-wait': console.log("waiting for the verifier's decision…"); console.log(`status: ${(await (await Agent.open(dir)).awaitCredential()).status}`); break;
    case 'deals': for (const d of (await Agent.open(dir)).deals.agreements()) console.log(`${d.id}  ${d.agreement.offer.profile}  parties: ${Object.keys(d.agreement.offer.roles).join(', ')}`); break;
    case 'fact': {
      const a = await Agent.open(dir);
      await a.connectChain(network());
      const r = await a.deals.fact(need(arg, 'id') as never, need(arg2, 'event'), o.payload ? JSON.parse(o.payload) as Record<string, Json> : {});
      a.disconnectChain();
      console.log(r.ok ? `fact in block ${r.height}` : `rejected: ${r.error}`);
      break;
    }
    case 'watch': {
      const a = await Agent.open(dir);
      await a.connectChain(network());
      a.deals.watch(e => {
        const what = e.kind === 'fact' ? `fact "${String((e.change.fact as { event?: string } | null)?.event)}"` : e.kind === 'line' ? `line: ${e.line?.opening?.cap ?? '?'}` : e.kind;
        console.log(`${new Date().toISOString()}  ${e.escrow}  ${what}`);
      });
      console.log('watching deals…');
      break;
    }
    case 'pay': {
      const a = await Agent.open(dir), [did, url] = pair(need(arg, '<did>=<url>')), amount = Number(need(arg2, '<amount>'));
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('the amount must be a positive integer in minor units');
      await a.connectChain(network());
      try {
        await a.paid.pay({ did, url }, amount, need(o.currency, '--currency <code>'));
        console.log(a.paid.untold().length ? 'paid; the recipient could not be told yet: this is repeated whenever the agent is running' : 'paid, the recipient has been told');
      } finally { a.disconnectChain(); await shutdownZk(); }
      break;
    }
    case 'restore': {
      const found = await Agent.restore(dir, storage(need(o.copy, '--copy <did>=<url>'))), a = await Agent.open(dir);
      await a.connectChain(network());
      try {
        if (!found) { console.log('the storage has no copy: reading the history of the network…'); await a.party!.restore(); }
        console.log(`in the wallet: ${Object.entries(a.party!.wallet.balances()).map(([c, v]) => `${v} ${c}`).join(', ') || 'nothing'}`);
        await a.walletCopy?.saved();
      } finally { a.disconnectChain(); await shutdownZk(); }
      break;
    }
    case 'bank-set': { const [d, u] = pair(need(arg, '<did>=<url>')); (await Agent.open(dir)).setBankAccount({ did: d, url: u }); console.log('bank set: payments from the account, payouts to the account'); break; }
    case 'bank-fund': case 'cash-out': {
      const a = await Agent.open(dir), amount = Number(need(arg, '<amount>')), cur = need(o.currency, '--currency <code>');
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('the amount must be a positive integer in minor units');
      await a.connectChain(network());
      try {
        if (cmd === 'bank-fund') console.log(`wallet topped up from the account: ${(await a.fundFromBank(amount, cur)).tx}`);
        else { const r = await a.cashOut(amount, cur); console.log(`credited to the account: ${r.amount} ${r.currency}`); }
        console.log(`in the wallet: ${a.party!.wallet.balance(cur)} ${cur}`);
      } finally { a.disconnectChain(); await shutdownZk(); }   // the prover keeps the process alive
      break;
    }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('error:', (e as Error).message);
  process.exit(1);
}
