// Пример: реестр для еды с доставкой (ADR 0038). Кухни — организации с санитарным допуском (food_license) или без;
// курьеры и покупатели — паспорт человека с якорем (сфера food). Номера документов в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function foodRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр кухонь и курьеров',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.food_license === true ? { food_license: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('food', d.country, d.number) };
    },
  };
}
