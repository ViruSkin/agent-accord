// Пример: реестр для сферы «сбор средств» (ADR 0089). Участники — паспорт человека с якорем (сфера fund);
// организаторы сборов — организации (legal_name). Номера документов в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function fundRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр организаторов сборов и участников',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name! };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('fund', d.country, d.number) };
    },
  };
}
