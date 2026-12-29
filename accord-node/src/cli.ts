// Node command line (shared by all organizations).
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { Node } from './node.ts';
import { startServer } from './server.ts';
import { answerThrough } from './claims.ts';
import { meetingFromQr, type Did, type Json } from 'accord-core';

const HELP = `accord-node — an Accord organization node

Usage: bun run cli <command> [options]    data: --data <folder> or ACCORD_DATA (default ./data)

  init [--public-url http://127.0.0.1:7400]   create keys and a journal
  info                                         did, passport, indexers, records
  serve [--port 7400] [--host 127.0.0.1]       serve the journal (accord.log.get)

  credential-apply --verifier <did>=<url> --claims <file.json> [--kind vehicle]   apply for an organization (or car) passport
  credential-wait                              wait for the verifier's decision (the passport arrives by itself)

  schemas --indexer <did>=<url>                get and remember the indexer's schemas
  publish --indexer <did> --schema <name|id> --type <type> --file <body.json>   publish a record by a schema
  register --indexer <did> [--disclose organization,legal_name]   register with an indexer
                                               (after that the indexer gets new records itself by subscription)
  log                                          the journal
  keys rotate [--next <file>] [--after <file>] [--leaked]   change keys (same did): the rotation record goes to the journal;
                                               when connected to the network — an announcement to the network (keys.rotate)

  deals                                        the node's agreements
  review <agreement-id> --role <role> --rating 1..5 --text <text>   review of a party of a closed deal
  address <url>                                a new address of the node: takes effect when the service is started again (indexers and arbiters are told)
  claims                                       claims against us after closed deals: who, how much, answer before when, how it ended
  claim <claim-id>                             the whole claim: what the other side says, the deal, the arbiter
  claim-answer <claim-id> --text <text> [--deposit] [--node http://127.0.0.1:7400]   answer the arbiter through the running service;
                                               --deposit — secure the claimed sum and the arbiter's fee: what is not ruled away comes back
  chain --url <network node url> --id <network name>   connect to the Accord network (remembered)
  fact <agreement-id> <event> [--payload <json>] [--role <role>] [--meeting <meeting code>]   fulfillment fact to the network;
                                    --meeting — a ready meeting proof as a string (debugging; plans with near will not accept it — ADR 0026)
                                               (the node gets deal events itself: serve prints them;
                                               the node makes deposits and claims its payouts itself)
`;

const { values: o, positionals: [cmd, a1, a2] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, node: { type: 'string' }, deposit: { type: 'boolean' }, port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' }, next: { type: 'string' }, after: { type: 'string' }, leaked: { type: 'boolean' }, 
    verifier: { type: 'string' }, claims: { type: 'string' }, kind: { type: 'string' }, indexer: { type: 'string' }, schema: { type: 'string' },
    type: { type: 'string' }, file: { type: 'string' }, url: { type: 'string' }, id: { type: 'string' }, disclose: { type: 'string' }, role: { type: 'string' }, payload: { type: 'string' }, meeting: { type: 'string' }, rating: { type: 'string' }, text: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`${what} is required`); process.exit(2); } return v; };
const pair = (s: string): [Did, string] => { const i = s.indexOf('='); if (i < 0) throw new Error('expected <did>=<url>'); return [s.slice(0, i) as Did, s.slice(i + 1)]; };
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Json;

