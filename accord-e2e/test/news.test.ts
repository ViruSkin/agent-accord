// End-to-end "news" scenarios (news/v0, ADR 0020): sources are newsrooms with their own journals; a person subscribes to
// a source directly and to a topic with a query to the indexer; one event from different sources is one card with the number
// of independent confirmations; corrections are visible as history; comments, reactions and checks are core responses to someone else's record.
import { drawnArbiter } from '../../accord-chain/src/index.ts';
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { recordId, RESPONSES_SCHEMA_NAME, RT_CHECK, fileHash, signCapture, captureToken, type Json, type RecordId, type SignedRecord } from '../../accord-core/src/index.ts';
import { followSource, searchNews, watchNews, groupEvents, history, respond, discussion, reportFact, translations, readStory, setBudget, budget, capturesOf, witnessBond, activeBond, complainNews, NeedsConsent } from '../../accord-agent/examples/news/news.ts';
import { FACT, STORY } from '../../accord-agent/examples/news/profile.ts';
import type { Hit } from '../../accord-agent/src/index.ts';
import { HitBook } from '../../accord-gateway/src/tools.ts';
import { newsTools } from '../../accord-gateway/examples/news/news.ts';
import type { ResponseSeen } from '../../accord-node/examples/news/newsroom.ts';
import { startNewsWorld, CITY, NEAR, FAR, type NewsWorld, type Reader, type Source } from '../src/news-world.ts';

let w: NewsWorld;
let A: Source, A2: Source, B: Source, C: Source, P: Source, checker: Source;
beforeAll(async () => {
  w = await startNewsWorld({ dir: new URL('../.test-data/news/', import.meta.url).pathname, tune: f => { f.rules.comments_per_hour = 3; f.rules.witness_facts_per_hour = 2; } });
  A = await w.source('a', 'Morning newsroom', '1000000000001');
  A2 = await w.source('a2', 'Morning newsroom', '1000000000001');        // a second node of the same newsroom
  B = await w.source('b', 'City alert service', '1000000000002');
  C = await w.source('c', 'Overview aggregator', '1000000000003');
  checker = await w.source('check', 'Fact fact-checkers', '1000000000004');
  P = await w.source('p', 'Example business newspaper', '1000000000005', { paid: true });
}, 240_000);
afterAll(() => w?.stop());

const until = <T>(f: (resolve: (v: T) => void) => void) => new Promise<T>(f);
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const byCode = (hs: Hit[], code: string) => hs.find(h => (h.record.body as { code: string }).code === code);

