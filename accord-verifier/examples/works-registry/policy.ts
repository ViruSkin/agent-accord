// Пример: реестр мастеров и исполнителей работ (ADR 0036). Люди — паспорт с якорем (сфера works) и допусками к работам,
// которые без допуска делать нельзя (электрика, газ); организации — по названию. Номера документов и допусков в
// паспорт не попадают: только «допуск есть».
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';
/** Допуски, которые реестр подтверждает: вид работ → утверждение в паспорте. */
const PERMITS: Record<string, string> = { electric: 'permit_electric', gas: 'permit_gas' };

export function worksRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр мастеров и исполнителей',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'organization') return typeof c.legal_name === 'string' ? { approve: true, days: 365 } : { reject: 'нужно legal_name' };
      return { reject: 'реестр проверяет людей и организации' };
    },
    async derive(kind, c, _now, ctx): Promise<Record<string, Json>> {
      const permits = Array.isArray(c.permits) ? (c.permits as Json[]).filter((x): x is string => typeof x === 'string' && x in PERMITS) : [];
      const p = Object.fromEntries(permits.map(x => [PERMITS[x]!, true]));
      if (kind === 'organization') return { legal_name: c.legal_name!, ...p };
      const d = c.document as Doc;
      return { anchor: await ctx.anchor('works', d.country, d.number), ...p };
    },
  };
}
