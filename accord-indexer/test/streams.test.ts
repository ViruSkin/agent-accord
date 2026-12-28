// Findings 2 and 3: loss of the trust subscription; a query subscription needs the same payment as search (spec 03).
import { describe, expect, test, afterAll } from 'bun:test';
import { generateKeyPair, subscribeStream, HttpChannel, request, createEnvelope, RT, MT_INDEXER_QUERY_WATCH, MT_INDEXER_QUERY_MATCH, MT_INDEXER_SEARCH, MT_INDEXER_RESULTS,
  type Envelope, type SearchQuery, type Json } from 'accord-core';
import { startServer, SearchAccess, MT_INDEXER_QUERY_CLOSED } from '../src/index.ts';
import { world, url } from './world.ts';

const w = await world('streams');
afterAll(() => w.done());

describe('loss of the subscription to the trust journals (spec 03 §Passport revocations)', () => {
  test('a gap is an explicit event; query subscribers get a close; search is not served until the connection is restored from the known heads', async () => {
    const ix = await w.indexer('trust');
    const srv = await startServer(ix, 0); w.servers.push(srv);
    const schemaId = (await ix.schemas())[0]!.id;
    const n = await w.node();
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 't', size: 7 } });
    await ix.register(n.k.did, n.body);
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 7, max: 7 }] };
    const mine = async () => (await ix.search(q)).response.items.filter(i => i.author === n.k.did).length;
    expect(await mine()).toBe(1);
    // the agent is subscribed to a query
    const agent = generateKeyPair();
    let closedBody: Record<string, Json> | null = null, onClosed!: () => void;
    const closed = new Promise<void>(res => { onClosed = res; });
    const s = subscribeStream(url(srv), agent, ix.did, MT_INDEXER_QUERY_WATCH, q as unknown as Json, {
      onEvent: (e: Envelope) => { if (e.type === MT_INDEXER_QUERY_CLOSED) { closedBody = e.body as Record<string, Json>; s.close(); onClosed(); } } });
    await s.ready;                                                               // the stream is open (watching) — from here on only events
    const lost = new Promise<string>(res => { const off = ix.onTrustLost(why => { off(); res(why); }); });
    const port = w.stateSrv.port!;
    w.stateSrv.stop(true);                                                       // the connection to the accreditor was lost
    expect(await lost).toMatch(/was lost/);
    await closed;
    expect(closedBody!.reason).toMatch(/trust view/);
    expect(closedBody!.sent).toBe(0);
    expect(ix.trustBroken()).not.toBeNull();
    // during the gap the verifier revokes the passport; the indexer did not see it — the old data must not be served
    await w.verLog.append({ type: RT.credentialRevoke, body: { credential: n.credential.id, reason: 'during the gap' } });
    await expect(ix.search(q)).rejects.toThrow(/unavailable/);
    // the accreditor is online again: the next request restores the subscription from the known heads and catches up with the revocation
    w.serveLog(w.state, w.stateLog, port);
    const restored = new Promise<void>(res => { const off = ix.onTrustRestored(() => { off(); res(); }); });
    expect(await mine()).toBe(0);
    await restored;
    expect(ix.trustBroken()).toBeNull();
  });
});

describe('a query subscription requires payment for search (spec 03 §Search subscription)', () => {
  test('without a pass — payment_required; opening consumes a search; the end of the pass closes the stream explicitly', async () => {
    const ix = await w.indexer('paid', { require_credential: null, required_claims: [] });
    const access = new SearchAccess(ix, { free_per_hour: null, plans: [
      { id: 'two', title: 'Two searches', period_ms: 3_600_000, price: { amount: 10, currency: 'THB' }, searches: 2 },
      { id: 'short', title: 'Moment', period_ms: 400, price: { amount: 1, currency: 'THB' }, searches: null },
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
    // no pass — no subscription (the stream used to open for free)
    const free = generateKeyPair();
    await expect(watch(free).ready).rejects.toThrow(/payment_required/);
    // a pass for 2 searches: the subscription is one search, the page is the second, then both search and subscription are refused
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
    // a match arrives in the paid subscription and is numbered
    const n = await w.node();
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'p', size: 9 } });
    await ix.register(n.k.did, { url: n.body.url });
    await matched;
    expect(matches.map(m => (m.body as { n: number }).n)).toEqual([1]);
    // a short pass: the stream is closed exactly at the end of the term — with an event, not silently
    const brief = generateKeyPair();
    access.issue(brief.did, 'short');
    const ended = new Promise<Record<string, Json>>(res => { const b = watch(brief, e => { if (e.type === MT_INDEXER_QUERY_CLOSED) res(e.body as Record<string, Json>); }); void b.ready; });
    expect(String((await ended).reason)).toMatch(/the pass has expired/);
  });
});
