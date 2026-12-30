// Example: a taxi registry (ADR 0012). Checks drivers and cars and issues passports with a reputation anchor:
// for a person — by a document issued once in a lifetime (a tax number, a social insurance number, a national id), for a car — by VIN.
// The accreditor computes the anchor with its sphere key; document numbers do not get into the passport.
// The registry here is a check of fields; a real one checks against state registries.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function taxiRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Taxi registry',
    kinds: ['person', 'vehicle'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'a document is required: { country, number }' };
      if (a.kind === 'vehicle') {
        for (const k of ['vin', 'country', 'plate', 'model', 'color', 'inspection_until']) if (typeof c[k] !== 'string') return { reject: `required field: ${k}` };
        return { approve: true, days: 365 };
      }
      return { reject: 'the taxi registry checks drivers and cars' };
    },
    async derive(kind, c, _now, ctx) {
      if (kind === 'person') {
        const d = c.document as Doc;
        // taxi permit — if a driving license was presented; the numbers themselves do not go into the passport
        return { anchor: await ctx.anchor('taxi', d.country, d.number), anchor_network: await ctx.anchor('network', d.country, d.number), ...(typeof c.driver_license === 'string' ? { taxi_driver: true } : {}) };
      }
      const out: Record<string, Json> = { plate: c.plate!, model: c.model!, color: c.color!, taxi_permit: true, inspection_until: c.inspection_until!,
        anchor: await ctx.anchor('taxi-vehicle', String(c.country), String(c.vin)) };
      if (c.autonomous === true) out.autonomous = true;
      return out;
    },
  };
}

/** Medical station: a short passport for a shift — only 'fit for work', for hours hours. */
export function medicalPolicy(hours = 12): VerifierPolicy {
  return {
    name: 'Medical station: pre-shift check',
    kinds: ['person'],
    check: a => a.claims.medical_ok === true ? { approve: true, days: hours / 24 } : { reject: 'the medical check was not passed' },
    derive: () => ({ medical_ok: true }),
  };
}
