// Хранилище (spec 13, ADR 0032): магазин заводит зеркало журнала, индексатор сообщает о нём в выдаче, покупатель
// читает витрину из зеркала, когда магазин недоступен; файлы по отпечатку.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { rmSync } from 'node:fs';
import { putBlob, getBlob, recordId, subscribePossession, possessionErrors, type PossessionProof, type HashId } from '../../aox-core/src/index.ts';
import { beaconAt } from '../../aox-chain/src/index.ts';
import { join } from 'node:path';
import { Storage } from '../../aox-storage/src/index.ts';
import { startWorld, type World } from '../src/world.ts';
import { startServer as nodeServe } from '../../aox-node/src/index.ts';

const dir = new URL('../.test-data/storage/', import.meta.url).pathname;
let w: World, st: Storage, srv: ReturnType<Storage['serve']>, stUrl: string;
beforeAll(async () => {
  rmSync(dir + 'st', { recursive: true, force: true });
  w = await startWorld({ dir, policy: { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 } });
  st = Storage.init(dir + 'st', { owners: [w.shop.node.did, w.agent.did] });
  srv = st.serve({ port: 0 });
  stUrl = `http://127.0.0.1:${srv.port}`;
}, 180_000);
afterAll(() => { srv?.stop(true); w?.stop(); });

describe('хранилище', () => {
  test('магазин заводит зеркало; индексатор сообщает о нём; витрина читается из зеркала, когда магазин недоступен', async () => {
    const shop = w.shop.node, ix = w.indexers[0]!.ix.did;
    const wait = shop.watching(ix);
    const receipt = await shop.useStorage(st.did, stUrl);
    expect(receipt.author).toBe(shop.did);
    const rec = (await shop.log.list()).at(-1)!;
    if (wait) await shop.indexedBy(ix, rec);                         // индексатор принял запись о зеркалах
    const { hits } = await w.agent.searchEverywhere({ schema: 'goods', type: 'commerce.listing', filters: [] });
    const hit = hits.find(h => h.author === shop.did)!;
    expect(hit.mirrors).toEqual([{ did: st.did, url: stUrl }]);
    // магазин «упал»: его адрес не отвечает — журнал из зеркала, подписи магазина проверены
    const r = await w.agent.readLog(shop.did, { url: 'http://127.0.0.1:1', mirrors: hit.mirrors });
    expect(r.from).toBe(st.did);
    expect(r.records.some(x => recordId(x) === hit.id)).toBe(true);
    expect(r.head?.seq).toBe((await shop.log.head())!.seq);
  });

  test('магазин не на связи — индексатор продолжает его журнал через зеркало; вернулся — снова у магазина', async () => {
    const shop = w.shop.node, ix = w.indexers[0]!.ix;
    expect(ix.followingFrom(shop.did)).toBe('author');
    // магазин выключился: обрыв подписки — индексатор сразу переходит на зеркало (по событию обрыва)
    const switched = new Promise<string>(res => { const off = ix.onSource((d, s) => { if (d === shop.did) { off(); res(s); } }); });
    w.shop.server.stop(true);
    expect(await switched).toBe(st.did);
    // пока магазин выключен, его витрина в поиске есть: индексатор держит журнал через зеркало
    const { hits } = await w.agent.searchEverywhere({ schema: 'goods', type: 'commerce.listing', filters: [] });
    expect(hits.some(h => h.author === shop.did)).toBe(true);
    // магазин вернулся: при запуске он снова представляется индексаторам — те переподписываются на него самого
    const back = new Promise<string>(res => { const off = ix.onSource((d, s) => { if (d === shop.did) { off(); res(s); } }); });
    const again = nodeServe(shop, Number(new URL(w.shop.url).port), '127.0.0.1', {});
    try {
      expect(await back).toBe('author');
      await shop.useStorage(st.did, stUrl);                           // и снова просит зеркало забрать новое
      const last = (await shop.log.list()).filter(r => r.type === 'commerce.listing').at(-1)!;
      const rec = await shop.log.append({ type: last.type, schema: last.schema, body: last.body });
      await shop.indexedBy(ix.did, rec);
    } finally { again.stop(true); }
  });

  test('фото товара: загрузка с квитанцией, раздача по отпечатку у любого хранилища', async () => {
    const photo = new TextEncoder().encode('JPEG…'.repeat(5000));
    const rc = await putBlob(stUrl, w.shop.node.keys, st.did, photo, new Date(Date.now() + 30 * 86_400_000));
    expect(await getBlob(stUrl, rc.blob!)).toEqual(photo);
  });
});

describe('доказательство хранения без запроса (spec 13, ADR 0056)', () => {
  test('в сроки из договора хранилище само показывает куски, выбранные маяком сети; потерявшее файл — молчит', async () => {
    const chain = { chain: w.chain.chain, validators: w.trustedChains[0]!.validators };
    const beacon = (at: number, wait = true) => beaconAt(w.chain.url, at, { ...chain, wait }).then(b => b!);
    st.useBeacon(at => beacon(at));
    rmSync(dir + 'bad', { recursive: true, force: true });
    const bad = Storage.init(dir + 'bad', { owners: [w.agent.did] });
    const badSrv = bad.serve({ port: 0 }), badUrl = `http://127.0.0.1:${badSrv.port}`;
    bad.useBeacon(at => beacon(at));
    try {
      const bytes = crypto.getRandomValues(new Uint8Array(300_000));
      const checks = [new Date(Date.now() + 1500), new Date(Date.now() + 3000)];
      const until = new Date(Date.now() + 86_400_000);
      const receipt = await putBlob(stUrl, w.agent.keys, st.did, bytes, until, { checks });
      const r2 = await putBlob(badUrl, w.agent.keys, bad.did, bytes, until, { checks });
      expect(receipt.root).toBe(r2.root);
      rmSync(join(dir + 'bad', 'blobs', receipt.blob!.replace('sha256:', '')));     // недобросовестное хранилище выбросило файл
      // владелец подписан на доказательства — приходят сами, когда сделаны
      const got: PossessionProof[] = [], fromBad: PossessionProof[] = [];
      const all = new Promise<void>(res => { const sub = subscribePossession(stUrl, w.agent.keys, st.did, receipt.blob!, p => { got.push(...p); if (got.length >= 2) { sub.close(); res(); } }); });
      const subBad = subscribePossession(badUrl, w.agent.keys, bad.did, receipt.blob!, p => fromBad.push(...p));
      // после сроков в сети идут блоки (обычные операции): маяк срока — первый блок не раньше него
      for (const c of checks) { await Bun.sleep(Math.max(0, c.getTime() - Date.now()) + 50); await w.mint(w.agent.payTo(), 1); }
      await all;
      subBad.close();
      for (const [i, p] of got.entries()) {
        const b = await beacon(checks[i]!.getTime(), false);
        expect(possessionErrors(p, { storage: st.did, blob: receipt.blob as HashId, root: receipt.root!, size: receipt.size!, check: checks[i]!.toISOString(), beacon: b })).toEqual([]);
        expect(b.time).toBeGreaterThanOrEqual(checks[i]!.getTime());
      }
      expect(got[0]!.chunks.map(c => c.i)).not.toEqual(got[1]!.chunks.map(c => c.i));
      expect(fromBad).toEqual([]);
    } finally { badSrv.stop(true); }
  });
});
