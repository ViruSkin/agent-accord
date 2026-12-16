// Пример: реестр для сферы «групповые туры» (ADR 0088). Туристы — паспорт человека с якорем (сфера tours); гиды и
// турбюро — организации (legal_name). Номера документов и дата рождения в паспорт не попадают: по дате рождения —
// только отметки age_over_12 и age_over_18 (тур может требовать возраст, не узнавая его).
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'aox-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

/** Отметки возраста по дате рождения (YYYY-MM-DD). */
function ageMarks(birth: unknown, now: Date | number): Record<string, boolean> {
  if (typeof birth !== 'string') return {};
  const b = new Date(birth + 'T00:00:00Z'), n = new Date(now);
  if (Number.isNaN(b.getTime())) return {};
  let age = n.getUTCFullYear() - b.getUTCFullYear();
  if (n.getUTCMonth() < b.getUTCMonth() || (n.getUTCMonth() === b.getUTCMonth() && n.getUTCDate() < b.getUTCDate())) age--;
  return { age_over_12: age >= 12, age_over_18: age >= 18 };
}

export function toursRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр гидов и туристов',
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
      return { anchor: await ctx.anchor('tours', d.country, d.number), ...ageMarks(c.birth_date, _now) };
    },
  };
}
