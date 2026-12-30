// Arbiter command line.
import { parseArgs } from 'node:util';
import { Arbiter } from './arbiter.ts';
import { startServer } from './server.ts';
import type { Did, HashId } from 'accord-core';

const HELP = `accord-arbiter — Accord arbiter

Usage: bun run cli <command> [options]    data: --data <folder> or ACCORD_DATA (default ./data)

  init [--public-url http://127.0.0.1:7800] [--name <name>] [--bracket 100000:2000 --bracket 1000000:15000 --bracket :80000 --currency RUB]
                                           the tariff is brackets "up to amount:fee" (in minor units; an empty amount —
                                           no limit): one fee for the whole bracket, so it does not reveal the deal amount;
                                           each limit is at least twice the previous one; the loser pays
                                           --answer-hours 72 — how long the sides may answer before a ruling
                                           --appeal-hours 72 — how long a ruling waits for an appeal to another arbiter (0 — rulings are final at once);
                                           --judge-hours 336 — how long you take at most to judge an appeal
  list --indexer <did>=<url> [--profile <profile> …] [--language en …] [--country TH] [--about <text>]
                                           our listing at an indexer that takes arbiters: people find us there
  apply-accreditation --accreditor <did>=<url> --stake <amount> [--currency THB] --name <name>   (the stake is in the Accord Network from the node settings)
                                           a stake in the ledger in favor of the accreditor and an application for accreditation
  accreditation-wait                       wait for the accreditor's decision (it arrives by itself)
  stakes                                   our stake and those we judge, with the open accusations
  stake-answer <stake> --text <text>       answer an accusation against us (public)
  stake-vote <stake> --guilty yes|no       our vote as a judge of this stake
  address <url>                            a new address: takes effect when the service is started again (the accreditor is told)
  serve [--port 7800] [--host 127.0.0.1]
                                           quotes, receiving statements and evidence
  cases                                    cases
  keys rotate [--next <file>] [--after <file>] [--leaked]   rotate the keys (same did): the rotation record goes into the journal
  show <deal-id>                         the whole case and deal: terms, facts, statements, evidence; opened — the terms with
                                           everything sealed for the arbiter or shown to it by the parties
  rule <deal-id> --pay seller=<amount>,carrier=<amount> [--forfeit buyer|seller] [--unpaid] --reason <text>
                                           issue a ruling: amounts in minor units (unspecified ones — 0);
                                           --forfeit — whose deposit to withhold (the loser pays the arbiter);
                                           --unpaid — rule although nobody has deposited the fee;
                                           the rest is returned. The network pays out at once, or when the time for an appeal is over.
`;
const { values: o, positionals: [cmd, arg] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, indexer: { type: 'string' }, profile: { type: 'string', multiple: true }, language: { type: 'string', multiple: true }, country: { type: 'string' }, about: { type: 'string' }, 'answer-hours': { type: 'string' }, 'appeal-hours': { type: 'string' }, 'judge-hours': { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' }, name: { type: 'string' }, next: { type: 'string' }, after: { type: 'string' }, leaked: { type: 'boolean' }, 
  text: { type: 'string' }, guilty: { type: 'string' }, pay: { type: 'string' }, accreditor: { type: 'string' }, ledger: { type: 'string' }, stake: { type: 'string' }, reason: { type: 'string' }, unpaid: { type: 'boolean' }, forfeit: { type: 'string' }, bracket: { type: 'string', multiple: true }, currency: { type: 'string' } } });
