// End-to-end "utilities" scenarios (utility/v0, ADR 0103): the regulator sets the supplier's tariff by a document,
// a laboratory confirms the meter verification, the meter itself signs the readings. The subscriber's agent pays every period
// by itself, by the meter and the regulated tariff; the verification expired — by the consumption norm; termination — the debt from the deposit by an act.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(240_000);
import { generateKeyPair, draftDocument, signDocument, selectDisclosures, type Did, type Json, type HeldDocument } from '../../accord-core/src/index.ts';
import type { Party } from '../../accord-chain/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { UtilitySupplier } from '../../accord-node/examples/utility/supplier-service.ts';
import { Meter, TARIFF_TYPE, METER_TYPE, REGULATOR_CLAIM, LAB_CLAIM, depositOf, type Tariff } from '../../accord-node/examples/utility/profile.ts';
import { quoteUtility, signUtility, closeUtility, renewVerification, onUtilityNotice, stopUtilityTimers, utility, type UtilityNotice } from '../../accord-agent/examples/utility/utility.ts';

type Org = Awaited<ReturnType<World['org']>>;
const timing = { connect_ms: 20_000, period_ms: 12_000, claim_ms: 5_000 };
const ZONE = 'TH-83', YEAR = 365 * 86_400_000;
const T1: Tariff = { resource: 'power', zone: ZONE, unit: 'kWh', per_unit: 500, fixed: 10_000, norm: 150, currency: CUR };
/** The regulator's new tariff (from the middle of the first contract onwards). */
const T2: Tariff = { ...T1, per_unit: 600 };
let w: World, regulator: Org, lab: Org, grid: UtilitySupplier, gridUrl: string, fake: { did: Did; url: string };

