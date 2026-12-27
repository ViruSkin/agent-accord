// Аудит по ордеру (spec 11, ADR 0023): закрытая сделка не видна никому, кроме сторон, — но суд может выдать ордер,
// и тогда налоговая вместе с ещё одним органом откроет именно эту сделку. Один орган не откроет ничего; каждое раскрытие
// записано в журналах органов.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { signWarrant, proximityPair, type HashId } from '../../accord-core/src/index.ts';
import { buildTurnoverReport, verifyTurnoverReport, signTurnover } from '../../accord-chain/src/index.ts';
import { disclose, searchPerson } from '../../accord-auditor/src/index.ts';
import { postListing, quoteListing, buyListing, handOver } from '../../accord-agent/examples/board/board.ts';
import { startBoardWorld, type BoardWorld } from '../src/board-world.ts';

let w: BoardWorld;
beforeAll(async () => { w = await startBoardWorld({ dir: new URL('../.test-data/audit/', import.meta.url).pathname }); }, 180_000);
afterAll(() => w?.stop());

describe('аудит по ордеру', () => {
  test('суд выдал ордер на сделку — налоговая открыла её с долей ещё одного органа; без ордера и в одиночку — нет', async () => {
    const seller = await w.person('Вера', 'A-100', 100_000), buyer = await w.person('Глеб', 'A-200', 500_000);
    const l = await postListing(seller.gw.agent, w.boardRef, { title: 'Велосипед складной', price: { amount: 150_000, currency: 'RUB' }, deals: ['safe'] }, { chain: w.chain, publicUrl: seller.url });
    const peer = { did: seller.gw.agent.did, url: seller.url };
    const deal = await buyListing(buyer.gw.agent, peer, await quoteListing(buyer.gw.agent, peer, l.code, 'safe'), { chain: w.chain });
    await buyer.gw.agent.party!.wallet.waitUntil(() => w.bal(buyer.gw.agent.party) === 500_000 - 150_000);

    const [court, tax, cbank] = w.auditors;
    const members = w.auditors.map(x => ({ did: x.a.did, url: x.url }));
    const warrant = signWarrant(court!.a.keys, { to: tax!.a.did, scope: { escrow: deal.id }, reason: 'проверка по делу № 7', ttlMs: 3_600_000 });

    // в одиночку налоговая не откроет: у неё одна доля из двух нужных
    const alone = await disclose(tax!.a.keys, [members[1]!], warrant, { chainUrl: w.chain.url });
    expect(alone.items).toHaveLength(0);

    // по ордеру — доли суда и центрального банка: сделка открыта, копия сходится с сетью
    const r = await disclose(tax!.a.keys, members, warrant, { chainUrl: w.chain.url });
    expect(r.refused).toEqual([]);
    const lock = r.items.find(i => i.payload.kind === 'lock')!;
    expect(lock.errors).toEqual([]);
    expect(lock.payload.by).toBe(buyer.gw.agent.did);
    if (lock.payload.kind !== 'lock') throw new Error('ожидалась блокировка');
    expect(lock.payload.lines.map(x => [x.to, x.cap])).toEqual([[seller.gw.agent.did, 150_000]]);
    // ложную копию видно: числа не сходятся с обязательствами в сети
    const { auditPayloadErrors } = await import('../../accord-chain/src/index.ts');
    expect(auditPayloadErrors(lock.copy, { ...lock.payload, lines: lock.payload.lines.map(x => ({ ...x, cap: 1 })) })).not.toEqual([]);

    // каждое раскрытие — в журнале органа
    for (const a of [court!, tax!, cbank!]) expect((await a.a.disclosures()).some(d => d.issuer === court!.a.did && d.to === tax!.a.did)).toBe(true);

    // ордер не от суда (налоговая выписала сама себе) — органы отказывают
    const self = signWarrant(tax!.a.keys, { to: tax!.a.did, scope: { escrow: deal.id }, reason: 'сама себе', ttlMs: 3_600_000 });
    const no = await disclose(tax!.a.keys, members, self, { chainUrl: w.chain.url });
    expect(no.items).toHaveLength(0);
    expect(no.refused.length).toBe(3);
    // ордер на одну сделку не открывает другие: копии других сделок не попадают в выдачу
    expect(r.items.every(i => i.copy.escrow === deal.id)).toBe(true);
  });

  test('сеть не принимает закрытую операцию без копии для аудита', async () => {
    const p = await w.person('Дана', 'A-300', 50_000);
    const wallet = p.gw.agent.party!.wallet as unknown as { audit: unknown };
    const saved = wallet.audit;
    wallet.audit = null;                         // кошелёк «забыл» копию: доказательство верное, копии нет
    const r = await p.gw.agent.party!.wallet.send(p.gw.agent.party!.wallet.address, 10_000, 'RUB');
    wallet.audit = saved;
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/копия для аудита/);
  });
});

