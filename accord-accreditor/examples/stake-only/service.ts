// Service of the accreditor of arbiters by stake: the decision is made at the moment of application.
import { parseArgs } from 'node:util';
import { Accreditor, startServer } from '../../src/index.ts';
import { stakeOnlyPolicy } from './policy.ts';

const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' } } });
const acc = await Accreditor.open(o.data ?? 'data/stake-only', stakeOnlyPolicy);
const s = startServer(acc, Number(o.port ?? 7101), o.host ?? '127.0.0.1');
console.log(`accreditor ${acc.did} ("${stakeOnlyPolicy.name}") is listening on http://${s.hostname}:${s.port}`);
