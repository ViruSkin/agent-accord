// Test vectors of commerce/v1: the payment plans, which the parties compare as they are. bun scripts/gen-vectors-commerce.ts
import { writeFileSync } from 'node:fs';
import { hashId, type Json } from '../../accord-core/src/index.ts';
import { commercePlan } from '../examples/commerce.ts';

const H = 172_800_000, P = 432_000_000, C = 259_200_000, policy = { handover_ms: H, pickup_ms: P, confirm_ms: C };
const cases = [[true, false, false], [true, true, false], [false, false, false], [false, true, false], [false, true, true]].map(([pickup, arbiter, insurance]) => {
  const plan = commercePlan({ pickup: pickup!, arbiter: arbiter!, insurance: insurance!, policy });
  return { fulfillment: pickup ? 'pickup' : 'delivery', arbiter, insurance, plan, plan_hash: hashId(plan as unknown as Json) };
});
writeFileSync(new URL('../../accord-protocol/test-vectors/v0/commerce-plans.json', import.meta.url), JSON.stringify({
  description: 'Accord: the plans of commerce/v1. With an arbiter the plan of a deal also has draw (spec 12 §Drawing a role). See spec/domains/commerce', periods: policy, cases }, null, 2) + '\n');
console.log(JSON.stringify(cases[0]!.plan, null, 1));
