// End-to-end "clinic visit" scenarios (clinic/v0, ADR 0015): the clinic's rules in the quote, meeting at the front desk over the near channel,
// visit record in the medical file, insurer with a guarantee and a limit, no-show, free cancellation, visit cancelled by the clinic.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { proximityPair, type HashId } from '../../accord-core/src/index.ts';
import type { Party, DealEvent } from '../../accord-chain/src/index.ts';
import { quoteVisit, bookVisit, cancelVisit, arrive, confirmVisit, type InsuranceChoice } from '../../accord-agent/examples/clinic/visit.ts';
import { payoutIndex } from '../../accord-agent/examples/clinic/profile.ts';
import { startHealthWorld, type HealthWorld } from '../src/health-world.ts';
import { Gateway, startGateway, ownerRequest } from '../../accord-gateway/src/index.ts';
import { HitBook } from '../../accord-gateway/src/tools.ts';
import { clinicTools, documentTools, documentsSection } from '../../accord-gateway/examples/clinic/visit.ts';
import { commerceTools } from '../../accord-gateway/examples/commerce/purchase.ts';
import { handOut } from '../../accord-node/examples/shop/shop-service.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const policy = { confirm_ms: 2000, handover_ms: 8000, pickup_ms: 10_000 };
let w: HealthWorld;
beforeAll(async () => { w = await startHealthWorld({ dir: new URL('../.test-data/clinic/', import.meta.url).pathname, policy }); }, 180_000);
afterAll(() => w?.stop());

const me = () => w.agent.party!, clinic = () => w.clinic.node.party!, ins = () => w.healthInsurerOrg.node.party!;
const quiet = () => Promise.all([me(), clinic(), ins(), ...w.arbiters.map(x => x.a.node.party!)].map(p => p.idle()));
const when = (p: Party, pred: (e: DealEvent) => boolean) => new Promise<DealEvent>(r => { const off = p.on(e => { if (pred(e)) { off(); r(e); } }); });
/** The role's own money is in the deal: already there or as soon as it arrives. */
const deposited = (p: Party, id: string, role: string) => (p.deal(id)?.lines ?? []).some(l => l?.funder === role) ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'deposit' && e.change.role === role);
const closed = (p: Party, id: string) => p.deal(id)?.closed ? Promise.resolve(null) : when(p, e => e.escrow === id && e.kind === 'closed');
/** The front desk calls for a meeting over the near channel, the patient's phone confirms "arrived". */
async function checkIn(id: HashId) {
  const [desk, phone] = proximityPair();
  const [r] = await Promise.all([w.desk.checkIn(id, desk), arrive(w.agent, id, phone)]);
  return r;
}
const linesOf = (id: string, payout: number) => new Promise<void>(res => {
  const ok = () => !!me().deal(id)?.lines.some(l => l?.payout === payout);
  if (ok()) return res();
  const off = me().on(e => { if (e.escrow === id && ok()) { off(); res(); } });
});
async function balanceIs(p: Party, value: number, ms = 120_000) {
  await Promise.race([p.wallet.waitUntil(() => p.wallet.balance('RUB') === value), sleep(ms)]);
  expect(p.wallet.balance('RUB')).toBe(value);
}
async function service(category: string) {
  const { hits } = await w.agent.searchEverywhere({ schema: 'clinic', type: 'clinic.service', filters: [{ path: 'category', op: 'eq', value: category }] });
  const h = hits.find(x => x.author === w.clinic.node.did);
  if (!h) throw new Error(`service ${category} is not in the catalog`);
  return h;
}
/** Visit time: in n world "minutes". */
const at = (n: number) => new Date(Date.now() + n * w.minute_ms);
const PRICE = 300_000, NO_SHOW = 90_000, PENALTY = 50_000;

