// Аудит по ордеру (spec 11, ADR 0023): закрытая сделка не видна никому, кроме сторон, — но суд может выдать ордер,
// и тогда налоговая вместе с ещё одним органом откроет именно эту сделку. Один орган не откроет ничего; каждое раскрытие
// записано в журналах органов.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { signWarrant } from '../../aox-core/src/index.ts';
import { disclose } from '../../aox-auditor/src/index.ts';
import { postListing, quoteListing, buyListing } from '../../aox-agent/examples/board/board.ts';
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