try {
  switch (cmd) {
    case 'keys': {
      if (a1 !== 'rotate') throw new Error('keys rotate [--next <file>] [--after <file>] [--leaked]  (--leaked: the current secret may be stolen)');
      const n = await Node.open(dir), ch = n.config().chain;
      if (ch) await n.connectChain(ch);
      const r = await n.rotateKeys({ ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}), ...(o.leaked ? { leaked: true } : {}) });
      console.log(`keys rotated: key set ${r.rotation.n}, same did (${n.did}). Move the new next-key secret off this machine.`);
      process.exit(0);
    }
    case 'init': { const n = await Node.init(dir, { public_url: o['public-url'] ?? null }); console.log(`node created ${n.did}`); break; }
    case 'info': {
      const n = await Node.open(dir); const c = n.credentialState(); const h = await n.log.head();
      console.log(`did: ${n.did}\npublic_url: ${n.config().public_url ?? '—'}\npassport: ${c ? c.status + (c.credential ? ', until ' + c.credential.expires_at : '') : 'not requested'}\nrecords: ${h ? h.seq + 1 : 0}`);
      for (const ix of n.indexers()) console.log(`indexer ${ix.did} (${ix.url}): schemas ${ix.schemas.map(s => s.name + ' v' + s.version).join(', ')}; ${ix.registered_at ? 'registered, read up to seq ' + ix.last_receipt?.seq : 'not registered'}`);
      break;
    }
    case 'address': { const n = await Node.open(dir), u = new URL(need(a1, 'url')); if (!/^https?:$/.test(u.protocol)) throw new Error('an http(s) address is required'); n.setConfig({ public_url: u.href.replace(/\/$/, '') }); console.log('address saved: restart the service'); break; }
    case 'chain': { const n = await Node.open(dir); n.setConfig({ chain: { url: need(o.url, '--url'), chain: need(o.id, '--id') } }); console.log('network saved'); break; }
    case 'serve': {
      const n = await Node.open(dir);
      const c = n.config().chain;
      if (c) await n.connectChain(c);
      const s = startServer(n, Number(o.port ?? 7400), o.host ?? '127.0.0.1');
      n.onEscrow(e => console.log(`${new Date().toISOString()}  ${e.escrow}  ${e.kind === 'fact' ? 'fact "' + String((e.change.fact as { event?: string } | null)?.event) + '"' : e.kind}`));
      console.log(`node ${n.did} listening on http://${s.hostname}:${s.port}`);
      break;
    }
    case 'credential-apply': {
      const [did, url] = pair(need(o.verifier, '--verifier <did>=<url>'));
      const s = await (await Node.open(dir)).applyCredential(did, url, json(need(o.claims, '--claims')) as Record<string, Json>, o.kind === 'vehicle' || o.kind === 'person' ? o.kind : 'organization');
      console.log(`application submitted: ${s.application_id} (${s.status}). Wait for the decision: credential-wait`);
      break;
    }
    case 'passport-bind': {
      // bind the organization passport to the account in the network: operations count towards the organization's limit
      const n = await Node.open(dir); const c = n.config().chain; if (!c) throw new Error('the node is not connected to the network — run chain first');
      await n.connectChain(c); const r = await n.bindPassport(); console.log(r.ok ? 'passport bound in the network' : `refused: ${r.error}`); process.exit(r.ok ? 0 : 1);
    }
    case 'credential-wait': { console.log('waiting for the verifier\'s decision…'); const s = await (await Node.open(dir)).awaitCredential(); console.log(`status: ${s.status}${s.credential ? ', passport ' + s.credential.id + ' until ' + s.credential.expires_at : ''}`); break; }
    case 'schemas': {
      const [did, url] = pair(need(o.indexer, '--indexer <did>=<url>'));
      for (const s of (await (await Node.open(dir)).fetchSchemas(did, url)).schemas) console.log(`${s.name} v${s.version}: ${s.id}  [${Object.keys(s.body.record_types).join(', ')}]`);
      break;
    }
    case 'publish': {
      const r = await (await Node.open(dir)).publish(need(o.indexer, '--indexer') as Did, need(o.schema, '--schema'), need(o.type, '--type'), json(need(o.file, '--file')));
      console.log(`published: #${r.seq} ${r.type}`);
      break;
    }
    case 'register': {
      const n = await Node.open(dir);
      const r = await n.register(need(o.indexer, '--indexer') as Did, (o.disclose ?? 'organization').split(','));
      n.stopIndexers();   // a one-off command: the receipt subscription is kept by the node service, not the command line
      console.log(`registered: read up to seq ${r.seq}, accepted ${r.accepted.length}, rejected ${r.rejected.length}`);
      for (const x of r.rejected) console.log(`  rejected ${x.id}: ${x.errors.join('; ')}`);
      break;
    }
    case 'log': { for (const r of await (await Node.open(dir)).log.list()) console.log(`#${r.seq}  ${r.created_at}  ${r.type}  ${JSON.stringify(r.body).slice(0, 160)}`); break; }
    case 'review': { const r = await (await Node.open(dir)).review({ agreement: need(a1, 'agreement id'), role: need(o.role, '--role'), rating: Number(need(o.rating, '--rating')), text: o.text ?? '' }); console.log(`review recorded: #${r.seq}`); process.exit(0); }
    case 'deals': for (const d of (await Node.open(dir)).deals().deals()) console.log(`${d.id}  ${d.status}  roles: ${Object.entries(d.agreement.offer.roles).map(([r, x]) => r + (x === d.agreement.offer.author ? '*' : '')).join(', ')}  ${d.updated_at}`); break;
    case 'claims': {
      const n = await Node.open(dir), order = { to_answer: 0, late: 0, answered: 1, won: 2, lost: 2, unpaid: 2, expired: 2 };
      for (const { c, s } of n.claims.list().map(c => ({ c, s: n.claims.state(c) })).sort((x, y) => order[x.s] - order[y.s] || Date.parse(x.c.answer_until) - Date.parse(y.c.answer_until)))
        console.log(`${c.id}  ${s}${s === 'to_answer' ? ` before ${c.answer_until}` : ''}  ${c.ask.amount} ${c.ask.currency}  ${JSON.stringify(c.ask.statement.slice(0, 120))}`);
      break;
    }
    case 'claim': {
      const n = await Node.open(dir), c = n.claims.get(need(a1, 'claim id'));
      if (!c) throw new Error('there is no such claim');
      console.log(JSON.stringify({ ...c, state: n.claims.state(c), deposit_to_secure: c.ask.amount + c.fee, closure: n.closure(c.id), deal: n.deals().deal(c.about)?.agreement.offer }, null, 2));
      break;
    }
    case 'claim-answer': {
      const r = await answerThrough(await Node.open(dir), o.node ?? `http://127.0.0.1:${o.port ?? 7400}`, { claim: need(a1, 'claim id'), text: need(o.text, '--text'), ...(o.deposit ? { deposit: true } : {}) });
      console.log(`the arbiter has our answer; ${r === null ? 'no deposit: if we lose, everybody will see that the ruling is not paid' : `deposit ${r}`}`);
      break;
    }
    case 'fact': {
      const n = await Node.open(dir);
      const c = n.config().chain;
      if (!c) throw new Error('the node is not connected to the network: chain --url … --id …');
      await n.connectChain(c);
      const data = { ...(o.payload ? JSON.parse(o.payload) as Record<string, Json> : {}), ...(o.meeting ? { cosign: meetingFromQr(o.meeting) as unknown as Json } : {}) };
      const r = await n.fact(need(a1, 'agreement id') as never, need(a2, 'event'), data, o.role);
      n.stopWatching();
      console.log(r.ok ? `fact in block ${r.height}` : `refused: ${r.error}`);
      break;
    }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('error:', (e as Error).message);
  process.exit(1);
}
