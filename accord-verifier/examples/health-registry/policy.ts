// Пример: реестр медицинских лицензий. Выдаёт паспорта врачам (человек: право выписывать назначения)
// и медицинским организациям (клиника, аптека). Номера лицензий в паспорт не идут — только выводы.
// Реестр здесь — проверка полей; у настоящего — сверка с государственным реестром лицензий.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

const ORG_KINDS = ['clinic', 'pharmacy'];

export function healthRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр медицинских лицензий',
    kinds: ['person', 'organization'],
    check(a) {
      const c = a.claims;
      if (a.kind === 'person') {
        for (const k of ['full_name', 'license_number', 'specialty']) if (typeof c[k] !== 'string') return { reject: `нужно поле ${k}` };
        return { approve: true, days: 365 };
      }
      if (a.kind === 'organization') {
        if (typeof c.legal_name !== 'string' || typeof c.license_number !== 'string') return { reject: 'нужны legal_name и license_number' };
        if (!ORG_KINDS.includes(String(c.license_kind))) return { reject: `license_kind: ${ORG_KINDS.join(' | ')}` };
        return { approve: true, days: 365 };
      }
      return { reject: 'реестр проверяет врачей и медицинские организации' };
    },
    derive(kind, c) {
      if (kind === 'person') return { full_name: c.full_name!, specialty: c.specialty!, may_prescribe: true };
      const out: Record<string, Json> = { legal_name: c.legal_name!, organization: true, license_kind: c.license_kind! };
      return out;
    },
  };
}
