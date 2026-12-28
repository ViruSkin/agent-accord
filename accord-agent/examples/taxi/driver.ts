// A taxi driver with their own agent: a passport with a permit from the taxi registry, a pre-shift medical check, a shift for a car.
// A shift is a statement signed by the driver; the car attaches it to its quotes (profile taxi/v0, ADR 0012).
//   bun examples/taxi/driver.ts init     --data data/driver
//   bun examples/taxi/driver.ts license  --data data/driver --registry <did>=<url> --document RU:7700000001 --license "77 00 000001"
//   bun examples/taxi/driver.ts medical  --data data/driver --medical <did>=<url>
//   bun examples/taxi/driver.ts shift    --data data/driver --car <car did> --hours 8 --out <car folder>/shift.json
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpChannel, applyForCredential, awaitCredential, selectDisclosures, type Did, type Json } from 'accord-core';
import { Agent } from '../../src/agent.ts';
import { signShift, type BundleT } from './profile.ts';

const { values: o, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, registry: { type: 'string' }, medical: { type: 'string' }, document: { type: 'string' }, license: { type: 'string' }, name: { type: 'string' },
  car: { type: 'string' }, hours: { type: 'string' }, out: { type: 'string' } } });
const dir = o.data ?? 'data/driver';
const pair = (s: string | undefined, what: string): [Did, string] => { if (!s?.includes('=')) { console.error(`missing ${what}`); process.exit(2); } return [s.slice(0, s.indexOf('=')) as Did, s.slice(s.indexOf('=') + 1)]; };

/** A passport from a verifier: the decision arrives by itself (by subscription). Kept by the driver, permissions 0600. */
async function obtain(v: [Did, string], claims: Record<string, Json>, file: string) {
  const a = await Agent.open(dir);
  const app = await applyForCredential(new HttpChannel(v[1]), a.keys, v[0], { kind: 'person', claims });
  const done = app.credential ? app : await awaitCredential(v[1], a.keys, v[0], app.id);
  if (!done.credential || !done.disclosures) throw new Error(`not issued: ${done.reason ?? done.status}`);
  writeFileSync(join(dir, file), JSON.stringify({ credential: done.credential, disclosures: done.disclosures }, null, 2) + '\n', { mode: 0o600 });
  return done.credential;
}

try {
  if (cmd === 'init') console.log(`driver ${(await Agent.init(dir)).did}`);
  else if (cmd === 'license') {
    const [country, number] = (o.document ?? '').split(':');
    if (!country || !number || !o.license) throw new Error('--document COUNTRY:NUMBER and --license are required');
    const c = await obtain(pair(o.registry, '--registry <did>=<url>'), { name: o.name ?? 'Driver', document: { country, number }, driver_license: o.license }, 'license.json');
    console.log(`taxi permit received, passport valid until ${c.expires_at}`);
  } else if (cmd === 'medical') {
    const c = await obtain(pair(o.medical, '--medical <did>=<url>'), { medical_ok: true }, 'medical.json');
    console.log(`medical check passed, valid until ${c.expires_at}`);
  } else if (cmd === 'shift') {
    if (!o.car || !o.out) throw new Error('--car <car did> and --out <file> are required');
    const a = await Agent.open(dir);
    const read = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as BundleT;
    const lic = read('license.json'), med = read('medical.json');
    const until = Math.min(Date.now() + Number(o.hours ?? 8) * 3600_000, Date.parse(med.credential.expires_at));
    const s = signShift(a.keys, { car: o.car as Did, from: new Date(Date.now() - 60_000), until: new Date(until), credentials: [
      { credential: lic.credential, disclosures: selectDisclosures(lic.disclosures, ['taxi_driver', 'anchor', 'human']) },
      { credential: med.credential, disclosures: selectDisclosures(med.disclosures, ['medical_ok']) }] });
    writeFileSync(o.out, JSON.stringify(s, null, 2) + '\n');
    console.log(`shift for the car until ${s.until}`);
  } else { console.log('commands: init | license | medical | shift'); if (cmd) process.exit(2); }
} catch (e) { console.error('error:', (e as Error).message); process.exit(1); }
process.exit(0);
