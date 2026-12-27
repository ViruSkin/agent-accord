// Хранилище (spec 13, ADR 0032): магазин заводит зеркало журнала, индексатор сообщает о нём в выдаче, покупатель
// читает витрину из зеркала, когда магазин недоступен; файлы по отпечатку.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { rmSync } from 'node:fs';
import { putBlob, getBlob, recordId, subscribePossession, possessionErrors, signWarrant, removeByWarrant, generateKeyPair, fetchLog, HttpChannel, RT_STORAGE_REMOVED, type PossessionProof, type HashId } from '../../accord-core/src/index.ts';
import { beaconAt } from '../../accord-chain/src/index.ts';
import { join } from 'node:path';
import { Storage } from '../../accord-storage/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { Party } from '../../accord-chain/src/index.ts';
import { StorageDesk } from '../../accord-storage/examples/contract/storage-desk.ts';
import { hireStorage } from '../../accord-agent/examples/storage/contract.ts';
import { startServer as nodeServe } from '../../accord-node/src/index.ts';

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
        expect(possessionErrors(p, { storage: st.did, owner: w.agent.did, blob: receipt.blob as HashId, root: receipt.root!, size: receipt.size!, check: checks[i]!.toISOString(), beacon: b })).toEqual([]);
        expect(b.time).toBeGreaterThanOrEqual(checks[i]!.getTime());
      }
      expect(got[0]!.chunks.map(c => c.i)).not.toEqual(got[1]!.chunks.map(c => c.i));
      expect(fromBad).toEqual([]);
    } finally { badSrv.stop(true); }
  });
});

describe('договор хранения (storage/v0, ADR 0058)', () => {
  test('оплата за каждый срок — по доказательству к сроку; хранилище без файла денег не получает, владельцу всё возвращается', async () => {
    const vals = w.trustedChains[0]!.validators;
    const beacon = (at: number) => beaconAt(w.chain.url, at, { chain: w.chain.chain, validators: vals, wait: true }).then(b => b!);
    const arbiters = w.arbiters.map(x => ({ did: x.a.did, url: x.url }));
    const mk = async (name: string) => {
      rmSync(dir + name, { recursive: true, force: true });
      const s = Storage.init(dir + name, { owners: [w.agent.did] });
      const party = await Party.open({ dir: join(dir + name, 'chain'), keys: s.keys, url: w.chain.url, chain: w.chain.chain });
      await w.mint(party.address, 50_000); await party.wallet.waitBalance(CUR, 50_000);       // на залог
      const desk = new StorageDesk(s, party, { chains: [w.chain.did], price_per_check: { amount: 5_000, currency: CUR }, stake: { amount: 20_000, currency: CUR }, arbiters: arbiters.map(a => a.did), arbiter_fee_max: 5_000 });
      s.useBeacon(beacon);
      const srv = s.serve({ port: 0, extra: desk.handlers() });
      return { s, party, desk, srv, ref: { did: s.did, url: `http://127.0.0.1:${srv.port}` } };
    };
    const good = await mk('st-good'), bad = await mk('st-bad');
    try {
      const times = { checks_ms: [4_000, 8_000], window_ms: 4_000, review_ms: 60_000 };
      const accepted: number[] = [];
      let done!: () => void;
      const allAccepted = new Promise<void>(r => { done = r; });
      const g = await hireStorage(w.agent, good.ref, crypto.getRandomValues(new Uint8Array(50_000)), { ...times, chain: w.chain, validators: vals, maxPerCheck: 10_000, arbiters,
        onAccepted: k => { accepted.push(k); if (accepted.length === 2) done(); } });
      const before = good.party.wallet.balance(CUR);
      // недобросовестное: получило файл и выбросило его
      const b = await hireStorage(w.agent, bad.ref, crypto.getRandomValues(new Uint8Array(50_000)), { ...times, chain: w.chain, validators: vals, maxPerCheck: 10_000, arbiters });
      rmSync(join(dir + 'st-bad', 'blobs', b.receipt.blob!.replace('sha256:', '')));
      const badClosed = new Promise<void>(r => { const off = w.agent.party!.on(e => { if (e.escrow === b.id && w.agent.party!.deal(b.id)?.closed) { off(); r(); } }); });
      await allAccepted;
      expect(accepted.sort()).toEqual([0, 1]);
      await good.party.wallet.waitBalance(CUR, before + 10_000);            // оба срока оплачены (залог тоже вернулся)
      await badClosed;                                                      // сроки прошли без доказательств — сделка закрыта возвратом
      // залог вернулся, оплаты нет: у хранилища ровно то, что было (сроки отменены, деньги — владельцу)
      await bad.party.wallet.waitBalance(CUR, 50_000);
      expect(bad.party.wallet.balance(CUR)).toBe(50_000);
      expect(w.agent.party!.deal(b.id)!.facts.some(f => f.event.startsWith('held_'))).toBe(false);
      expect(bad.s.proofs(b.receipt.blob!)).toEqual([]);
      g.stop(); b.stop();
    } finally { good.srv.stop(true); bad.srv.stop(true); good.party.close(); bad.party.close(); }
  });
});

