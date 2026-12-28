// Example: an accreditor of arbiters 'by stake'. There is no operator: if a stake in our favor is verified
// (the framework does this — a ledger receipt, an amount not below the minimum), the arbiter is accredited at once for
// 90 days. The liability is the stake itself: it is slashed for bias (cli revoke … --slash).
// This accreditor does not accept verifiers.
import type { AccreditorPolicy } from '../../src/index.ts';

export const stakeOnlyPolicy: AccreditorPolicy = {
  name: 'Accreditation of arbiters by stake',
  roles: ['arbiter'],
  check: a => (a.stake ? { approve: true, days: 90 } : { reject: 'no stake' }),
};
