// Пример: реестр для сферы «обмен валют» (ADR 0087). Клиенты — паспорт человека с якорем (сфера exchange);
// обменники — организации с признаком fx_license (лицензия на обмен валют): только с ним агент клиента меняет.
// Номера документов в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function fxRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр обменников и клиентов',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.fx_license === true ? { fx_license: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('exchange', d.country, d.number) };
    },
  };
}
