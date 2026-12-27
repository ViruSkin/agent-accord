// Пример: производитель устройств как верификатор (паспорт устройства, kind: device). Ключ устройства создаётся в его
// защищённом модуле при выпуске, наружу не выходит; производитель выдаёт на этот ключ паспорт: производитель, модель,
// серийный номер. Устройство показывает из паспорта только то, что хочет (обычно производитель и модель). Украли или
// взломали ключ — производитель отзывает паспорт, и свидетельствам съёмки с этого устройства больше не верят.
import type { VerifierPolicy } from '../../src/index.ts';
import type { Json } from 'accord-core';

export function deviceMakerPolicy(maker: string): VerifierPolicy {
  return {
    name: `Производитель устройств «${maker}»`,
    kinds: ['device'],
    check(a) {
      if (a.kind !== 'device') return { reject: 'производитель выдаёт паспорта только своим устройствам' };
      for (const k of ['model', 'serial']) if (typeof a.claims[k] !== 'string') return { reject: `нужно поле ${k}` };
      return { approve: true, days: 3650 };
    },
    derive(_kind, c): Record<string, Json> { return { maker, model: c.model!, serial: c.serial! }; },
  };
}
