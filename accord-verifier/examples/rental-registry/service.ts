// Vehicle registry service: applications are decided at once by the example's rules.
// bun examples/rental-registry/service.ts --data data/rental-registry --port 7230
import { parseArgs } from 'node:util';
import { Verifier, startServer } from '../../src/index.ts';
import { rentalRegistryPolicy } from './policy.ts';

const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' } } });
const policy = rentalRegistryPolicy();
const v = await Verifier.open(o.data ?? 'data/rental-registry', policy);
const s = startServer(v, Number(o.port ?? 7230), o.host ?? '127.0.0.1');
console.log(`verifier ${v.did} ("${policy.name}") is listening on http://${s.hostname}:${s.port}`);