describe('news', () => {
  test('a source directly: a fact arrives at once; a correction is a new version, the old one is visible; a withdrawal — gone from the feed, but in the history', async () => {
    const r = await w.reader('Olya', 'N-100');
    await followSource(r.gw.agent, A.url);
    const changed = until<void>(res => { const off = r.gw.agent.nodes.onChange(() => { off(); res(); }); });
    await A.room.report({ code: 'a-1', what: 'Bridge under repair, one lane closed', kind: 'transport.roadworks', topics: ['transport'], zone: NEAR, place: 'North Bridge' });
    await changed;
    const mine = await searchNews(r.gw.agent, {});
    expect(mine.map(h => (h.record.body as { what: string }).what)).toContain('Bridge under repair, one lane closed');

    const next = until<void>(res => { const off = r.gw.agent.nodes.onChange(() => { off(); res(); }); });
    await A.room.correct(FACT, 'a-1', { what: 'Bridge under repair, two lanes closed' }, 'number of lanes corrected');
    await next;
    const hit = byCode(await searchNews(r.gw.agent, {}), 'a-1')!;
    expect((hit.record.body as { what: string }).what).toBe('Bridge under repair, two lanes closed');
    const v = await history(r.gw.agent, hit);
    expect(v.map(x => x.text)).toEqual(['Bridge under repair, one lane closed', 'Bridge under repair, two lanes closed']);
    expect(v[1]!.note).toBe('number of lanes corrected');

    const gone = until<void>(res => { const off = r.gw.agent.nodes.onChange(() => { off(); res(); }); });
    await A.room.withdraw(FACT, 'a-1', 'the repair is postponed');
    await gone;
    expect(byCode(await searchNews(r.gw.agent, {}), 'a-1')).toBeUndefined();
    expect((await history(r.gw.agent, hit)).map(x => x.status)).toEqual(['published', 'published', 'withdrawn']);
  });

  test('a topic by query: the indexer sends what is new for the topic and the place of the event; not another topic or another district', async () => {
    const r = await w.reader('Petya', 'N-200');
    const got: Hit[] = [];
    let wake!: () => void;
    const arrived = new Promise<void>(res => { wake = res; });
    const watch = watchNews(r.gw.agent, { topics: ['utilities'], near: { ...CITY, radius_m: 5_000 } }, h => { got.push(h); wake(); });
    await watch.ready;
    await w.accepted(B.node, B.room.report({ code: 'b-far', what: 'No water in a village outside the city', kind: 'utilities.water', topics: ['utilities'], zone: FAR }));
    await w.accepted(B.node, B.room.report({ code: 'b-other', what: 'Concert in the square', kind: 'culture.concert', topics: ['culture'], zone: NEAR }));
    await w.accepted(B.node, B.room.report({ code: 'b-near', what: 'Water is off until 18:00', kind: 'utilities.water', topics: ['utilities'], zone: NEAR }));
    await arrived;
    watch.close();
    expect(got.map(h => (h.record.body as { code: string }).code)).toEqual(['b-near']);
    expect(got[0]!.claims.legal_name).toBe('City alert service');
  });

  test('one event — one card: independent sources by anchors; a second node of the same newsroom and a retelling do not count', async () => {
    const r = await w.reader('Rita', 'N-300');
    const at = ago(30), ev = { kind: 'weather.storm', topics: ['weather'], happened_at: at, zone: CITY };
    const fa = await w.accepted(A.node, A.room.report({ code: 'storm-a', what: 'A hurricane brought down trees in the center', ...ev }));
    await w.accepted(B.node, B.room.report({ code: 'storm-b', what: 'Storm warning, wind up to 25 m/s', ...ev, zone: NEAR }));
    await w.accepted(A2.node, A2.room.report({ code: 'storm-a2', what: 'Hurricane in the center: photos from the scene', ...ev }));
    await w.accepted(C.node, C.room.report({ code: 'storm-c', what: 'Morning reports that a hurricane brought down trees', ...ev, based_on: [recordId(fa)] }));
    await w.accepted(C.node, C.room.report({ code: 'other-c', what: 'Hurricane on the coast', ...ev, zone: FAR }));
    const cards = groupEvents(await searchNews(r.gw.agent, { topics: ['weather'] }));
    const center = cards.find(c => c.facts.some(h => (h.record.body as { code: string }).code === 'storm-a'))!;
    expect(center.facts).toHaveLength(4);
    expect(center.independent).toBe(2);                       // Morning (two nodes are one source) and the alert service
    expect(center.retold).toBe(1);                            // the aggregator retold Morning
    expect(cards.find(c => c.facts.some(h => (h.record.body as { code: string }).code === 'other-c'))).not.toBe(center);
  });

  test('discussion: a comment and a reply as a tree; one reaction per person, a second account cannot inflate it; a comment limit', async () => {
    const r1 = await w.reader('Sveta', 'N-400'), r1b = await w.reader('Sveta-2', 'N-400'), r2 = await w.reader('Timur', 'N-500');
    await w.accepted(B.node, B.room.report({ code: 'b-talk', what: 'A new bus route from Monday', kind: 'transport.bus', topics: ['transport'], zone: NEAR }));
    const hitOf = async (r: Reader) => byCode(await searchNews(r.gw.agent, { topics: ['transport'] }), 'b-talk')!;
    const c1 = await respond(r1.gw.agent, await hitOf(r1), { kind: 'comment', text: 'At last!' }, { publicUrl: r1.url });
    expect(c1.accepted).toBe(true);
    const c2 = await respond(r2.gw.agent, await hitOf(r2), { kind: 'comment', text: 'Does it go to the station?', parent: recordId(c1.record) }, { publicUrl: r2.url });
    expect(c2.accepted).toBe(true);
    expect((await respond(r1.gw.agent, await hitOf(r1), { kind: 'reaction', value: 'useful' }, { publicUrl: r1.url })).accepted).toBe(true);
    const twin = await respond(r1b.gw.agent, await hitOf(r1b), { kind: 'reaction', value: 'useful' }, { publicUrl: r1b.url });
    expect(twin.accepted).toBe(false);
    expect(twin.errors.join(' ')).toMatch(/from another account/);
    expect((await respond(r2.gw.agent, await hitOf(r2), { kind: 'reaction', value: 'useful' }, { publicUrl: r2.url })).accepted).toBe(true);
    // at the same time from two accounts of one person — only one check passes (a reservation before the copy is recorded)
    const [h1, h1b] = await Promise.all([hitOf(r1), hitOf(r1b)]);
    const both = await Promise.all([r1, r1b].map((r, i) => respond(r.gw.agent, [h1, h1b][i]!, { kind: 'check', verdict: 'confirmed', text: 'saw the notice at the stop', evidence: ['sha256:' + 'a1'.repeat(32)] }, { publicUrl: r.url })));
    expect(both.filter(x => x.accepted).length).toBe(1);
    expect(both.find(x => !x.accepted)!.errors.join(' ')).toMatch(/from another account/);
    expect((await respond(r2.gw.agent, await hitOf(r2), { kind: 'reaction', value: 'like-bomb' }, { publicUrl: r2.url })).accepted).toBe(false);

    const talk = await discussion(r2.gw.agent, (await hitOf(r2)).id);
    expect(talk.comments.map(c => c.text)).toEqual(['At last!']);
    expect(talk.comments[0]!.replies.map(c => c.text)).toEqual(['Does it go to the station?']);
    expect(talk.reactions).toEqual({ useful: 2 });

    // the limit is per person, not per account: three comments an hour from two accounts, the fourth is refused
    expect((await respond(r1b.gw.agent, await hitOf(r1b), { kind: 'comment', text: 'Does it run in the evening?' }, { publicUrl: r1b.url })).accepted).toBe(true);
    expect((await respond(r1.gw.agent, await hitOf(r1), { kind: 'comment', text: 'And on weekends?' }, { publicUrl: r1.url })).accepted).toBe(true);
    const over = await respond(r1b.gw.agent, await hitOf(r1b), { kind: 'comment', text: 'One more question' }, { publicUrl: r1b.url });
    expect(over.accepted).toBe(false);
    expect(over.errors.join(' ')).toMatch(/per hour per person/);
  });

  test('a check: an organization disputes a fact with evidence — the person sees it next to the fact', async () => {
    const r = await w.reader('Ulyana', 'N-600');
    const f = await w.accepted(C.node, C.room.report({ code: 'c-fake', what: 'The metro will close for a month', kind: 'transport.metro', topics: ['transport'] }));
    await checker.node.fetchSchemas(w.news.did, w.newsUrl);
    await w.accepted(checker.node, checker.node.publish(w.news.did, RESPONSES_SCHEMA_NAME, RT_CHECK, { about: recordId(f), about_author: C.node.did, verdict: 'disputed', text: 'The metro reports that one station closes for the weekend', evidence: ['sha256:' + 'a'.repeat(64)] } as unknown as Json));
    const talk = await discussion(r.gw.agent, recordId(f) as RecordId);
    expect(talk.checks).toHaveLength(1);
    expect(talk.checks[0]).toMatchObject({ verdict: 'disputed', by: 'Fact fact-checkers' });
  });

  test('through the gateway: the AI subscribes the person to a topic, builds a feed of facts, reads with history and comments', async () => {
    const r = await w.reader('Fyodor', 'N-700');
    const tools = newsTools({ chain: w.chain })(r.gw, new HitBook());
    let seq = r.gw.lastSeq();
    const run = (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
    const confirm = async (c: string) => {
      await r.gw.decide(c, true);
      for (;;) { const e = await r.gw.nextEvent(seq); seq = e.seq; const d = e.data as { id?: string; result?: any; error?: string }; if ((e.kind === 'action.done' || e.kind === 'action.failed') && d.id === c) { expect(d.error ?? null).toBeNull(); return d.result; } }
    };
    await run('news_topics', { add: { name: 'nearby', topics: ['safety'], near_me_radius_m: 3_000 } });
    const from = r.gw.lastSeq();
    await w.accepted(B.node, B.room.report({ code: 'b-fire', what: 'Fire in a warehouse, the street is blocked', kind: 'safety.fire', topics: ['safety'], zone: NEAR }));
    let s = from;
    for (;;) { const e = await r.gw.nextEvent(s); s = e.seq; if (e.kind === 'news.new') { expect((e.data as { text: string }).text).toBe('Fire in a warehouse, the street is blocked'); break; } }
    const af = await w.accepted(A.node, A.room.report({ code: 'a-fire', what: 'Warehouse fire: no one hurt', kind: 'safety.fire', topics: ['safety'], zone: CITY }));
    await w.accepted(A.node, A.room.publishStory({ code: 'a-fire-story', title: 'What is known about the fire', text: 'Everything that is confirmed, in one place.', form: 'report', topics: ['safety'], facts: [recordId(af)] }));
    const feed = await run('news_feed', { topics: ['safety'], near_me_radius_m: 3_000 });
    expect(feed.events).toHaveLength(1);
    expect(feed.events[0].independent).toBe(2);
    expect(feed.stories.map((x: { text: string }) => x.text)).toContain('What is known about the fire');
    const read = await run('news_read', { hit: feed.events[0].facts[0].hit });
    expect(read.versions).toHaveLength(1);
    const done = await confirm((await run('news_respond', { hit: feed.events[0].facts[0].hit, kind: 'comment', text: 'Detour along the avenue' })).confirmation);
    expect(done.accepted).toBe(true);
    expect((await run('news_read', { hit: feed.events[0].facts[0].hit })).comments.map((c: { text: string }) => c.text)).toEqual(['Detour along the avenue']);
  });

  test('eyewitness: a person reports a fact with a place and evidence — it is one more independent source; not without evidence or above the limit', async () => {
    const v = await w.reader('Vera', 'N-800'), v2 = await w.reader('Vera-2', 'N-800'), r = await w.reader('Yana', 'N-810');
    const at = ago(10), ev = { kind: 'utilities.power', topics: ['utilities'], happened_at: at, zone: NEAR };
    await w.accepted(B.node, B.room.report({ code: 'b-power', what: 'Accident at a substation, no power', ...ev }));
    const seen = await reportFact(v.gw.agent, { code: 'v-power', what: 'No power in our building, nor in the yard', ...ev, evidence: ['sha256:' + 'b'.repeat(64)] }, { publicUrl: v.url });
    expect(seen.accepted).toBe(true);
    const bare = await reportFact(v.gw.agent, { code: 'v-bare', what: 'I heard something happened', ...ev }, { publicUrl: v.url });
    expect(bare.accepted).toBe(false);
    expect(bare.errors.join(' ')).toMatch(/evidence/);
    // the limit is per person: a second fact from the second account is still allowed, a third is not
    expect((await reportFact(v2.gw.agent, { code: 'v2-1', what: 'Traffic lights are out', ...ev, kind: 'transport.lights', evidence: ['x'] }, { publicUrl: v2.url })).accepted).toBe(true);
    const over = await reportFact(v.gw.agent, { code: 'v-3', what: 'The elevator is stuck', ...ev, kind: 'utilities.lift', evidence: ['y'] }, { publicUrl: v.url });
    expect(over.accepted).toBe(false);
    expect(over.errors.join(' ')).toMatch(/per hour from an eyewitness/);
    const card = groupEvents(await searchNews(r.gw.agent, { topics: ['utilities'] })).find(c => c.kind === 'utilities.power')!;
    expect(card.independent).toBe(2);                        // the service and the eyewitness
    expect(card.facts.some(h => h.author === v.gw.agent.did && !h.claims.legal_name)).toBe(true);   // the eyewitness's name is not there — only the anchor
  });

  test('a paid story: the agent buys it itself within the person\'s budget and does not pay a second time; above the rule — ask the person', async () => {
    const r = await w.reader('Zakhar', 'N-900', 100_000);
    await w.accepted(P.node, P.room.publishPaid({ code: 'p-1', title: 'The city budget explained', text: 'Where the money goes, in brief…', form: 'analysis', topics: ['economy'], price: { amount: 500, currency: 'RUB' }, full: 'Full analysis: the spending items one by one.' }));
    await w.accepted(P.node, P.room.publishPaid({ code: 'p-2', title: 'A big investigation', text: 'Introduction…', form: 'report', topics: ['economy'], price: { amount: 5_000, currency: 'RUB' }, full: 'The whole investigation in full.' }));
    const hits = await searchNews(r.gw.agent, { topics: ['economy'] }, STORY);
    const cheap = byCode(hits, 'p-1')!, big = byCode(hits, 'p-2')!;
    expect((cheap.record.body as { text: string }).text).toBe('Where the money goes, in brief…');   // the open journal has only the introduction
    await expect(readStory(r.gw.agent, cheap, { chain: w.chain })).rejects.toThrow(NeedsConsent);  // there is no budget yet
    setBudget(r.gw.agent, { monthly: { amount: 3_000, currency: 'RUB' }, per_item: { amount: 1_000, currency: 'RUB' } });
    const first = await readStory(r.gw.agent, cheap, { chain: w.chain });
    expect(first).toEqual({ text: 'Full analysis: the spending items one by one.', bought: { amount: 500, currency: 'RUB' } });
    const again = await readStory(r.gw.agent, cheap, { chain: w.chain });
    expect(again.bought).toBeNull();
    expect(budget(r.gw.agent).spent_this_month).toEqual({ amount: 500, currency: 'RUB' });
    const ask = await readStory(r.gw.agent, big, { chain: w.chain }).catch(e => e);
    expect(ask).toBeInstanceOf(NeedsConsent);
    expect((ask as NeedsConsent).reason).toMatch(/per story/);
    expect((await readStory(r.gw.agent, big, { chain: w.chain, consent: true })).text).toBe('The whole investigation in full.');
  });

  test('a translation is a separate record with its own signer; a scheduled publication comes out exactly on time, not earlier', async () => {
    const r = await w.reader('Elya', 'N-1000');
    const f = await w.accepted(A.node, A.room.report({ code: 'a-expo', what: 'A robot exhibition opened in the city', kind: 'culture.expo', topics: ['culture'] }));
    await w.accepted(C.node, C.room.translate({ code: 'tr-a-expo-en', of: recordId(f) as RecordId, lang: 'en', text: 'A robot exhibition opened in the city' }));
    const tr = await translations(r.gw.agent, recordId(f) as RecordId, 'en');
    expect(tr.map(x => [x.t.text, x.hit.claims.legal_name])).toEqual([['A robot exhibition opened in the city', 'Overview aggregator']]);

    const at = new Date(Date.now() + 2_000).toISOString();
    A.room.schedule(at, 'fact', { code: 'a-later', what: 'Voting results', kind: 'politics.vote', topics: ['politics'], happened_at: at });
    const before = (await A.node.log.list()).some(x => (x.body as { code?: string }).code === 'a-later');
    expect(before).toBe(false);
    const out = await w.accepted(A.node, new Promise(res => { const off = A.room.onPublished(x => { off(); res(x); }); }));
    expect(Date.parse(out.created_at)).toBeGreaterThanOrEqual(Date.parse(at));
    expect(byCode(await searchNews(r.gw.agent, { topics: ['politics'] }), 'a-later')).toBeDefined();
  });

  test('trusted checkers: their conclusion is shown in the feed separately from the rest', async () => {
    const r = await w.reader('Yura', 'N-1100');
    const tools = newsTools({ chain: w.chain })(r.gw, new HitBook());
    const run = (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
    const f = await w.accepted(C.node, C.room.report({ code: 'c-bridge', what: 'The bridge will be closed forever', kind: 'transport.bridge', topics: ['bridges'], zone: NEAR }));
    await w.accepted(checker.node, checker.node.publish(w.news.did, RESPONSES_SCHEMA_NAME, RT_CHECK, { about: recordId(f), about_author: C.node.did, verdict: 'misleading', text: 'It will be closed for repairs for a week', evidence: ['https://example.org/notice'] } as unknown as Json));
    expect((await run('news_feed', { topics: ['bridges'] })).events[0].checks).toEqual({ trusted: [], others: 1 });
    await run('news_checkers', { add: 'org:1000000000004' });
    expect((await run('news_feed', { topics: ['bridges'] })).events[0].checks).toEqual({ trusted: [{ verdict: 'misleading', by: 'Fact fact-checkers' }], others: 0 });
  });

  test('a photo from a device: the capture proof is verified; the indexer does not accept a forged one; one taken far away does not corroborate', async () => {
    const v = await w.reader('Tikhon', 'N-1200');
    const cam = await w.camera('K-1');
    const photo = new TextEncoder().encode('frame: smoke over the warehouse');
    const hash = fileHash(photo);
    const cap = signCapture(cam.keys, { hash, zone: NEAR }, cam.passport);
    await w.accepted(B.node, B.room.report({ code: 'b-fire', what: 'Warehouse fire by the river', kind: 'emergency.fire', topics: ['fires'], zone: NEAR }));
    const ok = await reportFact(v.gw.agent, { code: 'w-fire', what: 'A warehouse is burning, visible from the embankment', kind: 'emergency.fire', topics: ['fires'], zone: NEAR, evidence: [hash], captures: [captureToken(cap)] }, { publicUrl: v.url });
    expect(ok.accepted).toBe(true);
    const forged = await reportFact(v.gw.agent, { code: 'w-fire-2', what: 'A warehouse is burning', kind: 'emergency.fire', topics: ['fires'], zone: FAR, evidence: [hash], captures: [captureToken({ ...cap, zone: FAR })] }, { publicUrl: v.url });
    expect(forged.accepted).toBe(false);
    expect(forged.errors.join(' ')).toMatch(/capture proof/);
    const away = signCapture(cam.keys, { hash: fileHash(new TextEncoder().encode('another frame')), zone: FAR }, cam.passport);
    const far = await reportFact(v.gw.agent, { code: 'w-fire-3', what: 'Smoke over the warehouse', kind: 'emergency.fire', topics: ['fires'], zone: NEAR, evidence: [away.hash], captures: [captureToken(away)] }, { publicUrl: v.url });
    expect(far.accepted).toBe(true);                         // the signature is right — accepted, but taken 20 km away

    const r = await w.reader('Roza', 'N-1300');
    const hits = await searchNews(r.gw.agent, { topics: ['fires'] });
    const mine = byCode(hits, 'w-fire')!, other = byCode(hits, 'w-fire-3')!;
    const c1 = await capturesOf(r.gw.agent, mine);
    expect(c1.map(c => [c.ok, c.matches, c.maker, c.model])).toEqual([[true, true, 'Example Optics', 'K-1']]);
    const c3 = await capturesOf(r.gw.agent, other);
    expect(c3[0]!.ok).toBe(true);
    expect(c3[0]!.matches).toBe(false);
    expect(c3[0]!.distance_m!).toBeGreaterThan(10_000);
    const captured = new Set(hits.filter(h => h === mine).map(h => h.id));
    const card = groupEvents(hits, { captured }).find(c => c.kind === 'emergency.fire')!;
    expect(card.independent).toBe(2);
    expect(card.captured).toBe(1);
  });

  test('responses at the source: the newsroom sees comments and reactions to its records at once and replies in its own name', async () => {
    const r = await w.reader('Lada', 'N-1400');
    const seen: ResponseSeen[] = [];
    let wake: (() => void) | null = null;
    await A.room.watchResponses(x => { seen.push(x); wake?.(); });
    const next = (n: number) => new Promise<void>(res => { if (seen.length >= n) return res(); wake = () => { if (seen.length >= n) res(); }; });
    const f = await w.accepted(A.node, A.room.report({ code: 'a-park', what: 'A skating rink will open in the park', kind: 'city.park', topics: ['parks'] }));
    const hit = byCode(await searchNews(r.gw.agent, { topics: ['parks'] }), 'a-park')!;
    const base = seen.length;
    await respond(r.gw.agent, hit, { kind: 'comment', text: 'When exactly?' }, { publicUrl: r.url });
    await next(base + 1);
    await respond(r.gw.agent, hit, { kind: 'reaction', value: 'useful' }, { publicUrl: r.url });
    await next(base + 2);
    const mine = A.room.responses(recordId(f) as RecordId);
    expect(mine.map(x => x.type).sort()).toEqual(['response.comment', 'response.reaction']);
    const q = mine.find(x => x.type === 'response.comment')!;
    await w.accepted(A.node, A.room.reply(q, 'From December 1, free entry'));
    const d = await discussion(r.gw.agent, recordId(f) as RecordId);
    expect(d.comments.map(c => [c.text, c.from_source, c.replies.map(x => [x.text, x.from_source, x.by])])).toEqual([['When exactly?', false, [['From December 1, free entry', true, 'Morning newsroom']]]]);
  });

  test('embargo: the partner gets the record in advance, sealed; the translation comes out by itself the very second the source publishes', async () => {
    const r = await w.reader('Gleb', 'N-1500');
    const at = new Date(Date.now() + 2_500).toISOString();
    const res = await A.room.embargo(at, 'fact', { code: 'a-water', what: 'Water quality report: normal', kind: 'health.water', topics: ['water'], happened_at: at }, [{ did: C.node.did, url: C.url }]);
    expect(res).toEqual([{ partner: C.node.did, ok: true }]);
    expect(C.room.embargoed().map(e => [e.from, e.code, e.at])).toEqual([[A.node.did, 'a-water', at]]);
    expect(B.room.embargoed()).toEqual([]);
    expect((await A.node.log.list()).some(x => (x.body as { code?: string }).code === 'a-water')).toBe(false);
    expect(byCode(await searchNews(r.gw.agent, { topics: ['water'] }), 'a-water')).toBeUndefined();
    C.room.prepareTranslation(A.node.did, 'a-water', { code: 'tr-a-water-en', lang: 'en', text: 'Water quality report: normal' });
    expect(() => C.room.prepareTranslation(A.node.did, 'no-such-code', { code: 'x', lang: 'en', text: 'x' })).toThrow();
    const lifted = await new Promise<{ record: SignedRecord; published: SignedRecord[] }>(res => { const off = C.room.onLifted(x => { off(); res(x); }); });
    expect(Date.parse(lifted.record.created_at)).toBeGreaterThanOrEqual(Date.parse(at));
    expect(lifted.published.length).toBe(1);
    await w.accepted(C.node, Promise.resolve(lifted.published[0]!));
    expect(C.room.embargoed()).toEqual([]);
    const tr = await translations(r.gw.agent, recordId(lifted.record) as RecordId, 'en');
    expect(tr.map(x => [x.t.text, x.hit.claims.legal_name])).toEqual([['Water quality report: normal', 'Overview aggregator']]);
  });

  test('witness bond: it raises the limit; a false fact — a complaint, a dispute with the arbiter, the bond goes to the indexer, facts under the bond are hidden', async () => {
    const v = await w.reader('Stepan', 'N-1600', 100_000);
    const start = w.bal(v.gw.agent.party);
    const b = await witnessBond(v.gw.agent, { chain: w.chain });
    expect(w.bal(v.gw.agent.party)).toBe(start - 50_000);
    expect(activeBond(v.gw.agent)?.id).toBe(b.id);
    const rep = (n: number) => reportFact(v.gw.agent, { code: `w-flood-${n}`, what: `The street is flooded, photo ${n}`, kind: 'city.flood', topics: ['floods'], zone: NEAR, evidence: [`photo-${n}`], bond: b.id }, { publicUrl: v.url });
    for (const n of [1, 2, 3]) expect((await rep(n)).accepted).toBe(true);          // without a bond the limit is 2 per hour
    const fake = await reportFact(v.gw.agent, { code: 'w-flood-x', what: 'Someone else\'s bond', kind: 'city.flood', topics: ['floods'], zone: NEAR, evidence: ['p'], bond: 'sha256:' + '1'.repeat(64) }, { publicUrl: v.url });
    expect(fake.errors.join(' ')).toMatch(/witness bond not found/);

    const r = await w.reader('Nina', 'N-1700');
    const hit = byCode(await searchNews(r.gw.agent, { topics: ['floods'] }), 'w-flood-3')!;
    const c = await complainNews(r.gw.agent, hit, { text: 'It is dry at this place, the photo is from last year', evidence: ['https://example.org/webcam'] });
    expect(c.bond).toBe(b.id);
    await w.desk.bonds!.dispute(c.id, 'A reader\'s complaint: the fact is false');
    const { did } = await drawnArbiter(w.desk.bonds!.party, w.desk.bonds!.deals.deal(b.id)!.agreement.offer);
    const arb = w.arbiters.find(x => x.a.did === did)!;
    const ruled = new Promise<{ forfeited: boolean }>(res => { const off = w.desk.bonds!.onRuling(x => { off(); res(x); }); });
    await arb.a.rule(b.id, { amounts: { host: 50_000 }, forfeit: ['author'], reason: 'the photo is from another year, the place is dry' });
    expect((await ruled).forfeited).toBe(true);
    expect((await searchNews(r.gw.agent, { topics: ['floods'] })).filter(h => (h.record.body as { bond?: string }).bond === b.id)).toEqual([]);
    expect(w.bal(v.gw.agent.party)).toBe(start - 50_000);                          // the bond did not come back
  });
});
