// End-to-end "digital subscriptions" scenarios (media/v0, ADR 0017): online cinema (subscription and rental), music (buying
// a track forever), a channel (subscriber-only posts), renewal at the end of the period without the person, cancellation, price increase.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { request, createEnvelope, HttpChannel, holderProofFromQr, type Json } from '../../accord-core/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import { subscribe, cancelSubscription, purchase, play, readPosts, onRenewalProblem, subscription, fieldsOf } from '../../accord-agent/examples/media/media.ts';
import { ACCESS_TYPE } from '../../accord-agent/examples/media/profile.ts';
import { startMediaWorld, type MediaWorld } from '../src/media-world.ts';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
import { HitBook } from '../../accord-gateway/src/tools.ts';
import { mediaTools } from '../../accord-gateway/examples/media/media.ts';
import { stopRenewals } from '../../accord-agent/examples/media/media.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let w: MediaWorld;
// a world day is 5 s: a 3-day subscription is 15 s; the channel key changes every 2 days, 10 s; a 48 h rental is 10 s.
// It cannot be shorter: under load a purchase (shielded money proofs) takes seconds, and the period would end before the issue.
beforeAll(async () => {
  w = await startMediaWorld({ dir: new URL('../.test-data/media/', import.meta.url).pathname, day_ms: 5000, tune: (k, f) => {
    if (k === 'video') f.plans[0]!.period_days = 3;
    if (k === 'channel') { f.plans[0]!.period_days = 3; f.key_epoch_days = 2; }
  } });
}, 180_000);
afterAll(() => w?.stop());
const accesses = (a: Agent) => a.documents.list(ACCESS_TYPE);

