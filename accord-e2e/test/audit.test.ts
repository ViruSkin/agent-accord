// Audit by warrant (spec 11, ADR 0023): a shielded deal is visible to nobody but the parties — but a court can issue a warrant,
// and then the tax authority together with one more authority opens exactly that deal. One authority alone opens nothing; every disclosure
// is recorded in the journals of the authorities.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { signWarrant, auditTagKey, proximityPair, type HashId } from '../../accord-core/src/index.ts';
import { auditTags, buildTurnoverReport, verifyTurnoverReport, signTurnover } from '../../accord-chain/src/index.ts';
import { disclose, searchPerson } from '../../accord-auditor/src/index.ts';
import { postListing, quoteListing, buyListing, handOver } from '../../accord-agent/examples/board/board.ts';
import { startBoardWorld, type BoardWorld } from '../src/board-world.ts';

let w: BoardWorld;
beforeAll(async () => { w = await startBoardWorld({ dir: new URL('../.test-data/audit/', import.meta.url).pathname }); }, 180_000);
afterAll(() => w?.stop());

describe('audit by warrant', () => {
  test('the court issued a warrant for the deal — the tax authority opened it with one more authority\'s share; not without a warrant and not alone', async () => {
    const seller = await w.person('Vera', 'A-100', 100_000), buyer = await w.person('Gleb', 'A-200', 500_000);
    const l = await postListing(seller.gw.agent, w.boardRef, { title: 'Folding bicycle', price: { amount: 150_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: seller.url });
    const peer = { did: seller.gw.agent.did, url: seller.url };
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
    await buyer.gw.agent.party!.wallet.waitUntil(() => w.bal(buyer.gw.agent.party) === 500_000 - 150_000);

    const [court, tax, cbank] = w.auditors;
    const members = w.auditors.map(x => ({ did: x.a.did, url: x.url }));
    const warrant = signWarrant(court!.a.keys, { to: tax!.a.did, scope: { escrow: deal.id }, reason: 'check in case No. 7', ttlMs: 3_600_000 });

    // the tax authority cannot open it alone: it has one of the two shares needed
    const alone = await disclose(tax!.a.keys, [members[1]!], warrant, { chainUrl: w.chain.url });
    expect(alone.items).toHaveLength(0);

    // by warrant — shares of the court and the central bank: the deal is open, the copy matches the network
    const r = await disclose(tax!.a.keys, members, warrant, { chainUrl: w.chain.url });
    expect(r.refused).toEqual([]);
    const lock = r.items.find(i => i.payload.kind === 'lock')!;
    expect(lock.errors).toEqual([]);
    expect(lock.payload.by).toBe(buyer.gw.agent.did);
    if (lock.payload.kind !== 'lock') throw new Error('a lock was expected');
    expect(lock.payload.lines.map(x => [x.to, x.cap])).toEqual([[seller.gw.agent.did, 150_000]]);
    // a false copy is visible: the numbers do not match the commitments in the network
    const { auditPayloadErrors } = await import('../../accord-chain/src/index.ts');
    expect(auditPayloadErrors(lock.copy, { ...lock.payload, lines: lock.payload.lines.map(x => ({ ...x, cap: 1 })) })).not.toEqual([]);

    // every disclosure is in the authority's journal
    for (const a of [court!, tax!, cbank!]) expect((await a.a.disclosures()).some(d => d.issuer === court!.a.did && d.to === tax!.a.did)).toBe(true);

    // a warrant not from a court (the tax authority issued one to itself) — the authorities refuse
    const self = signWarrant(tax!.a.keys, { to: tax!.a.did, scope: { escrow: deal.id }, reason: 'to itself', ttlMs: 3_600_000 });
    const no = await disclose(tax!.a.keys, members, self, { chainUrl: w.chain.url });
    expect(no.items).toHaveLength(0);
    expect(no.refused.length).toBe(3);
    // a warrant for one deal does not open others: copies of other deals are not returned
    expect(r.items.every(i => i.copy.escrow === deal.id)).toBe(true);
  });

  test('the network does not accept a shielded operation without an audit copy', async () => {
    const p = await w.person('Dana', 'A-300', 50_000);
    const wallet = p.gw.agent.party!.wallet as unknown as { audit: unknown };
    const saved = wallet.audit;
    wallet.audit = null;                         // the wallet "forgot" the copy: the proof is valid, there is no copy
    const r = await p.gw.agent.party!.wallet.send(p.gw.agent.party!.wallet.address, 10_000, 'RUB');
    wallet.audit = saved;
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/audit copy/);
  });
});