describe('clinic visit', () => {
  test('the service is in the catalog; the quote carries the clinic\'s rules; a taken time is not given twice; free cancellation returns everything', async () => {
    await quiet();
    const b0 = w.bal(me());
    const hit = await service('therapy');
    const when0 = at(300);
    const v = await quoteVisit(w.agent, hit, { at: when0, arbiters: w.buyerArbiters });
    expect(v.price.price.amount).toBe(PRICE);
    expect(v.price.no_show_fee.amount).toBe(NO_SHOW);                   // 30% is the clinic's rule
    expect(v.price.penalty.amount).toBe(PENALTY);
    expect(v.terms.doctor.name).toBe('Ivanova A. A.');
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    await expect(quoteVisit(w.agent, hit, { at: when0, arbiters: w.buyerArbiters })).rejects.toThrow(/no doctor is free/);
    await linesOf(id, payoutIndex(false).penalty);                      // the clinic deposited the penalty and the guarantee for the arbiter
    const done = closed(me(), id);
    expect((await cancelVisit(w.agent, id)).ok).toBe(true);
    await done;
    await balanceIs(me(), b0);
  });

  test('self-paid: meeting at the front desk, visit, visit record in the medical file, payout to the clinic', async () => {
    await quiet();
    const b0 = w.bal(me()), c0 = w.bal(clinic());
    const v = await quoteVisit(w.agent, await service('therapy'), { at: at(60), arbiters: w.buyerArbiters });
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    await linesOf(id, payoutIndex(false).penalty);
    expect((await checkIn(id)).ok).toBe(true);
    const doctor = await w.doctor('Ivanova A. A.');
    const done = closed(me(), id);
    const s = await w.desk.serve(id, { doctor, summary: 'acute respiratory infection; rest, fluids', diagnosis: 'J06.9' });
    expect(s.ok).toBe(true);
    await done;                                                        // the patient stayed silent for the confirmation period — payout to the clinic
    expect(await w.agent.fetchDocuments(w.clinic.node.did, w.clinicUrl)).toBeGreaterThanOrEqual(1);
    const visit = w.agent.documents.list('health.visit').at(-1)!;
    expect(w.agent.documents.fields(visit.document.id).summary).toBe('acute respiratory infection; rest, fluids');
    await balanceIs(clinic(), c0 + PRICE);
    await balanceIs(me(), b0 - PRICE);                                 // the no-show fee came back
  });

  test('with insurance: guarantee — the insurer pays its share, the patient pays the rest; the limit goes down', async () => {
    const held = w.healthInsurer.issuePolicy(w.agent.did, { plan: 'basic', covers: ['therapy', 'diagnostics'], excludes: ['dentistry'], annual_limit: { amount: 400_000, currency: 'RUB' }, copay_pct: 10 });
    expect(await w.agent.fetchDocuments(w.healthInsurerOrg.node.did, w.healthInsurerOrg.url)).toBe(1);
    const insurance: InsuranceChoice = { insurer: w.healthInsurerOrg.node.did, url: w.healthInsurerOrg.url, policy: held.document.id };
    await quiet();
    const b0 = w.bal(me()), c0 = w.bal(clinic()), i0 = w.bal(ins());
    const v = await quoteVisit(w.agent, await service('therapy'), { at: at(60), arbiters: w.buyerArbiters, insurance });
    expect(v.insurance!.share.insured.amount).toBe(270_000);
    expect(v.pay.share.amount).toBe(30_000);
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    expect(w.agent.deals.agreement(id)!.offer.roles.insurer).toBe(w.healthInsurerOrg.node.did);
    await linesOf(id, payoutIndex(true).insured);                      // the insurer deposited its share
    await linesOf(id, payoutIndex(true).penalty);
    await checkIn(id);
    const done = closed(me(), id);
    await w.desk.serve(id, { doctor: await w.doctor('Ivanova A. A.'), summary: 'examination' });
    expect((await confirmVisit(w.agent, id)).ok).toBe(true);
    await done;
    await balanceIs(clinic(), c0 + PRICE);
    await balanceIs(me(), b0 - 30_000);
    await balanceIs(ins(), i0 - 270_000);
    await quiet();
    expect(w.healthInsurer.remaining(held.document.id, 400_000)).toBe(130_000);
    // next visit: the insurer covers only what is left of the limit, the patient pays the rest
    const v2 = await quoteVisit(w.agent, await service('therapy'), { at: at(400), arbiters: w.buyerArbiters, insurance });
    expect(v2.insurance!.share.insured.amount).toBe(130_000);
    expect(v2.pay.share.amount).toBe(170_000);
    // the policy does not cover dentistry — no guarantee; a self-paid booking is possible
    await expect(quoteVisit(w.agent, await service('dentistry'), { at: at(400), arbiters: w.buyerArbiters, insurance })).rejects.toThrow(/does not cover/);
    expect((await quoteVisit(w.agent, await service('dentistry'), { at: at(400), arbiters: w.buyerArbiters })).price.price.amount).toBe(800_000);
  });

  test('no-show: the no-show fee goes to the clinic, the rest to the patient', async () => {
    await quiet();
    const b0 = w.bal(me()), c0 = w.bal(clinic());
    const v = await quoteVisit(w.agent, await service('therapy'), { at: at(1), arbiters: w.buyerArbiters });
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    await closed(me(), id);                                            // the arrival deadline has passed — a one-shot trigger of the network
    await balanceIs(clinic(), c0 + NO_SHOW);
    await balanceIs(me(), b0 - NO_SHOW);
  });

  test('the clinic cancelled the visit — the patient gets everything back plus a penalty', async () => {
    await quiet();
    const b0 = w.bal(me()), c0 = w.bal(clinic());
    const v = await quoteVisit(w.agent, await service('therapy'), { at: at(300), arbiters: w.buyerArbiters });
    const id = await bookVisit(w.agent, v, { chain: w.chain });
    await linesOf(id, payoutIndex(false).penalty);
    const done = closed(me(), id);
    expect((await w.desk.cancel(id, 'the doctor is ill')).ok).toBe(true);
    await done;
    await balanceIs(me(), b0 + PENALTY);
    await balanceIs(clinic(), c0 - PENALTY);
  });

  test('through the gateway: the AI books with insurance and buys by prescription; only the person sees the code, the medical file and the diagnosis', async () => {
    const gw = await Gateway.init(w.dir + 'gateway', { zone: { lat_e6: 55_760_000, lon_e6: 37_640_000 }, address: { street: 'Testovaya St' } });
    for (const x of w.indexers) await gw.agent.addIndexer(x.ix.did, x.url);
    await gw.agent.addIndexer(w.clinicIndexer.ix.did, w.clinicIndexer.url);
    const srv = await startGateway(gw, { port: 0, chain: w.chain, ownerSections: [documentsSection] });
    try {
      await w.mint(gw.agent.payTo(), 2_000_000);
      await gw.agent.party!.wallet.waitBalance('RUB', 2_000_000);
      const insurers = { [w.healthInsurerOrg.node.did]: w.healthInsurerOrg.url };
      const book = new HitBook();
      const tools = [...clinicTools({ chain: w.chain, arbiters: w.buyerArbiters, insurers })(gw, book), ...documentTools({ insurers })(gw),
        ...commerceTools({ chain: w.chain, arbiters: w.buyerArbiters, policy })(gw, book)];
      const out: string[] = [];
      const run = async (n: string, a: Record<string, unknown>) => { const r = await tools.find(t => t.name === n)!.run(a); out.push(JSON.stringify(r)); return r as Record<string, any>; };
      let seq = gw.lastSeq();
      const next = async (pred: (e: any) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; out.push(JSON.stringify(e)); if (pred(e)) return e as any; } };
      const confirm = async (c: string) => { await gw.decide(c, true); const d = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === c); if (d.kind !== 'action.done') throw new Error(`action not completed: ${JSON.stringify(d.data)}`); return d.data.result; };
      const page = async () => (await (await ownerRequest(srv.url, gw.ownerToken)).text());

      // the policy from the insurer — the AI fetches the documents and sees only the list
      w.healthInsurer.issuePolicy(gw.agent.did, { plan: 'basic', covers: ['therapy'], excludes: ['dentistry'], annual_limit: { amount: 1_000_000, currency: 'RUB' }, copay_pct: 20 });
      expect((await run('docs_fetch', {})).new).toBe(1);
      expect((await run('docs_list', {})).documents[0].type).toBe('insurance.health.policy');
      const { hits } = await gw.agent.searchEverywhere({ schema: 'clinic', type: 'clinic.service', filters: [{ path: 'category', op: 'eq', value: 'therapy' }] });
      const h = book.put(hits.find(x => x.author === w.clinic.node.did)!);
      const prep = await run('clinic_prepare', { hit: h, at: at(60).toISOString() });
      expect(prep.summary.insurer_pays.amount).toBe(240_000);
      expect(prep.summary.you_pay.amount).toBe(60_000);
      const id = (await confirm(prep.confirmation)).agreement as HashId;
      await deposited(clinic(), id, 'clinic');
      // the front desk calls the person's phone over the near channel; consent is on the person's page
      const nearby = async (start: (link: ReturnType<typeof proximityPair>[0]) => Promise<{ ok: boolean }>, agreement: HashId) => {
        const [desk, phone] = proximityPair();
        const answered = gw.answerMeeting(phone);
        const done = start(desk);
        const asked = await next(e => e.kind === 'confirmation.requested' && String(e.data.title).startsWith('Meeting for the deal') && e.data.details.agreement === agreement);
        await confirm(asked.data.id);
        expect((await done).ok).toBe(true);
        expect(await answered).not.toBeNull();
      };
      await nearby(l => w.desk.checkIn(id, l), id);
      const doctor = await w.doctor('Ivanova A. A.');
      await w.desk.serve(id, { doctor, summary: 'tonsillitis', diagnosis: 'J03.9' });
      w.clinic.issue({ doctor, holder: gw.agent.did, type: 'health.rx', fields: { inn: 'amoxicillin', form: 'capsules', dose: '500 mg', quantity: 1, diagnosis: 'J03.9 tonsillitis' }, ttlMs: 7 * 86_400_000, uses: { count: 1, interval_ms: 0 } });
      const done = closed(gw.agent.party!, id);
      await confirm((await run('clinic_report', { agreement: id, event: 'received' })).confirmation);
      await done;
      expect((await run('docs_fetch', {})).new).toBe(2);              // visit record and prescription
      // pharmacy: the AI passes only the prescription number, the gateway shows the pharmacy the drug and the quantity
      const rx = (await run('docs_list', { type: 'health.rx' })).documents[0].id;
      const ph = await gw.agent.searchEverywhere({ schema: 'goods', type: 'commerce.listing', group: 'variant', filters: [{ path: 'variants.attributes.inn', op: 'eq', value: 'amoxicillin' }] });
      const hp = book.put(ph.hits.find(x => x.author === w.pharmacy.node.did)!);
      await expect(run('commerce_prepare_purchase', { hit: hp, quantity: 1, fulfillment: 'pickup' })).rejects.toThrow(/on a document/);
      const buy = await run('commerce_prepare_purchase', { hit: hp, quantity: 1, fulfillment: 'pickup', document: rx });
      const pid = (await confirm(buy.confirmation)).agreementId as HashId;
      await w.pharmacy.node.fact(pid, 'ready');
      await nearby(l => handOut(w.pharmacy.node, pid, l), pid);
      // the person sees the medical file on their own page; the AI saw neither the codes, nor the diagnosis, nor the visit record
      expect(await page()).toContain('tonsillitis');
      const seen = out.join('\n');
      expect(seen.includes('accordmeet:')).toBe(false);
      expect(seen.includes('J03.9') || seen.includes('tonsillitis')).toBe(false);
    } finally { srv.stop(true); gw.agent.close(); }
  });
});
