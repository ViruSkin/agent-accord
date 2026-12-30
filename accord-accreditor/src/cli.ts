// Accreditor operator command line.
import { parseArgs } from 'node:util';
import { Accreditor } from './accreditor.ts';
import { startServer } from './server.ts';
import { rotateParticipantKeys, type CredentialKind, type Did } from 'accord-core';

const HELP = `accord-accreditor — Accord accreditor (concept: a single one, in the role of the state)

Usage: bun run cli <command> [options]    data: --data <folder> or ACCORD_DATA (default ./data)

  init                              create keys and an empty journal
  info                              did, number of records
  serve [--port 7100] [--host 127.0.0.1]   accept messages (POST /accord/v0/messages)
  applications [--all]              verifiers' applications (by default — pending ones)
  approve <id> [--days 365] [--kinds person,organization]   approve: an accreditation record goes into the journal
  reject <id> --reason <text>      reject an application
  revoke <did> --reason <text> [--since <RFC 3339>] [--slash]   revoke an accreditation (of a verifier or an arbiter) from a date;
                                    --slash — slash the stake (only one without judges)
  accuse <did> --amount <amount> --to <did of whoever has suffered> --reason <text>   accuse an arbiter or a verifier before the judges of its stake
  arbiters --chain <did of the network>=<node url> --chain-id <name> --min-stake <amount> [--currency THB]   accept applications from arbiters with a stake in the Accord Network
                                    [--verifier-stake <amount>] verifiers need a stake too;
                                    [--judge <did> … --need <votes> --answer-days 14 --decide-days 30 --hold-days 90] whose votes take a stake: without judges you decide alone
  log                               show the journal
  keys rotate [--next <file>] [--after <file>] [--leaked]   rotate the keys (same did): the rotation record goes into the journal
`;

const { values: o, positionals: [cmd, arg] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, all: { type: 'boolean' }, next: { type: 'string' }, after: { type: 'string' }, leaked: { type: 'boolean' }, 
    days: { type: 'string' }, slash: { type: 'boolean' }, chain: { type: 'string' }, 'chain-id': { type: 'string' }, 'min-stake': { type: 'string' }, currency: { type: 'string' }, kinds: { type: 'string' }, reason: { type: 'string' }, amount: { type: 'string' }, to: { type: 'string' }, 'verifier-stake': { type: 'string' }, judge: { type: 'string', multiple: true }, need: { type: 'string' }, 'answer-days': { type: 'string' }, 'decide-days': { type: 'string' }, 'hold-days': { type: 'string' }, since: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`required: ${what}`); process.exit(2); } return v; };

try {
  switch (cmd) {
    case 'init': { const a = await Accreditor.init(dir); console.log(`accreditor created: ${a.did}\ndata: ${dir}`); break; }
    case 'info': { const a = await Accreditor.open(dir); const h = await a.log.head(); console.log(`did: ${a.did}\nrecords: ${h ? h.seq + 1 : 0}`); break; }
    case 'serve': {
      const a = await Accreditor.open(dir);
      const s = startServer(a, Number(o.port ?? 7100), o.host ?? '127.0.0.1');
      console.log(`accreditor ${a.did} is listening on http://${s.hostname}:${s.port}`);
      break;
    }
    case 'applications': {
      const list = (await Accreditor.open(dir)).applications(o.all);
      if (!list.length) console.log('no applications');
      for (const x of list) console.log(`${x.id}  ${x.status.padEnd(8)}  ${(x.role ?? 'verifier').padEnd(8)}  ${x.name}  [${x.kinds.join(',')}]  ${x.verifier}${x.contact ? '  ' + x.contact : ''}`);
      break;
    }
    case 'approve': {
      const a = await Accreditor.open(dir);
      const r = await a.approve(need(arg, 'id of the application'), {
        ...(o.days ? { days: Number(o.days) } : {}),
        ...(o.kinds ? { kinds: o.kinds.split(',') as CredentialKind[] } : {}),
      });
      console.log(`approved: ${r.verifier}\naccreditation record: ${r.accreditation}`);
      break;
    }
    case 'reject': { const r = await (await Accreditor.open(dir)).reject(need(arg, 'id of the application'), need(o.reason, '--reason')); console.log(`rejected: ${r.id}`); break; }
    case 'revoke': {
      const ids = await (await Accreditor.open(dir)).revoke(need(arg, 'did') as Did, need(o.reason, '--reason'), o.since ? new Date(o.since) : undefined, { slash: !!o.slash });
      console.log(`accreditations revoked: ${ids.length}`);
      break;
    }
    case 'accuse': {
      const a = await Accreditor.open(dir), id = await a.accuse(need(arg, 'did') as Did, { amount: Number(need(o.amount, '--amount')), to: need(o.to, '--to') as Did, reason: need(o.reason, '--reason') });
      a.disconnectChain();
      console.log(`accusation ${id}: the accused answers, then the judges vote`);
      break;
    }
    case 'arbiters': {
      const l = need(o.chain, '--chain <did of the network>=<node url>');
      const days = (v: string | undefined, d: number) => Number(v ?? d) * 86_400_000;
      (await Accreditor.open(dir)).setConfig({ ...(o['verifier-stake'] ? { verifier_min_stake: { amount: Number(o['verifier-stake']), currency: o.currency ?? 'THB' } } : {}),
        stake_terms: o.judge?.length ? { judges: o.judge as Did[], need: Number(o.need ?? Math.floor(o.judge.length / 2) + 1), answer_ms: days(o['answer-days'], 14), decide_ms: days(o['decide-days'], 30), hold_ms: days(o['hold-days'], 90) } : null, chain: { did: l.slice(0, l.indexOf('=')) as Did, url: l.slice(l.indexOf('=') + 1), chain: need(o['chain-id'], '--chain-id') }, arbiter_min_stake: { amount: Number(need(o['min-stake'], '--min-stake')), currency: o.currency ?? 'THB' } });
      console.log('saved');
      break;
    }
    case 'keys': {
      if (arg !== 'rotate') throw new Error('keys rotate [--next <file>] [--after <file>] [--leaked]  (--leaked: the current secret may be stolen)');
      const a = await Accreditor.open(dir);
      const r = await rotateParticipantKeys(Accreditor.paths(dir).keys, a.keys, a.log, { ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}), ...(o.leaked ? { leaked: true } : {}) });
      console.log(`keys rotated: set ${r.rotation.n}, same did (${a.did}). New next-key secret — move it off this machine.`);
      break;
    }
    case 'log': { for (const r of await (await Accreditor.open(dir)).log.list()) console.log(`#${r.seq}  ${r.created_at}  ${r.type}  ${JSON.stringify(r.body)}`); break; }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('error:', (e as Error).message);
  process.exit(1);
}
