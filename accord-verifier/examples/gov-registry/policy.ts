// Пример: государственный реестр (ADR 0039). Граждане — паспорт человека с якорем (сфера gov); ведомства — организации
// с утверждением agency (какое это ведомство): только его подпись под справкой или разрешением другие ведомства и
// проверяющие принимают как подпись государства. Номера документов в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';
/** Ведомства, которые реестр подтверждает (пример). */
const AGENCIES = ['business', 'fire', 'health', 'land', 'police', 'tax', 'court'];

export function govRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Государственный реестр граждан и ведомств',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') {
        if (typeof c.legal_name !== 'string') return { reject: 'нужно legal_name' };
        if (c.agency !== undefined && !AGENCIES.includes(String(c.agency))) return { reject: `ведомство: ${AGENCIES.join(', ')}` };
        return { approve: true, days: 365 };
      }
      return { reject: 'реестр проверяет граждан и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(typeof c.agency === 'string' ? { agency: c.agency } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('gov', d.country, d.number) };
    },
  };
}
