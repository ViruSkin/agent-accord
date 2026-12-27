// Пример: реестр транспорта для аренды (ADR 0013). Арендаторы — паспорт человека с категориями прав и якорем
// (сфера rental); единицы транспорта — паспорт vehicle на ключ самой единицы с её владельцем (keeper) и якорем по VIN.
// Номера документов в паспорт не попадают: якорь вычисляет аккредитор.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function rentalRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр транспорта и водителей',
    kinds: ['person', 'organization', 'vehicle'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      if (a.kind === 'vehicle') {
        for (const k of ['vin', 'country', 'plate', 'model', 'category', 'inspection_until', 'keeper']) if (typeof c[k] !== 'string') return { reject: `нужно поле ${k}` };
        if (c.category !== 'A' && c.category !== 'B') return { reject: 'категория: A или B' };
        return { approve: true, days: 365 };
      }
      return { reject: 'реестр проверяет людей, прокаты и транспорт' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      // орган, выписывающий штрафы (ADR 0043): только его подпись арендатор примет под штрафом
      if (kind === 'organization') return { legal_name: c.legal_name!, ...(c.traffic_authority === true ? { traffic_authority: true } : {}) };
      if (kind === 'person') {
        const d = c.document as Doc;
        const cats = Array.isArray(c.licenses) ? (c.licenses as Json[]).filter((x): x is string => typeof x === 'string') : [];
        return { anchor: await ctx.anchor('rental', d.country, d.number), ...(cats.includes('A') ? { license_a: true } : {}), ...(cats.includes('B') ? { license_b: true } : {}) };
      }
      return { plate: c.plate!, model: c.model!, category: c.category!, inspection_until: c.inspection_until!, keeper: c.keeper!,
        anchor: await ctx.anchor('vehicle', String(c.country), String(c.vin)) };
    },
  };
}
