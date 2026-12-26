// Пример: верификатор организаций по реестру. Оператор не нужен: регистрационный номер и
// название сверяются с реестром в момент заявки — совпало, паспорт сразу; нет — отказ с причиной.
// Людей этот верификатор не проверяет. Реестр здесь — файл; у настоящего — запрос к реестру.
import { readFileSync } from 'node:fs';
import type { VerifierPolicy } from '../../src/index.ts';

interface Entry { reg_number: string; legal_name: string }

export function registryPolicy(registryFile: string): VerifierPolicy {
  const load = () => (JSON.parse(readFileSync(registryFile, 'utf8')) as { entries: Entry[] }).entries;
  return {
    name: 'Проверка организаций по реестру',
    kinds: ['organization'],
    check(a) {
      const reg = a.claims.reg_number, name = a.claims.legal_name;
      if (typeof reg !== 'string' || typeof name !== 'string') return { reject: 'нужны reg_number и legal_name' };
      const e = load().find(x => x.reg_number === reg);
      if (!e) return { reject: 'номера нет в реестре' };
      if (e.legal_name !== name) return { reject: 'название не совпадает с реестром' };
      return { approve: true, days: 90 };
    },
  };
}
