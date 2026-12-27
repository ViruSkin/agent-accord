// Пример: реестр для найма (ADR 0040). Люди — паспорт человека с якорем (сфера hire); организации — по названию, а вузы
// и советы по лицензиям — с правом выдавать дипломы (education) и лицензии (licensing). Только их подпись работодатель
// принимает: диплом «от фабрики дипломов» без права не пройдёт. Номера документов в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function hireRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр людей, вузов и советов по лицензиям',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.education === true ? { education: true } : {}), ...(c.licensing === true ? { licensing: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('hire', d.country, d.number) };
    },
  };
}
