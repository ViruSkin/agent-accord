// Example: a device maker as a verifier (device passport, kind: device). The device key is created in its
// secure module at manufacture and never leaves it; the maker issues a passport to this key: maker, model,
// serial number. From the passport the device shows only what it wants (usually maker and model). If the key is stolen or
// compromised, the maker revokes the passport, and capture proofs from this device are no longer trusted.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

export function deviceMakerPolicy(maker: string): VerifierPolicy {
  return {
    name: `Device maker "${maker}"`,
    kinds: ['device'],
    check(a) {
      if (a.kind !== 'device') return { reject: 'the maker issues passports only to its own devices' };
      for (const k of ['model', 'serial']) if (typeof a.claims[k] !== 'string') return { reject: `required field: ${k}` };
      return { approve: true, days: 3650 };
    },
    derive(_kind, c): Record<string, Json> { return { maker, model: c.model!, serial: c.serial! }; },
  };
}
