// Пример: реестр для аренды жилья (ADR 0037). Жильцы и хозяева-частники — паспорт человека с якорем (сфера lease);
// организации — по названию; реестр недвижимости — организация с признаком title_registry: только его подпись под
// документом о собственности агент жильца принимает как право сдавать. Номера документов в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function leaseRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр жильцов, хозяев и реестров недвижимости',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.title_registry === true ? { title_registry: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('lease', d.country, d.number) };
    },
  };
}