/** --bracket 100000:2000 → { upto: 100000, fee: 2000 }; --bracket :80000 → { upto: null, fee: 80000 }. */
const bracket = (s: string) => { const [u, f] = s.split(':'); if (f === undefined || !/^\d+$/.test(f) || (u !== '' && !/^\d+$/.test(u!))) throw new Error(`--bracket <up to amount>:<fee>, got "${s}"`); return { upto: u === '' ? null : Number(u), fee: Number(f) }; };
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
try {
  switch (cmd) {
    case 'init': console.log(`arbiter created: ${(await Arbiter.init(dir, { public_url: o['public-url'] ?? null, ...(o['answer-hours'] ? { answer_ms: Number(o['answer-hours']) * 3_600_000, dispute_answer_ms: Number(o['answer-hours']) * 3_600_000 } : {}), ...(o['appeal-hours'] === '0' ? {} : { appeal: { ms: Number(o['appeal-hours'] ?? 72) * 3_600_000, judge_ms: Number(o['judge-hours'] ?? 336) * 3_600_000 } }), ...(o.name ? { name: o.name } : {}), ...(o.bracket?.length ? { tariff: { currency: o.currency ?? 'RUB', brackets: o.bracket.map(bracket) } } : {}) })).did}`); break;
    case 'apply-accreditation': {
      const pair = (s: string | undefined, what: string) => { if (!s?.includes('=')) throw new Error(what); return { did: s.slice(0, s.indexOf('=')) as never, url: s.slice(s.indexOf('=') + 1) }; };
      const acc = pair(o.accreditor, '--accreditor <did>=<url>');
      const a = await Arbiter.open(dir);
      const c = a.node.config().chain;
      if (!c) throw new Error('the arbiter is not connected to the network: accord-node chain --url … --id …');
      await a.node.connectChain(c);
      const st = await a.applyForAccreditation({ accreditor: acc.did, url: acc.url, stake: Number(o.stake ?? 0), currency: o.currency ?? 'THB', name: o.name ?? 'Arbiter' });
      a.node.stopWatching();
      console.log(`application submitted: ${st.application_id}; stake of ${o.stake} ${o.currency ?? 'THB'} locked (transaction ${st.stake.id})`);
      process.exit(0);
    }
    case 'list': {
      if (!o.indexer?.includes('=')) throw new Error('--indexer <did>=<url>');
      const a = await Arbiter.open(dir), i = o.indexer.indexOf('=');
      await a.list(o.indexer.slice(0, i) as Did, o.indexer.slice(i + 1), { ...(o.profile?.length ? { profiles: o.profile } : {}), ...(o.language?.length ? { languages: o.language } : {}), ...(o.country ? { country: o.country } : {}), ...(o.about ? { about: o.about } : {}) });
      a.node.stopWatching();
      console.log('listed');
      process.exit(0);
    }
    case 'accreditation-wait': { console.log('waiting for the accreditor\'s decision…'); console.log(`decision: ${await (await Arbiter.open(dir)).awaitAccreditation()}`); process.exit(0); }
    case 'address': {
      const u = new URL(arg ?? '');
      if (!/^https?:$/.test(u.protocol)) throw new Error('an http(s) address is required');
      (await Arbiter.open(dir)).node.setConfig({ public_url: u.href.replace(/\/$/, '') });
      console.log('address saved: restart the service');
      break;
    }
    case 'serve': {
      const a = await Arbiter.open(dir);
      const c = a.node.config().chain;
      if (c) await a.node.connectChain(c);
      const s = startServer(a, Number(o.port ?? 7800), o.host ?? '127.0.0.1');
      a.onCase(c => console.log(`${new Date().toISOString()}  case ${c.agreement}: ${c.status}${c.statement ? ' — ' + c.statement : ''}`));
      console.log(`arbiter ${a.did} is listening on http://${s.hostname}:${s.port}`);
      break;
    }
    case 'keys': {
      if (arg !== 'rotate') throw new Error('keys rotate [--next <file>] [--after <file>] [--leaked]  (--leaked: the current secret may be stolen)');
      const n = (await Arbiter.open(dir)).node, ch = n.config().chain;
      if (ch) await n.connectChain(ch);
      const r = await n.rotateKeys({ ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}), ...(o.leaked ? { leaked: true } : {}) });
      console.log(`keys rotated: set ${r.rotation.n}, same did (${n.did}). New next-key secret — move it off this machine.`);
      process.exit(0);
    }
    case 'stakes': case 'stake-answer': case 'stake-vote': {
      const a = await Arbiter.open(dir), c = a.node.config().chain;
      if (!c) throw new Error('the arbiter is not connected to the network: accord-node chain --url … --id …');
      await a.node.connectChain(c);
      if (cmd === 'stake-answer') { if (!arg || !o.text) throw new Error('stake-answer <stake> --text <text>'); await a.answerAccusation(arg, o.text); console.log('answered'); }
      else if (cmd === 'stake-vote') { if (!arg || !/^(yes|no)$/.test(o.guilty ?? '')) throw new Error('stake-vote <stake> --guilty yes|no'); await a.judgeStake(arg, o.guilty === 'yes'); console.log('voted'); }
      else console.log(JSON.stringify(a.stakes(), null, 2));
      a.node.stopWatching();
      process.exit(0);
    }
    case 'cases': for (const c of (await Arbiter.open(dir)).cases()) console.log(`${c.agreement}  ${c.status}  ${c.statement ?? '(no statement)'}  evidence: ${c.evidence.length}`); break;
    case 'show': {
      if (!arg) throw new Error('show <deal-id>');
      const a = await Arbiter.open(dir);
      console.log(JSON.stringify({ case: a.case(arg as HashId), agreement: a.node.deals().deal(arg as HashId)?.agreement.offer, opened: await a.terms(arg as HashId).catch(() => null) }, null, 2));
      break;
    }
    case 'rule': {
      if (!arg || !o.pay || !o.reason) throw new Error('rule <id> --pay seller=…,carrier=… --reason …');
      const amounts = Object.fromEntries(o.pay.split(',').map(kv => { const [k, v] = kv.split('='); return [k!, Number(v)]; }));
      const a = await Arbiter.open(dir);
      const c = a.node.config().chain;
      if (!c) throw new Error('the arbiter is not connected to the network: accord-node chain --url … --id …');
      await a.node.connectChain(c);
      const v = await a.rule(arg as HashId, { amounts, reason: o.reason, ...(o.unpaid ? { unpaid: true } : {}), ...(o.forfeit ? { forfeit: o.forfeit.split(',') } : {}) });
      a.node.stopWatching();
      console.log(`ruling issued (block ${v.height}); the parties will claim their lines themselves`);
      process.exit(0);
    }
    default: console.log(HELP); if (cmd) process.exit(2);
  }
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
