// Смена ключей (spec 01 §Смена ключей, ADR 0022): человек меняет ключи по запасному секрету — did, паспорт, журнал,
// объявления и кошелёк те же; укравший прежние ключи больше ничего от его имени не сделает.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { join } from 'node:path';
import { keyPairFromSeed, createEnvelope, request, HttpChannel, loadKeyFile, MT_INDEXER_SEARCH, RT_KEYS_ROTATED, type Json } from '../../accord-core/src/index.ts';
import { Wallet } from '../../accord-chain/src/index.ts';
import { postListing } from '../../accord-agent/examples/board/board.ts';
import { SCHEMA, LISTING } from '../../accord-agent/examples/board/profile.ts';
import { startBoardWorld, type BoardWorld } from '../src/board-world.ts';

let w: BoardWorld;
beforeAll(async () => { w = await startBoardWorld({ dir: new URL('../.test-data/keys/', import.meta.url).pathname }); }, 180_000);
afterAll(() => w?.stop());

describe('смена ключей', () => {
  test('сменил ключи — всё своё при нём; прежние ключи у вора бесполезны', async () => {
    const ann = await w.person('Ася', 'K-100', 100_000), bob = await w.person('Богдан', 'K-200', 0);
    const a = ann.gw.agent, did = a.did;
    const listing = (title: string) => postListing(a, w.boardRef, { title, price: { amount: 50_000, currency: 'RUB' }, deals: ['direct'] }, { chain: w.chain, publicUrl: ann.url });
    expect((await listing('Фотоаппарат плёночный')).accepted).toBe(true);
    const address = JSON.stringify(a.payTo());
    // вор унёс копию нынешних ключей (но не запасной секрет — он лежит отдельно)
    const stolen = keyPairFromSeed(a.keys.secretKey, { next: a.keys.keyset.next });
    expect(stolen.did).toBe(did);

    const { rotation, record } = await a.rotateKeys();
    expect(rotation.n).toBe(1);
    expect(record.type).toBe(RT_KEYS_ROTATED);
    expect(a.did).toBe(did);

    // после смены: паспорт, залог из того же кошелька, площадка принимает новые подписи
    const before = w.bal(a.party);
    expect((await listing('Объектив светосильный')).accepted).toBe(true);
    expect(w.bal(a.party)).toBe(before - 1000);
    // прежнее объявление (подписано старым набором до смены) — на месте
    const found = (await bob.gw.agent.searchEverywhere({ schema: SCHEMA, type: LISTING, text: 'фотоаппарат' })).hits;
    expect(found.map(h => h.author)).toEqual([did]);

    // вор: запрос площадке прежними ключами — отвергнут
    const schema = a.indexers().find(i => i.did === w.boardRef.did)!.schemas.find(s => s.name === SCHEMA)!;
    const env = createEnvelope(stolen, { to: w.boardRef.did, type: MT_INDEXER_SEARCH, body: { v: 0, schema: schema.id, type: LISTING } as unknown as Json });
    await expect(request(new HttpChannel(w.boardUrl), stolen, env)).rejects.toThrow();
    // а тот же запрос новыми ключами — проходит
    await request(new HttpChannel(w.boardUrl), a.keys, createEnvelope(a.keys, { to: w.boardRef.did, type: MT_INDEXER_SEARCH, body: { v: 0, schema: schema.id, type: LISTING } as unknown as Json }));

    // после перезапуска: ключи из файла — тот же did, новый набор, тот же адрес кошелька
    const again = loadKeyFile(join(a.dir, 'keys.json'));
    expect([again.did, again.gen]).toEqual([did, 1]);
    expect(JSON.stringify(new Wallet(again).address)).toBe(address);
  });
});
