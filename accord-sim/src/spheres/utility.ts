// Electricity (ADR 0103): the meter signs its own readings, the regulator signs the tariff; the agent pays every period by itself and never more than the meter says.
import { draftDocument, generateKeyPair, selectDisclosures, signDocument, type Did, type HashId, type HeldDocument, type Json } from 'accord-core';
import { UtilitySupplier } from '../../../accord-node/examples/utility/supplier-service.ts';
import { LAB_CLAIM, Meter, METER_TYPE, REGULATOR_CLAIM, TARIFF_TYPE, type Tariff } from '../../../accord-node/examples/utility/profile.ts';
import { closeUtility, quoteUtility, signUtility, stopUtilityTimers, utility as contractOf } from '../../../accord-agent/examples/utility/utility.ts';
import { closed, DAY, MINUTE, type Member, type StartSphere } from './site.ts';

const ZONE = 'TH-83';
export const utility: StartSphere = async s => {
  const office = (id: string, name: string, claim: string, description: string) => s.member({ id, role: 'office', name, from: s.notary, claims: { legal_name: name, [claim]: true }, where: { profile: { description } }, serve: () => ({ behavior: {} }) });
  const regulator = await office('regulator', 'Energy Regulator', REGULATOR_CLAIM, 'Sets the tariff with its signature'), lab = await office('meter-lab', 'Metrology Laboratory', LAB_CLAIM, 'Checks the meters');
  const issue = (by: Member, claim: string, type: string, holder: Did, fields: Record<string, Json>): HeldDocument => {
    const c = by.node.credentialState()!, { document, disclosures } = draftDocument({ type, holder, fields, ttlMs: 365 * DAY, decoys: 2 });
    return { document: signDocument(by.node.keys, document), disclosures, signers: [{ credential: c.credential!, disclosures: selectDisclosures(c.disclosures!, ['legal_name', claim]) }] };
  };
  const tariff: Tariff = { resource: 'power', zone: ZONE, unit: 'kWh', per_unit: 4_50, fixed: 38_00, norm: 150, currency: s.currency };
  let grid!: UtilitySupplier;
  // a month takes a minute here
  const m = await s.member({ id: 'grid', role: 'utility', name: 'Phuket Power', from: s.notary, claims: { legal_name: 'Phuket Power' }, where: { profile: { description: 'Electricity by the tariff of the regulator' } },
    serve: n => { grid = new UtilitySupplier(n, { chains: [s.chain.did], view: () => s.feed.view, arbiters: s.accepted, resource: 'power', zone: ZONE, tariff: issue(regulator, REGULATOR_CLAIM, TARIFF_TYPE, n.did, tariff as unknown as Record<string, Json>), timing: { connect_ms: 5 * MINUTE, period_ms: MINUTE, claim_ms: 20_000 } }); return { behavior: grid.behavior(), extra: grid.handlers() }; } });
  const me = await s.person({ id: 'tenant', name: 'Jonas Weber', from: s.notary, area: 'Rawai' }), phone = me.party!;
  s.onStop(() => stopUtilityTimers(me));
  let n = 0;

  return { id: 'utility', async story(t) {
    const point = `RAWAI-${++n}`, meter = new Meter(generateKeyPair(), t.r.int(1_000, 9_000));
    const doc = issue(lab, LAB_CLAIM, METER_TYPE, me.did, { meter: meter.did, resource: 'power', point, serial: `EM-${point}` });
    const q = await quoteUtility(me, { did: grid.did, url: m.url }, { point, resource: 'power', zone: ZONE, meter: doc, device: meter, arbiters: s.arbiters });
    const id: HashId = await signUtility(me, q, { chain: s.chain, autopay: true, device: meter });
    t.log('utility: connected, the agent pays by the meter');
    meter.add(t.r.int(60, 180));
    // the payments are deals of their own, made by the agent at the end of each period
    await new Promise<void>(done => { let off = () => {}; const look = () => { if ((contractOf(me, id)?.paid.length ?? 0) >= 2) { off(); done(); } }; off = phone.on(e => { if (e.kind === 'line' || e.kind === 'closed') { meter.add(t.r.int(10, 40)); setTimeout(look, 200); } }); });
    const end = await closeUtility(me, id);
    t.log(`utility: moved out, ฿${end.debt / 100} from the deposit, the rest is back`);
    await closed(phone, id);
  } };
};