describe('digital subscriptions', () => {
  test('online cinema: a subscription gives the catalog; the new release is not included — rent it; the rental ended — no more watching', async () => {
    const ira = await w.person('Ira', 1_000_000);
    await subscribe(ira, w.svc.video.ref, 'base', { chain: w.chain, maxPrice: 50_000 });
    expect((await play(ira, w.svc.video.ref, 'f-river')).content).toContain('Quiet River');
    await expect(play(ira, w.svc.video.ref, 'f-new')).rejects.toThrow(/not included/);
    const rent = await purchase(ira, w.svc.video.ref, { item: 'f-new' }, { chain: w.chain });
    expect(fieldsOf(rent.access).kind).toBe('rental');
    expect((await play(ira, w.svc.video.ref, 'f-new')).content).toContain('New Release');
    cancelSubscription(ira, w.svc.video.ref.did);
    await sleep(Date.parse(fieldsOf(rent.access).until) - Date.now() + 300);
    await expect(play(ira, w.svc.video.ref, 'f-new')).rejects.toThrow();
  });

  test('the subscription renews itself exactly at the end of the period; cancelled — no next period, access ends', async () => {
    const oleg = await w.person('Oleg', 1_000_000);
    const provider = w.svc.video.org.node.party!;
    await Promise.all([oleg.party!.idle(), provider.idle()]);
    const p0 = w.bal(provider);
    await subscribe(oleg, w.svc.video.ref, 'base', { chain: w.chain, maxPrice: 50_000 });
    const until1 = subscription(oleg, w.svc.video.ref.did)!.until;
    // the agent renews by itself at the deadline: we wait for the second access document — the issue event at the agent
    await new Promise<void>(res => { const off = oleg.party!.on(e => { if (e.kind === 'fact' && (e.change.fact as { event?: string }).event === 'issued' && accesses(oleg).length >= 1) { off(); res(); } }); });
    await sleep(500);
    await oleg.fetchDocuments(w.svc.video.ref.did, w.svc.video.ref.url);
    const all = accesses(oleg).map(fieldsOf).sort((a, b) => a.from.localeCompare(b.from));
    expect(all).toHaveLength(2);
    expect(all[1]!.from).toBe(until1);                                   // back to back with the previous period
    cancelSubscription(oleg, w.svc.video.ref.did);
    await Promise.race([provider.wallet.waitUntil(() => w.bal(provider) === p0 + 2 * 39_900), sleep(15_000)]);
    expect(w.bal(provider)).toBe(p0 + 2 * 39_900);
    await sleep(Date.parse(all[1]!.until) - Date.now() + 500);
    expect(accesses(oleg)).toHaveLength(2);                              // there is no third period
    await expect(play(oleg, w.svc.video.ref, 'f-river')).rejects.toThrow();
  });

  test('music: a track forever, without a subscription; another track — no; someone else\'s forwarded code does not work', async () => {
    const anya = await w.person('Anya', 500_000), kolya = await w.person('Kolya', 0);
    const buy = await purchase(anya, w.svc.music.ref, { item: 't-morning' }, { chain: w.chain });
    expect(fieldsOf(buy.access).kind).toBe('purchase');
    expect((await play(anya, w.svc.music.ref, 't-morning')).content).toContain('Morning');
    await expect(play(anya, w.svc.music.ref, 't-road')).rejects.toThrow(/not included/);
    // Anya forwarded her code to Kolya: the code is issued to Anya — the service will not serve Kolya
    const code = holderProofFromQr(anya.holderCode(buy.access.document.id, anya.did));
    await expect(request(new HttpChannel(w.svc.music.ref.url), kolya.keys, createEnvelope(kolya.keys, { to: w.svc.music.ref.did, type: 'media.play', body: { item: 't-morning', proof: code as unknown as Json } }), 'media.play')).rejects.toThrow(/not issued to you/);
  });

  test('channel: posts are encrypted in a public journal; the archive is open to a subscriber; after the subscription ends new posts do not open, old ones do', async () => {
    const ch = w.svc.channel.s;
    await ch.post('First post: for subscribers only');
    const lena = await w.person('Lena', 500_000), stranger = await w.person('Passer-by', 0);
    const sub = await subscribe(lena, w.svc.channel.ref, 'channel', { chain: w.chain, maxPrice: 50_000 });
    cancelSubscription(lena, w.svc.channel.ref.did);
    expect((await readPosts(lena, w.svc.channel.ref)).map(p => p.text)).toEqual(['First post: for subscribers only']);
    expect((await readPosts(stranger, w.svc.channel.ref)).map(p => p.text)).toEqual([null]);
    // we wait for the start of a key period that lies entirely after the end of the subscription
    const epochMs = 2 * w.day_ms, until = Date.parse(fieldsOf(sub.access).until);
    await sleep(Math.ceil(until / epochMs) * epochMs - Date.now() + 200);
    await ch.post('Second post: the subscription has already ended');
    expect((await readPosts(lena, w.svc.channel.ref)).map(p => p.text)).toEqual(['First post: for subscribers only', null]);
  });

  test('price increase: the agent does not renew by itself but asks the person', async () => {
    const max = await w.person('Max', 500_000);
    const asked = new Promise<{ reason: string }>(r => { const off = onRenewalProblem(e => { if (e.service === w.svc.video.ref.did) { off(); r(e); } }); });
    await subscribe(max, w.svc.video.ref, 'base', { chain: w.chain, maxPrice: 40_000 });
    w.svc.video.s.setPrice('base', { amount: 45_000, currency: 'RUB' });
    expect((await asked).reason).toMatch(/above the approved/);
    expect(subscription(max, w.svc.video.ref.did)!.active).toBe(false);
    expect(accesses(max)).toHaveLength(1);
    w.svc.video.s.setPrice('base', { amount: 39_900, currency: 'RUB' });   // restore the price for the next scenarios
  });

  test('through the gateway: the AI subscribes to the cinema and the channel, plays a film, rents a new release, reads the channel, cancels', async () => {
    const gw = await Gateway.init(w.dir + 'gateway');
    await gw.agent.addIndexer(w.mediaIndexer.ix.did, w.mediaIndexer.url);
    const srv = await startGateway(gw, { port: 0, chain: w.chain });
    try {
      await w.mint(gw.agent.payTo(), 1_000_000);
      await gw.agent.party!.wallet.waitBalance('RUB', 1_000_000);
      const book = new HitBook();
      const tools = mediaTools({ chain: w.chain })(gw, book);
      const run = async (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
      let seq = gw.lastSeq();
      const next = async (pred: (e: any) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; if (pred(e)) return e as any; } };
      const confirm = async (c: string) => { await gw.decide(c, true); const d = await next(e => (e.kind === 'action.done' || e.kind === 'action.failed') && e.data.id === c); if (d.kind !== 'action.done') throw new Error(`action not completed: ${JSON.stringify(d.data)}`); return d.data.result; };
      const find = async (type: string, f: { path: string; op: 'eq'; value: string }) => book.put((await gw.agent.searchEverywhere({ schema: 'media', type, filters: [f] })).hits[0]!);
      const video = await find('media.service', { path: 'kind', op: 'eq', value: 'video' });
      const sub = await run('media_subscribe', { hit: video, plan: 'base' });
      expect(sub.summary.renew_up_to).toBe(39_900);                        // consent to renewal — at the current price
      await confirm(sub.confirmation);
      expect((await run('media_play', { hit: await find('media.item', { path: 'code', op: 'eq', value: 'f-north' }) })).content).toContain('Northern');
      const fresh = await find('media.item', { path: 'code', op: 'eq', value: 'f-new' });
      await expect(run('media_play', { hit: fresh })).rejects.toThrow(/not included/);
      await confirm((await run('media_buy', { hit: fresh })).confirmation);
      expect((await run('media_play', { hit: fresh })).content).toContain('New Release');
      const channel = await find('media.service', { path: 'kind', op: 'eq', value: 'channel' });
      await confirm((await run('media_subscribe', { hit: channel, plan: 'channel' })).confirmation);
      await w.svc.channel.s.post('Post for gateway subscribers');
      expect((await run('media_posts', { hit: channel })).posts.map((p: { text: string | null }) => p.text)).toContain('Post for gateway subscribers');
      await confirm((await run('media_cancel', { hit: video })).confirmation);
      await confirm((await run('media_cancel', { hit: channel })).confirmation);
      // a period in this world is seconds: the subscription could legitimately renew before the cancellation, so we check exactly what is available, without repeats
      expect([...new Set((await run('media_list', {})).access.map((a: { kind: string; plan?: string; item?: string }) => `${a.kind}:${a.plan ?? a.item}`))].sort()).toEqual(['rental:f-new', 'subscription:base', 'subscription:channel']);
    } finally { stopRenewals(gw.agent); srv.stop(true); gw.agent.close(); }
  });
});
