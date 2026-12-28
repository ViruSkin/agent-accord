// Service of the 'state' accreditor: an operator reviews applications (bun run cli approve <id>).
import { parseArgs } from 'node:util';
import { Accreditor, startServer } from '../../src/index.ts';
import { statePolicy } from './policy.ts';

const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' } } });
const acc = await Accreditor.open(o.data ?? 'data/state', statePolicy);
const s = startServer(acc, Number(o.port ?? 7100), o.host ?? '127.0.0.1');
console.log(`accreditor ${acc.did} ("${statePolicy.name}") is listening on http://${s.hostname}:${s.port}`);
