// bun src/cli.ts participant <link> | agent [--port 7900] | explain <file>
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Json } from 'accord-core';
import { checkParticipant } from './participant.ts';
import { startMirror } from './mirror.ts';
import { explain } from './explain.ts';
import { Report } from './report.ts';

const { values: v, positionals: [cmd, arg] } = parseArgs({ allowPositionals: true, options: { quote: { type: 'string' }, search: { type: 'string' }, accreditor: { type: 'string' }, port: { type: 'string', default: '7900' }, json: { type: 'boolean' } } });
const file = (p?: string) => p === undefined ? undefined : JSON.parse(readFileSync(p, 'utf8')) as Json;
if (cmd === 'participant' && arg) {
  let group = '';
  const r = new Report(x => {
    if (v.json) return;
    if (x.group !== group) console.log(`\n${group = x.group}`);
    console.log(`  ${{ pass: '✓', fail: x.level === 'MUST' ? '✗' : '!', skip: '–' }[x.outcome]} ${x.name}${x.outcome === 'pass' ? '' : `   (spec ${x.section})\n      ${x.outcome === 'skip' ? 'not checked: ' : ''}${x.detail}`}`);
  });
  await checkParticipant(arg, r, { quote: file(v.quote), search: file(v.search) as never, ...(v.accreditor ? { accreditor: v.accreditor } : {}) });
  if (v.json) console.log(JSON.stringify({ participant: arg, ok: r.ok, results: r.results }, null, 2));
  else console.log(`\n${r.ok ? 'Conforms' : 'DOES NOT CONFORM'}: ${r.count('pass')} passed, ${r.count('fail', 'MUST')} failed, ${r.count('fail', 'SHOULD')} advisable, ${r.count('skip')} not checked`);
  process.exit(r.ok ? 0 : 1);
} else if (cmd === 'agent') {
  const m = await startMirror({ port: Number(v.port), onVerdict: x => {
    console.log(`\n${x.agent}\n${x.passed ? 'Conforms: every answer was judged right' : 'DOES NOT CONFORM'}`);
    for (const w of x.wrong) console.log(`  ✗ ${w.name}: ${w.problem}   (spec ${w.section})`);
  } });
  console.log(`Let your agent write to ${m.url}\n  1. check.start {}  →  check.cases { cases: [{ id, kind }] }\n  2. for each: check.case { case: id }  →  an answer; check it as you check any other (kind "journal": also the journal in it, whose author is this participant)\n  3. check.verdict { accepted: [ids] }  →  check.result { passed, wrong }\n${m.cases} cases. Stop with Ctrl+C`);
} else if (cmd === 'explain' && arg) {
  const x = explain(file(arg));
  console.log(`${x.kind}: ${x.ok ? 'valid' : 'NOT valid'}`);
  for (const e of x.errors) console.log(`  ✗ ${e}`);
  if (x.id) console.log(`id: ${x.id}`);
  if (x.signed) console.log(`the bytes under the signature:\n${x.signed}`);
  process.exit(x.ok ? 0 : 1);
} else {
  console.error('bun src/cli.ts participant <link> [--quote file] [--search file] [--accreditor link] [--json]\nbun src/cli.ts agent [--port 7900]\nbun src/cli.ts explain <file>');
  process.exit(2);
}
