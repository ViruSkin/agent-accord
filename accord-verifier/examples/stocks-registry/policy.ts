// Пример: реестр для сферы «ценные бумаги» (ADR 0093). Инвесторы — паспорт человека с якорем (сфера stocks);
// площадки — организации с признаком venue_license (лицензия организатора торгов): только с ним агент подаёт заявку.
// Номера документов в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function stocksRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр площадок и инвесторов',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.venue_license === true ? { venue_license: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('stocks', d.country, d.number) };
    },
  };
}
