// Пример: реестр для сферы «связь» (ADR 0075). Абоненты — паспорт человека с якорем (сфера telecom); операторы —
// организации с признаком telecom_license (лицензия связи): только с ним агент абонента подключается; экстренная
// служба — организация с agency: emergency, только к ней оператор пропускает вызов без договора. Номера документов
// в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function telecomRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр абонентов и операторов связи',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.telecom_license === true ? { telecom_license: true } : {}), ...(c.agency === 'emergency' ? { agency: 'emergency' } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('telecom', d.country, d.number) };
    },
  };
}
