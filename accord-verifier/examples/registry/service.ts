// Служба проверки организаций по реестру: паспорт выдаётся в момент заявки, без оператора.
import { parseArgs } from 'node:util';
import { Verifier, startServer } from '../../src/index.ts';
import { registryPolicy } from './policy.ts';

const { values: o } = parseArgs({ options: { data: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, registry: { type: 'string' } } });
const policy = registryPolicy(o.registry ?? new URL('./registry.json', import.meta.url).pathname);
const v = await Verifier.open(o.data ?? 'data/registry', policy);
const s = startServer(v, Number(o.port ?? 7201), o.host ?? '127.0.0.1');
console.log(`верификатор ${v.did} («${policy.name}») слушает http://${s.hostname}:${s.port}`);
