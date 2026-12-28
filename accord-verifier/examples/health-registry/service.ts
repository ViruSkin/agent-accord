// Medical license registry service: applications are decided at once by the example's rules.
// bun examples/health-registry/service.ts --data data/health-registry --port 7240
import { parseArgs } from 'node:util';
import { Verifier, startServer } from '../../src/index.ts';
import { healthRegistryPolicy } from './policy.ts';

const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' } } });
const policy = healthRegistryPolicy();
const v = await Verifier.open(o.data ?? 'data/health-registry', policy);
const s = startServer(v, Number(o.port ?? 7240), o.host ?? '127.0.0.1');
console.log(`verifier ${v.did} ("${policy.name}") is listening on http://${s.hostname}:${s.port}`);
