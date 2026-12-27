// Пример: реестр такси (ADR 0012). Проверяет водителей и машины и выдаёт паспорта с якорем репутации:
// у человека — по документу, который выдают раз в жизни (ИНН, СНИЛС, национальный id), у машины — по VIN.
// Якорь вычисляет аккредитор своим ключом сферы; номера документов в паспорт не попадают.
// Реестр здесь — проверка полей; у настоящего — сверка с государственными реестрами.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function taxiRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр такси',
    kinds: ['person', 'vehicle'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') return isDoc(c.document) ? { approve: true, days: 365 } : { reject: 'нужен документ: { country, number }' };
      if (a.kind === 'vehicle') {
        for (const k of ['vin', 'country', 'plate', 'model', 'color', 'inspection_until']) if (typeof c[k] !== 'string') return { reject: `нужно поле ${k}` };
        return { approve: true, days: 365 };
      }
      return { reject: 'реестр такси проверяет водителей и машины' };
    },
    async derive(kind, c, _now, ctx) {
      if (kind === 'person') {
        const d = c.document as Doc;
        // допуск к такси — если предъявлены права; сами номера в паспорт не идут
        return { anchor: await ctx.anchor('taxi', d.country, d.number), ...(typeof c.driver_license === 'string' ? { taxi_driver: true } : {}) };
      }
      const out: Record<string, Json> = { plate: c.plate!, model: c.model!, color: c.color!, taxi_permit: true, inspection_until: c.inspection_until!,
        anchor: await ctx.anchor('taxi-vehicle', String(c.country), String(c.vin)) };
      if (c.autonomous === true) out.autonomous = true;
      return out;
    },
  };
}

/** Медпункт: короткий паспорт на смену — только «допущен по здоровью», на hours часов. */
export function medicalPolicy(hours = 12): VerifierPolicy {
  return {
    name: 'Медпункт: предсменный осмотр',
    kinds: ['person'],
    check: a => a.claims.medical_ok === true ? { approve: true, days: hours / 24 } : { reject: 'осмотр не пройден' },
    derive: () => ({ medical_ok: true }),
  };
}
