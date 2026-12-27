// Пример: реестр для сферы «гостиницы» (ADR 0077). Гости и хозяева-частники — паспорт человека с якорем (сфера
// stay); гостиницы — организации, признак lodging_license (лицензия на размещение гостей) — по заявке; реестр
// недвижимости — организация с признаком title_registry: только его подпись под документом о собственности агент
// гостя принимает как право частника принимать гостей. Номера документов в паспорт не попадают.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function stayRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр гостей, гостиниц и реестров недвижимости',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.lodging_license === true ? { lodging_license: true } : {}), ...(c.title_registry === true ? { title_registry: true } : {}) };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('stay', d.country, d.number) };
    },
  };
}