describe('отчёт об оборотах', () => {
  test('продавец отчитался о выручке за период: налоговая сверила каждую выплату с сетью, покупателей в отчёте нет; подлог виден', async () => {
    const seller = await w.person('Лиза', 'A-400', 100_000);
    const peer = { did: seller.gw.agent.did, url: seller.url };
    const t0 = Date.now();
    for (const [i, title] of ['Лодка надувная', 'Палатка'].entries()) {
      const buyer = await w.person(`Покупатель ${i}`, `A-41${i}`, 500_000);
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
    // в отчёте только сделки, суммы и случайное записей выплаты — ни did покупателей, ни их кошельков
    expect(JSON.stringify(report.items)).not.toContain('did:');
    expect(await verifyTurnoverReport(report, { chainUrl: w.chain.url, trust })).toEqual({ ok: true, errors: [] });

    // завысить или занизить строку, повторить выплату, присвоить чужую — не проходит
    const { sig: _s, v: _v, org: _o, at: _a, ...base } = report;
    const lie = signTurnover(party.keys, { ...base, items: report.items.map((x, k) => k ? x : { ...x, value: x.value - 50_000 }), total: report.total - 50_000 });
    expect((await verifyTurnoverReport(lie, { chainUrl: w.chain.url, trust })).errors.join()).toMatch(/не сходится/);
    const dup = signTurnover(party.keys, { ...base, items: [...report.items, report.items[0]!], total: report.total + report.items[0]!.value });
    expect((await verifyTurnoverReport(dup, { chainUrl: w.chain.url, trust })).errors.join()).toMatch(/дважды/);
    const other = await w.person('Чужой', 'A-499', 0);
    const stolen = signTurnover(other.gw.agent.party!.keys, { ...base, owner: other.gw.agent.party!.wallet.address.owner });
    expect((await verifyTurnoverReport(stolen, { chainUrl: w.chain.url, trust })).ok).toBe(false);
    const late = await buildTurnoverReport(party, { currency: 'RUB', from: Date.now() + 1, to: Date.now() + 60_000, trust });
    expect(late.total).toBe(0);
  });
});

describe('поиск операций человека по ордеру', () => {
  test('по ордеру на поиск налоговая с ключами двух органов находит операции человека по меткам, не открывая копий; чужих нет; один орган — ничего', async () => {
    const ann = await w.person('Анна', 'A-500', 300_000), ben = await w.person('Борис', 'A-600', 300_000);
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
    const warrant = signWarrant(court!.a.keys, { to: tax!.a.did, scope: { person: ann.gw.agent.did }, reason: 'дело № 12: операции Анны', ttlMs: 3_600_000 });

    // один орган: ключа набора не собрать — ничего
    const alone = await searchPerson(tax!.a.keys, [members[1]!], warrant, { chainUrl: w.chain.url, from: t0 });
    expect(alone.txs).toEqual([]);
    // два органа (суд и банк дали ключи): найдены ровно операции Анны — две её отправки; копии не открывались
    const found = await searchPerson(tax!.a.keys, [members[0]!, members[2]!], warrant, { chainUrl: w.chain.url, from: t0 });
    expect(found.refused).toEqual([]);
    expect([...found.txs].sort()).toEqual(annTxs.sort());
    expect(found.scanned).toBeGreaterThanOrEqual(3);

    // открыть найденное — отдельный ордер на эти операции
    const open = signWarrant(court!.a.keys, { to: tax!.a.did, scope: { txs: found.txs }, reason: 'дело № 12: открыть найденное', ttlMs: 3_600_000 });
    const r = await disclose(tax!.a.keys, members, open, { chainUrl: w.chain.url });
    expect(r.items.map(i => i.payload.by)).toEqual([ann.gw.agent.did, ann.gw.agent.did]);
    expect(r.items.every(i => i.errors.length === 0)).toBe(true);

    // в журналах органов — что был поиск по ордеру, но не кого искали
    for (const a of [court!, cbank!]) {
      const d = (await a.a.disclosures()).find(x => x.to === tax!.a.did && (x as { search?: boolean }).search);
      expect(d).toBeDefined();
      expect(JSON.stringify(d)).not.toContain(ann.gw.agent.did);
    }
    // ключ метки орган отдаёт только самому человеку: ордер на поиск — только тому, кого назвал ордер
    await expect(searchPerson(ben.gw.agent.keys, members, warrant, { chainUrl: w.chain.url })).resolves.toMatchObject({ txs: [] });
  });
});

describe('несколько юрисдикций в одной сети', () => {
  test('гость из Таиланда платит рублями: копия — органам России (валюта) и Таиланда (его юрисдикция); каждая страна открывает только свою; без копии страны валюты сеть не примет', async () => {
    const guest = await w.person('Somchai', 'A-700', 200_000), host = await w.person('Олег', 'A-800', 100_000);
    const gw = guest.gw.agent.party!.wallet, hw = host.gw.agent.party!.wallet;
    gw.jurisdiction = 'TH';
    const paid = await gw.send(hw.address, 25_000, 'RUB');
    expect(paid).toMatchObject({ ok: true });
    const local = await hw.send(gw.address, 5_000, 'RUB');           // у Олега своей юрисдикции нет: копия — только России
    expect(local).toMatchObject({ ok: true });

    const [ruCourt, ruTax] = w.auditors, [thCourt, thRev] = w.auditorsTH;
    const ru = w.auditors.map(x => ({ did: x.a.did, url: x.url })), th = w.auditorsTH.map(x => ({ did: x.a.did, url: x.url }));
    // Таиланд по своему ордеру открывает операцию своего гражданина
    const thW = signWarrant(thCourt!.a.keys, { to: thRev!.a.did, scope: { txs: [paid.id, local.id] }, reason: 'Thai case 5', ttlMs: 3_600_000 });
    const thR = await disclose(thRev!.a.keys, th, thW, { chainUrl: w.chain.url });
    expect(thR.items.map(i => [i.copy.tx, i.payload.by, i.errors.length])).toEqual([[paid.id, guest.gw.agent.did, 0]]);   // операции Олега Таиланду не открыть
    // Россия — по своему: обе операции в рублях
    const ruW = signWarrant(ruCourt!.a.keys, { to: ruTax!.a.did, scope: { txs: [paid.id, local.id] }, reason: 'дело № 30', ttlMs: 3_600_000 });
    const ruR = await disclose(ruTax!.a.keys, ru, ruW, { chainUrl: w.chain.url });
    expect(ruR.items.map(i => i.copy.tx).sort()).toEqual([paid.id, local.id].sort());
    // ордер чужого суда органы России не исполняют
    const foreign = signWarrant(thCourt!.a.keys, { to: thRev!.a.did, scope: { txs: [local.id] }, reason: 'Thai case 6', ttlMs: 3_600_000 });
    expect((await disclose(thRev!.a.keys, ru, foreign, { chainUrl: w.chain.url })).items).toEqual([]);

    // кошелёк «забыл» копию для страны валюты (только Таиланд) — сеть отказывает
    const cfg = (gw as unknown as { audit: { jurisdictions: { code: string; currencies: string[] }[] } }).audit;
    const saved = cfg.jurisdictions.map(j => j.currencies);
    cfg.jurisdictions.forEach(j => { j.currencies = []; });
    // вывод на открытый счёт: сумма и валюта открыты — сеть видит, чья это валюта
    const r = await gw.withdraw(guest.gw.agent.did, 1_000, 'RUB');
    cfg.jurisdictions.forEach((j, i) => { j.currencies = saved[i]!; });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/юрисдикции валюты: RU/);
  });
});
