// Example: a verifier of organizations against a registry. No operator is needed: the registration number and
// name are checked against the registry at the moment of application — a match means a passport at once; otherwise a refusal with a reason.
// This verifier does not check people. The registry here is a file; a real one would query a registry.
import { readFileSync } from 'node:fs';
import type { VerifierPolicy } from '../../src/index.ts';

interface Entry { reg_number: string; legal_name: string }

export function registryPolicy(registryFile: string): VerifierPolicy {
  const load = () => (JSON.parse(readFileSync(registryFile, 'utf8')) as { entries: Entry[] }).entries;
  return {
    name: 'Organization check against a registry',
    kinds: ['organization'],
    check(a) {
      const reg = a.claims.reg_number, name = a.claims.legal_name;
      if (typeof reg !== 'string' || typeof name !== 'string') return { reject: 'required: reg_number and legal_name' };
      const e = load().find(x => x.reg_number === reg);
      if (!e) return { reject: 'the number is not in the registry' };
      if (e.legal_name !== name) return { reject: 'the name does not match the registry' };
      return { approve: true, days: 90 };
    },
  };
}