describe('turnover report', () => {
  test('the seller reported revenue for a period: the tax authority checked every payout against the network, there are no buyers in the report; forgery is visible', async () => {
    const seller = await w.person('Liza', 'A-400', 100_000);
    const peer = { did: seller.gw.agent.did, url: seller.url };
    const t0 = Date.now();
    for (const [i, title] of ['Inflatable boat', 'Tent'].entries()) {
      const buyer = await w.person(`Buyer ${i}`, `A-41${i}`, 500_000);
      const l = await postListing(seller.gw.agent, w.boardRef, { title, price: { amount: 150_000 + i * 10_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: seller.url });
      const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
      const s0 = w.bal(seller.gw.agent.party);
      const [a, b] = proximityPair();
      await Promise.all([handOver(seller.gw.agent, deal.id as HashId, a), buyer.gw.agent.answerMeeting(b, q => q.escrow === deal.id)]);
      expect((await buyer.gw.agent.deals.fact(deal.id as HashId, 'received')).ok).toBe(true);
      await seller.gw.agent.party!.wallet.waitUntil(() => w.bal(seller.gw.agent.party) === s0 + 150_000 + i * 10_000);
    }
    const status = await (await fetch(new URL('/status', w.chain.url))).json() as { chain: string; validators: string[] };
    const trust = { chain: status.chain, validators: status.validators as never };
    const party = seller.gw.agent.party!;
    const report = await buildTurnoverReport(party, { currency: 'RUB', from: t0, to: Date.now() + 1, trust });
    expect(report.total).toBe(310_000);
    expect(report.items).toHaveLength(2);
    // the report has only deals, amounts and the randomness of the payout notes — neither the buyers' dids nor their wallets
    expect(JSON.stringify(report.items)).not.toContain('did:');
    expect(await verifyTurnoverReport(report, { chainUrl: w.chain.url, trust })).toEqual({ ok: true, errors: [] });

    // inflating or understating a line, repeating a payout or claiming someone else's does not pass
    const { sig: _s, v: _v, org: _o, at: _a, ...base } = report;
    const lie = signTurnover(party.keys, { ...base, items: report.items.map((x, k) => k ? x : { ...x, value: x.value - 50_000 }), total: report.total - 50_000 });
    expect((await verifyTurnoverReport(lie, { chainUrl: w.chain.url, trust })).errors.join()).toMatch(/does not match/);
    const dup = signTurnover(party.keys, { ...base, items: [...report.items, report.items[0]!], total: report.total + report.items[0]!.value });
    expect((await verifyTurnoverReport(dup, { chainUrl: w.chain.url, trust })).errors.join()).toMatch(/twice/);
    const other = await w.person('Stranger', 'A-499', 0);
    const stolen = signTurnover(other.gw.agent.party!.keys, { ...base, owner: other.gw.agent.party!.wallet.address.owner });
    expect((await verifyTurnoverReport(stolen, { chainUrl: w.chain.url, trust })).ok).toBe(false);
    const late = await buildTurnoverReport(party, { currency: 'RUB', from: Date.now() + 1, to: Date.now() + 60_000, trust });
    expect(late.total).toBe(0);
  });
});

describe('searching for a person\'s operations by warrant', () => {
  test('with a search warrant the tax authority, holding the keys of two authorities, finds the person\'s operations by tags without opening copies; no one else\'s; one authority alone finds nothing', async () => {
    const ann = await w.person('Anna', 'A-500', 300_000), ben = await w.person('Boris', 'A-600', 300_000);
    const t0 = Date.now();
    const pa = ann.gw.agent.party!, pb = ben.gw.agent.party!;
    const annTxs: HashId[] = [];
    for (const [from, to, sum] of [[pa, pb, 10_000], [pb, pa, 20_000], [pa, pb, 30_000]] as const) {
      const r = await from.wallet.send(to.wallet.address, sum, 'RUB');
      expect(r).toMatchObject({ ok: true });
      if (from === pa) annTxs.push(r.id);
    }
    const [court, tax, cbank] = w.auditors;
    const members = w.auditors.map(x => ({ did: x.a.did, url: x.url }));
    const warrant = signWarrant(court!.a.keys, { to: tax!.a.did, scope: { person: ann.gw.agent.did }, reason: 'case No. 12: Anna\'s operations', ttlMs: 3_600_000 });

    // one authority: the set key cannot be assembled — nothing
    const alone = await searchPerson(tax!.a.keys, [members[1]!], warrant, { chainUrl: w.chain.url, from: t0 });
    expect(alone.txs).toEqual([]);
    // two authorities (the court and the bank gave keys): exactly Anna's operations are found — her two transfers; no copies were opened
    const found = await searchPerson(tax!.a.keys, [members[0]!, members[2]!], warrant, { chainUrl: w.chain.url, from: t0 });
    expect(found.refused).toEqual([]);
    expect([...found.txs].sort()).toEqual(annTxs.sort());
    expect(found.scanned).toBeGreaterThanOrEqual(3);

    // opening what was found needs a separate warrant for these operations
    const open = signWarrant(court!.a.keys, { to: tax!.a.did, scope: { txs: found.txs }, reason: 'case No. 12: open what was found', ttlMs: 3_600_000 });
    const r = await disclose(tax!.a.keys, members, open, { chainUrl: w.chain.url });
    expect(r.items.map(i => i.payload.by)).toEqual([ann.gw.agent.did, ann.gw.agent.did]);
    expect(r.items.every(i => i.errors.length === 0)).toBe(true);

    // the authorities' journals show that there was a search by warrant, but not who was searched for
    for (const a of [court!, cbank!]) {
      const d = (await a.a.disclosures()).find(x => x.to === tax!.a.did && (x as { search?: boolean }).search);
      expect(d).toBeDefined();
      expect(JSON.stringify(d)).not.toContain(ann.gw.agent.did);
    }
    // an authority gives the tag key only to the person themselves; a search warrant works only for the one it names
    await expect(searchPerson(ben.gw.agent.keys, members, warrant, { chainUrl: w.chain.url })).resolves.toMatchObject({ txs: [] });
  });
});

describe('an authority changes its keys', () => {
  test('wallets take a new tag key by themselves; operations before and after the change are found and opened by warrant', async () => {
    const ann = await w.person('Alla', 'A-510', 300_000), ben = await w.person('Bogdana', 'A-610', 0);
    const pa = ann.gw.agent.party!, pb = ben.gw.agent.party!, t0 = Date.now();
    const [court, tax, cbank] = w.auditors;
    const before = await pa.wallet.send(pb.wallet.address, 10_000, 'RUB');
    expect(before).toMatchObject({ ok: true });
    const former = auditTagKey(court!.a.keys, ann.gw.agent.did);
    const told = new Promise<void>(res => { const off = pa.client.on(e => { if (e.kind === 'keys' && e.did === court!.a.did) { off(); res(); } }); });
    court!.a.useChain(w.chain.url);
    await court!.a.rotateKeys({ leaked: true });
    await told;
    expect(court!.a.keys.gen).toBe(1);
    expect(auditTagKey(court!.a.keys, ann.gw.agent.did)).not.toBe(former);
    const after = await pa.wallet.send(pb.wallet.address, 20_000, 'RUB');
    expect(after).toMatchObject({ ok: true });
    // the warrant is signed with the court's new keys; the shares of both operations come from the court and the bank only
    const members = [court!, cbank!].map(x => ({ did: x.a.did, url: x.url }));
    const search = signWarrant(court!.a.keys, { to: tax!.a.did, scope: { person: ann.gw.agent.did }, reason: 'case No. 13', ttlMs: 3_600_000 });
    const found = await searchPerson(tax!.a.keys, members, search, { chainUrl: w.chain.url, from: t0 });
    expect([...found.txs].sort()).toEqual([before.id, after.id].sort());
    const open = signWarrant(court!.a.keys, { to: tax!.a.did, scope: { txs: found.txs }, reason: 'case No. 13', ttlMs: 3_600_000 });
    const r = await disclose(tax!.a.keys, members, open, { chainUrl: w.chain.url });
    expect(r.items.map(i => i.errors)).toEqual([[], []]);
    const sets = Object.fromEntries((await auditTags(w.chain.url, { from: t0 })).map(x => [x.tx, x.tag.RU!.g]));
    expect([sets[before.id], sets[after.id]]).toEqual([[0, 0, 0], [1, 0, 0]]);
  });
});

describe('several jurisdictions in one network', () => {
  test('a guest from Thailand pays in roubles: the copy goes to the authorities of Russia (the currency) and Thailand (the guest\'s jurisdiction); each country opens only its own; the network rejects it without a copy for the currency\'s country', async () => {
    const guest = await w.person('Somchai', 'A-700', 200_000), host = await w.person('Oleg', 'A-800', 100_000);
    const gw = guest.gw.agent.party!.wallet, hw = host.gw.agent.party!.wallet;
    gw.jurisdiction = 'TH';
    const paid = await gw.send(hw.address, 25_000, 'RUB');
    expect(paid).toMatchObject({ ok: true });
    const local = await hw.send(gw.address, 5_000, 'RUB');           // Oleg has no jurisdiction of his own: the copy goes to Russia only
    expect(local).toMatchObject({ ok: true });

    const [ruCourt, ruTax] = w.auditors, [thCourt, thRev] = w.auditorsTH;
    const ru = w.auditors.map(x => ({ did: x.a.did, url: x.url })), th = w.auditorsTH.map(x => ({ did: x.a.did, url: x.url }));
    // Thailand opens its citizen's operation by its own warrant
    const thW = signWarrant(thCourt!.a.keys, { to: thRev!.a.did, scope: { txs: [paid.id, local.id] }, reason: 'Thai case 5', ttlMs: 3_600_000 });
    const thR = await disclose(thRev!.a.keys, th, thW, { chainUrl: w.chain.url });
    expect(thR.items.map(i => [i.copy.tx, i.payload.by, i.errors.length])).toEqual([[paid.id, guest.gw.agent.did, 0]]);   // Thailand cannot open Oleg's operations
    // Russia, by its own warrant: both operations in roubles
    const ruW = signWarrant(ruCourt!.a.keys, { to: ruTax!.a.did, scope: { txs: [paid.id, local.id] }, reason: 'case No. 30', ttlMs: 3_600_000 });
    const ruR = await disclose(ruTax!.a.keys, ru, ruW, { chainUrl: w.chain.url });
    expect(ruR.items.map(i => i.copy.tx).sort()).toEqual([paid.id, local.id].sort());
    // Russia's authorities do not execute a warrant from another country's court
    const foreign = signWarrant(thCourt!.a.keys, { to: thRev!.a.did, scope: { txs: [local.id] }, reason: 'Thai case 6', ttlMs: 3_600_000 });
    expect((await disclose(thRev!.a.keys, ru, foreign, { chainUrl: w.chain.url })).items).toEqual([]);

    // the wallet "forgot" the copy for the currency's country (only Thailand) — the network refuses
    const cfg = (gw as unknown as { audit: { jurisdictions: { code: string; currencies: string[] }[] } }).audit;
    const saved = cfg.jurisdictions.map(j => j.currencies);
    cfg.jurisdictions.forEach(j => { j.currencies = []; });
    // withdrawal to a transparent account: the amount and currency are open — the network sees whose currency it is
    const r = await gw.withdraw(guest.gw.agent.did, 1_000, 'RUB');
    cfg.jurisdictions.forEach((j, i) => { j.currencies = saved[i]!; });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/currency's jurisdiction: RU/);
  });
});
