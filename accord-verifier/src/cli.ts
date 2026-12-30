// Verifier operator command line.
import { parseArgs } from 'node:util';
import { HttpChannel, rotateParticipantKeys, type CredentialKind, type Did } from 'accord-core';
import { ChainClient } from '../../accord-chain/src/index.ts';
import { Verifier } from './verifier.ts';
import { startServer } from './server.ts';

const HELP = `accord-verifier — Accord verifier: checks people and organizations, issues passports

Usage: bun run cli <command> [options]    data: --data <folder> or ACCORD_DATA (default ./data)

  init                                   create keys and an empty revocation log
  info                                   did, accreditation, number of issued and revoked passports
  serve [--port 7200] [--host 127.0.0.1] accept messages (POST /accord/v0/messages)

  apply-accreditation --accreditor <did> --url <http://…> --name <name> [--public-url <address of this verifier>]
                      [--kinds person,organization] [--contact …]
                      [--chain-url <node url> --chain-id <name>]   if the accreditor requires a stake: it is locked on its terms
  accreditation-wait                     wait for the accreditor's decision (it arrives by itself)

  applications [--all]                   passport applications
  show <id>                              the whole application: what the applicant reported about themselves
  approve <id> [--days N]                issue a passport (ordinary — 30 days, audience-bound — 1 day, at most 7);
                                         the applicant receives it at once
  reject <id> --reason <text>
  issued                                 issued passports (without claim values)
  revoke <passport-id> --reason <text>  revoke: a record in the public revocation log
  log                                    revocation log
  keys rotate [--next <file>] [--after <file>] [--leaked]   rotate the keys (same did): the rotation record goes into the journal;
                                         passports issued before the rotation stay valid
`;

const { values: o, positionals: [cmd, arg] } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, all: { type: 'boolean' }, days: { type: 'string' }, next: { type: 'string' }, after: { type: 'string' }, leaked: { type: 'boolean' }, 
    'chain-url': { type: 'string' }, 'chain-id': { type: 'string' }, reason: { type: 'string' }, accreditor: { type: 'string' }, url: { type: 'string' }, name: { type: 'string' }, kinds: { type: 'string' },
    contact: { type: 'string' }, 'public-url': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const dir = o.data ?? process.env.ACCORD_DATA ?? 'data';
const need = (v: string | undefined, what: string): string => { if (!v) { console.error(`required: ${what}`); process.exit(2); } return v; };
const open = () => Verifier.open(dir);

try {
  switch (cmd) {
    case 'init': { const v = await Verifier.init(dir); console.log(`verifier created: ${v.did}\ndata: ${dir}`); break; }
    case 'info': {
      const v = await open(); const acc = v.accreditation(); const iss = v.issued();
      console.log(`did: ${v.did}\naccreditation: ${acc ? `${acc.status} by ${acc.accreditor}` : 'not applied for'}\nissued: ${iss.length}, revoked: ${iss.filter(i => i.revoked).length}`);
      break;
    }
    case 'serve': {
      const v = await open(); const s = startServer(v, Number(o.port ?? 7200), o.host ?? '127.0.0.1');
      console.log(`verifier ${v.did} is listening on http://${s.hostname}:${s.port}`);
      break;
    }
    case 'apply-accreditation': {
      const url = need(o.url, '--url');
      const st = await (await open()).applyForAccreditation(new HttpChannel(url), need(o.accreditor, '--accreditor') as Did, url, {
        name: need(o.name, '--name'), ...(o['public-url'] ? { url: o['public-url'] } : {}), kinds: (o.kinds ?? 'person,organization').split(',') as CredentialKind[], ...(o.contact ? { contact: o.contact } : {}),
      }, o['chain-url'] ? async body => {
        const c = await ChainClient.connect(o['chain-url']!, (await open()).keys, need(o['chain-id'], '--chain-id'));
        try { const r = await c.send('stake.lock', body); if (!r.ok) throw new Error(`the stake was not locked: ${r.error}`); return r.id; } finally { c.close(); }
      } : undefined);
      console.log(`application submitted: ${st.application_id}, status ${st.status}`);
      break;
    }
    case 'accreditation-wait': { console.log('waiting for the accreditor\'s decision…'); const st = await (await open()).awaitAccreditation(); console.log(`status: ${st.status}${st.accreditation ? `, record ${st.accreditation}` : ''}`); break; }
    case 'applications': {
      const list = (await open()).applications(o.all);
      if (!list.length) console.log('no applications');
      for (const a of list) console.log(`${a.id}  ${a.status.padEnd(8)}  ${a.kind.padEnd(12)}  ${a.subject}${a.audience ? '  → audience-bound for ' + a.audience : ''}`);
      break;
    }
    case 'show': console.log(JSON.stringify((await open()).application(need(arg, 'id of the application')), null, 2)); break;
    case 'approve': {
      const r = await (await open()).approve(need(arg, 'id of the application'), o.days ? { days: Number(o.days) } : {});
      console.log(`passport issued: ${r.credential.id}, valid until ${r.credential.expires_at}; the applicant receives it at once`);
      break;
    }
    case 'reject': { await (await open()).reject(need(arg, 'id of the application'), need(o.reason, '--reason')); console.log('rejected'); break; }
    case 'issued': {
      for (const i of (await open()).issued())
        console.log(`${i.id}  ${i.kind.padEnd(12)}  until ${i.expires_at}  ${i.revoked ? 'REVOKED ' + i.revoked.reason : 'valid'}  [${i.claim_names.join(',')}]`);
      break;
    }
    case 'revoke': { await (await open()).revoke(need(arg, 'id of the passport'), need(o.reason, '--reason')); console.log('revoked'); break; }
    case 'keys': {
      if (arg !== 'rotate') throw new Error('keys rotate [--next <file>] [--after <file>] [--leaked]  (--leaked: the current secret may be stolen)');
      const v = await open();
      const r = await rotateParticipantKeys(Verifier.paths(dir).keys, v.keys, v.log, { ...(o.next ? { nextPath: o.next } : {}), ...(o.after ? { afterPath: o.after } : {}), ...(o.leaked ? { leaked: true } : {}) });
      console.log(`keys rotated: set ${r.rotation.n}, same did (${v.did}). New next-key secret — move it off this machine.`);
      break;
    }
    case 'log': { for (const r of await (await open()).log.list()) console.log(`#${r.seq}  ${r.created_at}  ${r.type}  ${JSON.stringify(r.body)}`); break; }
    default: console.log(HELP); if (cmd && !o.help) process.exit(2);
  }
} catch (e) {
  console.error('error:', (e as Error).message);
  process.exit(1);
}