describe('удаление по решению суда (spec 13, ADR 0061)', () => {
  test('ордер доверенного суда: файл больше не отдаётся (451), запись журнала в зеркале — заглушкой; исполнение видно в журнале хранилища', async () => {
    const court = generateKeyPair(), fake = generateKeyPair();
    rmSync(dir + 'st-court', { recursive: true, force: true });
    const s = Storage.init(dir + 'st-court', { owners: [w.shop.node.did, w.agent.did], courts: [court.did] });
    const sv = s.serve({ port: 0 }), url = `http://127.0.0.1:${sv.port}`;
    // магазин на связи (прошлый тест его выключал): зеркало забирает журнал у него
    const shopSrv = nodeServe(w.shop.node, Number(new URL(w.shop.url).port), '127.0.0.1', {});
    try {
      const shop = w.shop.node;
      const photo = new TextEncoder().encode('чужое фото без согласия'.repeat(200));
      const rc = await putBlob(url, w.agent.keys, s.did, photo, new Date(Date.now() + 86_400_000));
      await shop.useStorage(s.did, url);
      const target = (await shop.log.list()).find(r => r.type === 'commerce.listing')!;
      const id = recordId(target);
      const scope = { remove: { blobs: [rc.blob!], records: [id], author: shop.did } };
      // не суд хранилища и не этому хранилищу — не исполняется
      await expect(removeByWarrant(url, w.agent.keys, s.did, signWarrant(fake, { to: s.did, scope, reason: 'просьба', ttlMs: 60_000 }))).rejects.toThrow(/суд/);
      await expect(removeByWarrant(url, w.agent.keys, s.did, signWarrant(court, { to: st.did, scope, reason: 'решение', ttlMs: 60_000 }))).rejects.toThrow(/не на удаление/);
      // ордер суда доставляет кто угодно (здесь — сам человек, чьё фото): подпись суда решает
      const warrant = signWarrant(court, { to: s.did, scope, reason: 'решение суда: фото без согласия, карточка с ним', ttlMs: 60_000 });
      const rec = await removeByWarrant(url, w.agent.keys, s.did, warrant);
      expect(rec.type).toBe(RT_STORAGE_REMOVED);
      const r = await fetch(`${url}/blob/${rc.blob}`);
      expect(r.status).toBe(451);
      await expect(putBlob(url, w.agent.keys, s.did, photo, new Date(Date.now() + 86_400_000))).rejects.toThrow(/суд/);
      // зеркало: на месте записи — заглушка, цепочка сходится, содержимого нет
      const got = await w.agent.readLog(shop.did, { url: 'http://127.0.0.1:1', mirrors: [{ did: s.did, url }] });
      expect(got.from).toBe(s.did);
      expect(got.head?.seq).toBe((await shop.log.head())!.seq);              // вся цепочка — из зеркала
      expect(got.records.some(x => recordId(x) === id)).toBe(false);
      expect(s.entries(shop.did).some(e => (e as { id?: string; redacted?: boolean }).redacted && (e as { id: string }).id === id)).toBe(true);
      // журнал хранилища: кто угодно видит, по какому ордеру и что удалено
      const { records } = await fetchLog(new HttpChannel(url), w.agent.keys, s.did);
      expect(records.filter(x => x.type === RT_STORAGE_REMOVED).map(x => (x.body as { warrant: { sig: string } }).warrant.sig)).toEqual([warrant.sig]);
    } finally { sv.stop(true); shopSrv.stop(true); }
  });
});
