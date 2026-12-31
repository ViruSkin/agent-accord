// End-to-end "nursery and nanny" scenarios (care/v0, ADR 0172): only the days the child was there are paid; the child is given to a person by the parent's
// power of attorney, a revoked one gives nothing at once; the parent sees every hand-over; a wrong bill is disputed by itself.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { join } from 'node:path';
import { proximityPair, type HashId } from '../../accord-core/src/index.ts';
import { commitAmount, type Party } from '../../accord-chain/src/index.ts';
import { Agent } from '../../accord-agent/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { Carer } from '../../accord-node/examples/childcare/carer-service.ts';
import { allow, billFor, comeFor, enroll, quoteCare, sayAbsent, watchCare, type CareNews, type Pass } from '../../accord-agent/examples/childcare/childcare.ts';

let w: World, nursery: Carer, url: string, grandma: Agent;
const bal = (p: Party) => p.wallet.balance(CUR), waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));
const me = () => w.agent.party!, child = { name: 'Mia', born: '2022-05-10', notes: 'allergic to nuts' };
beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/childcare/', import.meta.url).pathname, buyerFunds: 2_000_000 });
  const o = await w.org('nursery', { legal_name: 'Little Turtles', childcare_license: true }, n => {
    nursery = new Carer(n, { chains: [w.chain.did], arbiters: w.shopArbiterPolicy.arbiters, currency: CUR, tariff: { day: 50_000, absent: 10_000, late_step: 5_000, late_ms: 60_000, max_late: 20_000 }, notice_ms: 1_000, plan: { bill_ms: 60_000, claim_ms: 10_000 }, places: 1, early_ms: 60_000, trust: w.trustView });
    return { behavior: nursery.behavior(), extra: nursery.handlers() };
  });
  url = o.url;
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  grandma = await Agent.init(join(w.dir, 'grandma'));
}, 240_000);
afterAll(() => { nursery?.stop(); w?.stop(); });

/** Days one after another, each of len ms. */
const days = (n: number, len: number, first = 6_000) => { const t = Date.now() + first; return Array.from({ length: n }, (_, k) => ({ from: new Date(t + k * len).toISOString(), to: new Date(t + (k + 1) * len).toISOString() })); };
const quote = (d: ReturnType<typeof days>) => quoteCare(w.agent, { did: nursery.did, url }, { days: d, max: 400_000, currency: CUR, arbiters: w.buyerArbiters });
const soon = (ok: () => boolean) => new Promise<void>(r => { const t = setInterval(() => { if (ok()) { clearInterval(t); r(); } }, 20); });
const placed = (id: HashId) => soon(() => !!nursery.placed(id));
async function door(who: Agent, whose: HashId | Pass, kind: 'in' | 'out') {
  const id = typeof whose === 'string' ? whose : whose.deal, [desk, phone] = proximityPair(), token = comeFor(who, whose, kind, phone);
  await Promise.race([token.catch(() => {}), soon(() => !!nursery.placed(id)?.coming)]);
  if (!nursery.placed(id)?.coming) { await token; throw new Error('nobody has come'); }
  const [r] = await Promise.all([nursery.handOver(id, desk), token]);
  expect(r.ok).toBe(true);
}
function watch(id: HashId) {
  const news: CareNews[] = [], waiting = new Set<() => void>(), stop = watchCare(w.agent, id, n => { news.push(n); for (const f of [...waiting]) f(); });
  return { news, stop, of: (kind: CareNews['kind'], day?: number) => new Promise<CareNews>(r => { const f = () => { const n = news.find(x => x.kind === kind && (day === undefined || x.day === day)); if (n) { waiting.delete(f); r(n); } }; waiting.add(f); f(); }) };
}

describe('a nursery', () => {
  test('three days: brought by the parent and taken by the grandmother, absent in time, awaited in vain; paid by the days', async () => {
    const a0 = bal(me()), d = days(3, 14_000, 16_000), id = await enroll(w.agent, await quote(d), { chain: w.chain, child }), n = watch(id);
    await placed(id);
    expect(nursery.placed(id)!.child).toEqual(child);
    await expect(quote(d)).rejects.toThrow('no free place');
    await sayAbsent(w.agent, id, 1);
    const g = allow(w.agent, id, grandma.did, 3_600_000);
    await expect(door(grandma, { ...g.pass, power: undefined as never }, 'in')).rejects.toThrow();
    await door(w.agent, id, 'in');
    expect(await n.of('in', 0)).toMatchObject({ who: w.agent.did });
    await door(grandma, g.pass, 'out');
    expect(await n.of('out', 0)).toMatchObject({ who: grandma.did, text: 'taken' });
    await n.of('awaited', 2);
    await n.of('paid');
    expect(billFor(w.agent, id).days.map(x => x.why)).toEqual(['there', 'absent', 'awaited']);
    await waitBal(me(), a0 - 110_000);
    n.stop();
  });

  test('the power is taken back: the child is not given; the parent comes later and pays for being late; an inflated bill is disputed at once', async () => {
    const a0 = bal(me()), id = await enroll(w.agent, await quote(days(1, 20_000, 10_000)), { chain: w.chain, child }), n = watch(id);
    await placed(id);
    const g = allow(w.agent, id, grandma.did, 3_600_000);
    await door(grandma, g.pass, 'in');
    expect((await w.agent.revokePower(g.id)).ok).toBe(true);
    await expect(door(grandma, g.pass, 'out')).rejects.toThrow('revoked');
    await Bun.sleep(Math.max(0, nursery.placed(id)!.terms.until + 500 - Date.now()));
    const bill = nursery.bill.bind(nursery);
    nursery.bill = async x => { if (nursery.node.hasFact(x, 'out', 'carer')) await nursery.node.fact(x, 'bill', {}, 'carer', { price: { value: 70_000, to: [w.agent.did, nursery.did], commit: commitAmount(70_000) } }); };
    await door(w.agent, id, 'out');
    expect((await n.of('overcharge')).text).toContain('billed 70000, by the days 55000');
    nursery.bill = bill;
    const drawn = await w.agent.drawnArbiter(id), arb = w.arbiters.find(x => x.a.did === drawn.did)!.a;
    expect((await arb.rule(id, { amounts: { price: 55_000 }, reason: 'by the facts of the day' })).ok).toBe(true);
    await waitBal(me(), a0 - 55_000 - w.agent.arbiterSeat(id)!.fee.amount);
    n.stop();
  });
});
