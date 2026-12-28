// Example: an accreditor in the role of the state. Accredits both verifiers (verification centers)
// and arbiters; an operator reviews every application. A verifier must give a contact for
// complaints — without one the application is rejected at once.
import type { AccreditorPolicy } from '../../src/index.ts';

export const statePolicy: AccreditorPolicy = {
  name: 'State registry of accreditations',
  roles: ['verifier', 'arbiter'],
  check: a => (a.role === 'verifier' && !a.contact ? { reject: 'a contact for complaints is required (contact)' } : 'manual'),
};
