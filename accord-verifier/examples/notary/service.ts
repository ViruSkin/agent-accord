// 'Notary' service: applications wait for the operator (bun run cli approve <id> --data …).
import { parseArgs } from 'node:util';
import { Verifier, startServer } from '../../src/index.ts';
import { notaryPolicy } from './policy.ts';

const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' } } });
const v = await Verifier.open(o.data ?? 'data/notary', notaryPolicy);
const s = startServer(v, Number(o.port ?? 7200), o.host ?? '127.0.0.1');
console.log(`verifier ${v.did} ("${notaryPolicy.name}") is listening on http://${s.hostname}:${s.port}`);
