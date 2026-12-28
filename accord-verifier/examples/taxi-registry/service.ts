// Taxi registry or medical station (--medical) service: applications are decided at once by the example's rules, without an operator.
// bun examples/taxi-registry/service.ts --data data/taxi-registry --port 7210 [--medical --hours 12]
import { parseArgs } from 'node:util';
import { Verifier, startServer } from '../../src/index.ts';
import { taxiRegistryPolicy, medicalPolicy } from './policy.ts';

const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, medical: { type: 'boolean' }, hours: { type: 'string' } } });
const policy = o.medical ? medicalPolicy(Number(o.hours ?? 12)) : taxiRegistryPolicy();
const v = await Verifier.open(o.data ?? 'data/taxi-registry', policy);
const s = startServer(v, Number(o.port ?? 7210), o.host ?? '127.0.0.1');
console.log(`verifier ${v.did} ("${policy.name}") is listening on http://${s.hostname}:${s.port}`);
