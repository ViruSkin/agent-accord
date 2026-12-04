// Аудит по ордеру (spec 11, ADR 0023): закрытая сделка не видна никому, кроме сторон, — но суд может выдать ордер,
// и тогда налоговая вместе с ещё одним органом откроет именно эту сделку. Один орган не откроет ничего; каждое раскрытие
// записано в журналах органов.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { signWarrant, proximityPair, type HashId } from '../../aox-core/src/index.ts';
import { buildTurnoverReport, verifyTurnoverReport, signTurnover } from '../../aox-chain/src/index.ts';
import { disclose } from '../../aox-auditor/src/index.ts';
import { postListing, quoteListing, buyListing, handOver } from '../../aox-agent/examples/board/board.ts';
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
    const { auditPayloadErrors } = await import('../../aox-chain/src/index.ts');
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
