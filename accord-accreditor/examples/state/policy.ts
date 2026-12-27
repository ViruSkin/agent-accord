// Пример: аккредитор в роли государства. Аккредитует и верификаторов (удостоверяющие центры),
// и арбитров; каждую заявку рассматривает оператор. Верификатор обязан указать контакт для
// претензий — без него заявка отклоняется сразу.
import type { AccreditorPolicy } from '../../src/index.ts';

export const statePolicy: AccreditorPolicy = {
  name: 'Государственный реестр аккредитаций',
  roles: ['verifier', 'arbiter'],
  check: a => (a.role === 'verifier' && !a.contact ? { reject: 'нужен контакт для претензий (contact)' } : 'manual'),
};
