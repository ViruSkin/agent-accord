// Находки 2 и 3: обрыв подписки доверия; подписка на запрос — по той же оплате, что поиск (spec 03).
import { describe, expect, test, afterAll } from 'bun:test';
import { generateKeyPair, subscribeStream, HttpChannel, request, createEnvelope, RT, MT_INDEXER_QUERY_WATCH, MT_INDEXER_QUERY_MATCH, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS,
  type Envelope, type SearchQuery, type Json } from 'accord-core';
import { startServer, SearchAccess, MT_INDEXER_QUERY_CLOSED } from '../src/index.ts';
import { world, url } from './world.ts';

const w = await world('streams');
afterAll(() => w.done());

describe('обрыв подписки на журналы доверия (spec 03 §Отзывы паспортов)', () => {
  test('разрыв — явное событие; подписчики на запрос получают закрытие; поиск не выдаётся, пока связь не восстановлена от известных голов', async () => {
    const ix = await w.indexer('trust');
    const srv = await startServer(ix, 0); w.servers.push(srv);
    const schemaId = (await ix.schemas())[0]!.id;
    const n = await w.node();
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 't', size: 7 } });
    await ix.register(n.k.did, n.body);
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 7, max: 7 }] };
    const mine = async () => (await ix.search(q)).response.items.filter(i => i.author === n.k.did).length;
    expect(await mine()).toBe(1);
    // агент подписан на запрос
    const agent = generateKeyPair();
    let closedBody: Record<string, Json> | null = null, onClosed!: () => void;
    const closed = new Promise<void>(res => { onClosed = res; });
    const s = subscribeStream(url(srv), agent, ix.did, MT_INDEXER_QUERY_WATCH, q as unknown as Json, {
      onEvent: (e: Envelope) => { if (e.type === MT_INDEXER_QUERY_CLOSED) { closedBody = e.body as Record<string, Json>; s.close(); onClosed(); } } });
    await s.ready;                                                               // поток открыт (watching) — дальше только события
    const lost = new Promise<string>(res => { const off = ix.onTrustLost(why => { off(); res(why); }); });
    const port = w.stateSrv.port!;
    w.stateSrv.stop(true);                                                       // связь с аккредитором оборвалась
    expect(await lost).toMatch(/оборвалась/);
    await closed;
    expect(closedBody!.reason).toMatch(/картина доверия/);
    expect(closedBody!.sent).toBe(0);
    expect(ix.trustBroken()).not.toBeNull();
    // в разрыв верификатор отзывает паспорт; индексатор этого не видел — выдавать старое нельзя
    await w.verLog.append({ type: RT.credentialRevoke, body: { credential: n.credential.id, reason: 'в разрыв' } });
    await expect(ix.search(q)).rejects.toThrow(/unavailable/);
    // аккредитор снова на связи: следующий запрос восстанавливает подписку от известных голов и догоняет отзыв
    w.serveLog(w.state, w.stateLog, port);
    const restored = new Promise<void>(res => { const off = ix.onTrustRestored(() => { off(); res(); }); });
    expect(await mine()).toBe(0);
    await restored;
    expect(ix.trustBroken()).toBeNull();
  });
});

describe('подписка на запрос требует оплаты поиска (spec 03 §Подписка на поиск)', () => {
  test('без пропуска — payment_required; открытие списывает поиск; конец пропуска — явное закрытие потока', async () => {
    const ix = await w.indexer('paid', { require_credential: null, required_claims: [] });
    const access = new SearchAccess(ix, { free_per_hour: null, plans: [
      { id: 'two', title: 'Два поиска', period_ms: 3_600_000, price: { amount: 10, currency: 'THB' }, searches: 2 },
      { id: 'short', title: 'Миг', period_ms: 400, price: { amount: 1, currency: 'THB' }, searches: null },
    ] });
    await access.use();
    const srv = await startServer(ix, 0); w.servers.push(srv);
    const schemaId = (await ix.schemas())[0]!.id;
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 9, max: 9 }] };
    const watch = (k: ReturnType<typeof generateKeyPair>, onEvent: (e: Envelope) => void = () => {}) => {
      const s = subscribeStream(url(srv), k, ix.did, MT_INDEXER_QUERY_WATCH, q as unknown as Json, { onEvent });
      w.servers.push({ stop: () => s.close() });
      return s;
    };
    const search = (k: ReturnType<typeof generateKeyPair>) => request(new HttpChannel(url(srv)), k, createEnvelope(k, { to: ix.did, type: MT_INDEXER_SEARCH, body: q as unknown as Json }), MT_INDEXER_RESULTS);
    // без пропуска — подписки нет (раньше поток открывался бесплатно)
    const free = generateKeyPair();
    await expect(watch(free).ready).rejects.toThrow(/payment_required/);
    // пропуск на 2 поиска: подписка — один поиск, страница — второй, дальше отказ и поиску, и подписке
    const holder = generateKeyPair();
    access.issue(holder.did, 'two');
    const matches: Envelope[] = [];
    let onMatch!: () => void;
    const matched = new Promise<void>(res => { onMatch = res; });
    const s = watch(holder, e => { if (e.type === MT_INDEXER_QUERY_MATCH) { matches.push(e); onMatch(); } });
    await s.ready;
    expect(access.pass(holder.did)!.used).toBe(1);
    await search(holder);
    expect(access.pass(holder.did)!.used).toBe(2);
    await expect(search(holder)).rejects.toThrow(/payment_required/);
    await expect(watch(holder).ready).rejects.toThrow(/payment_required/);
    // совпадение приходит в оплаченную подписку и пронумеровано
    const n = await w.node();
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'p', size: 9 } });
    await ix.register(n.k.did, { url: n.body.url });
    await matched;
    expect(matches.map(m => (m.body as { n: number }).n)).toEqual([1]);
    // короткий пропуск: поток закрывается ровно в конце срока — событием, а не молча
    const brief = generateKeyPair();
    access.issue(brief.did, 'short');
    const ended = new Promise<Record<string, Json>>(res => { const b = watch(brief, e => { if (e.type === MT_INDEXER_QUERY_CLOSED) res(e.body as Record<string, Json>); }); void b.ready; });
    expect(String((await ended).reason)).toMatch(/срок пропуска истёк/);
  });
});