/** A document from an organization: its signature and its passport with the needed claim. */
function issue(by: Org, claim: string, type: string, holder: Did, fields: Record<string, Json>, ttlMs: number): HeldDocument {
  const { document, disclosures } = draftDocument({ type, holder, fields, ttlMs, decoys: 2 });
  const c = by.node.credentialState()!;
  return { document: signDocument(by.node.keys, document), disclosures, signers: [{ credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name', claim]) }] };
}
const tariffDoc = (by: Org, claim: string, holder: Did, t: Tariff) => issue(by, claim, TARIFF_TYPE, holder, t as unknown as Record<string, Json>, YEAR);
const meterDoc = (m: Meter, point: string, ttlMs: number, by = lab, claim = LAB_CLAIM) => issue(by, claim, METER_TYPE, w.agent.did, { meter: m.did, resource: 'power', point, serial: `EM-${point}` }, ttlMs);
const bal = (p: Party) => p.wallet.balance(CUR);
const waitBal = (p: Party, v: number) => p.wallet.waitUntil(() => bal(p) === v).then(() => expect(bal(p)).toBe(v));

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/utility/', import.meta.url).pathname, buyerFunds: 3_000_000 });
  regulator = await w.org('regulator', { legal_name: 'Energy Regulatory Commission', [REGULATOR_CLAIM]: true }, () => ({}));
  lab = await w.org('lab', { legal_name: 'Phuket Metrology Centre', [LAB_CLAIM]: true }, () => ({}));
  const org = await w.org('grid', { legal_name: 'Provincial Electricity Authority' }, n => {
    grid = new UtilitySupplier(n, { chains: [w.chain.did], view: () => w.trustView(), arbiters: w.shopArbiterPolicy.arbiters, resource: 'power', zone: ZONE,
      tariff: tariffDoc(regulator, REGULATOR_CLAIM, n.did, T1), timing });
    return { behavior: grid.behavior(), extra: grid.handlers() };
  });
  gridUrl = org.url;
  // the "tariff" was issued not by a regulator but by a laboratory
  const f = await w.org('fake-grid', { legal_name: 'Cheap Power Ltd' }, n => {
    const s = new UtilitySupplier(n, { chains: [w.chain.did], view: () => w.trustView(), arbiters: w.shopArbiterPolicy.arbiters, resource: 'power', zone: ZONE,
      tariff: tariffDoc(lab, LAB_CLAIM, n.did, { ...T1, per_unit: 900 }), timing });
    return { behavior: s.behavior(), extra: s.handlers() };
  });
  fake = { did: f.node.did, url: f.url };
  w.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await w.mint(grid.node.payTo(), 500_000); await grid.node.party!.wallet.waitBalance(CUR, 500_000);
}, 240_000);
afterAll(() => { stopUtilityTimers(w.agent); w?.stop(); });

const supplier = () => ({ did: grid.did, url: gridUrl });

describe('utilities: documents', () => {
  test('the tariff is not from a regulator — the agent does not connect; the verification is not from a laboratory — neither', async () => {
    const m = new Meter(generateKeyPair(), 1_000);
    await expect(quoteUtility(w.agent, fake, { point: 'P-FAKE', resource: 'power', zone: ZONE, meter: meterDoc(m, 'P-FAKE', YEAR), device: m, arbiters: w.buyerArbiters }))
      .rejects.toThrow('the tariff was not set by a regulator');
    await expect(quoteUtility(w.agent, supplier(), { point: 'P-NOLAB', resource: 'power', zone: ZONE, meter: meterDoc(m, 'P-NOLAB', YEAR, regulator, REGULATOR_CLAIM), device: m, arbiters: w.buyerArbiters }))
      .rejects.toThrow('the verification was not signed by a laboratory');
  });
});

describe('utilities: payment by the meter', () => {
  test('three periods by themselves by the meter, the regulator\'s new tariff — from the next bill; termination — the debt from the deposit, the rest back', async () => {
    const m = new Meter(generateKeyPair(), 1_000);
    const q = await quoteUtility(w.agent, supplier(), { point: 'PKT-KATA-7', resource: 'power', zone: ZONE, meter: meterDoc(m, 'PKT-KATA-7', YEAR), device: m, arbiters: w.buyerArbiters });
    expect(q.terms.deposit.amount).toBe(depositOf(T1));
    m.add(120);
    const me = w.agent.party!, g = grid.node.party!;
    await Promise.all([me.idle(), g.idle()]);
    const a0 = bal(me), g0 = bal(g);
    const id = await signUtility(w.agent, q, { chain: w.chain, autopay: true, device: m });
    // the supplier's guarantee for the arbiter is in escrow, we subtract it from its balance until the closing
    const fee = q.arbiter.fee.amount;
    await waitBal(g, g0 - fee + 10_000 + 120 * 500);                         // period 1: 120 kWh by the meter
    m.add(80);
    await waitBal(g, g0 - fee + 70_000 + 10_000 + 80 * 500);                 // period 2
    // the regulator set a new tariff: the supplier presents it with the next bill, the agent verifies the regulator's signature
    grid.setTariff(tariffDoc(regulator, REGULATOR_CLAIM, grid.did, T2));
    m.add(50);
    await waitBal(g, g0 - fee + 120_000 + 10_000 + 50 * 600);               // period 3 — at the new price
    expect(utility(w.agent, id)!.paid).toEqual([0, 1, 2]);
    m.add(30);
    const r = await closeUtility(w.agent, id);
    expect(r).toEqual({ debt: 10_000 + 30 * 600, unpaid: 1 });              // a started period: the fee and 30 kWh
    await waitBal(g, g0 + 160_000 + 28_000);                                  // the debt from the deposit, the guarantee for the arbiter came back
    await waitBal(me, a0 - 188_000);                                          // the rest of the deposit is back
  });

  test('the verification expired — the person is told at once, the period goes by the norm; a new verification — the count starts again, by the meter from the next period', async () => {
    const m = new Meter(generateKeyPair(), 5_000);
    const notices: UtilityNotice[] = [];
    const off = onUtilityNotice(n => notices.push(n));
    const q = await quoteUtility(w.agent, supplier(), { point: 'PKT-RAWAI-3', resource: 'power', zone: ZONE, meter: meterDoc(m, 'PKT-RAWAI-3', 16_000), device: m, arbiters: w.buyerArbiters });
    m.add(40);
    const g = grid.node.party!;
    await g.idle();
    const g0 = bal(g), fee = q.arbiter.fee.amount, norm = 10_000 + 150 * 600;   // the tariff is already the new one
    const id = await signUtility(w.agent, q, { chain: w.chain, autopay: true, device: m });
    await waitBal(g, g0 - fee + 10_000 + 40 * 600);                          // period 1 — by the meter
    m.add(999);                                                               // there is no verification any more — this number does not count
    await waitBal(g, g0 - fee + 34_000 + norm);                              // period 2 — by the norm
    expect(notices.filter(n => n.utility === id).map(n => n.kind)).toEqual(['verification_expired']);
    renewVerification(w.agent, id, meterDoc(m, 'PKT-RAWAI-3', YEAR));
    m.add(10);
    await waitBal(g, g0 - fee + 34_000 + 2 * norm);                          // period 3: after the break — the norm, the count starts from this reading
    m.add(20);
    expect(await closeUtility(w.agent, id)).toEqual({ debt: 10_000 + 20 * 600, unpaid: 1 });
    await waitBal(g, g0 + 34_000 + 2 * norm + 22_000);
    off();
  });
});
