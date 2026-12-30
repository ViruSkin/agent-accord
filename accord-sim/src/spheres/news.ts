// News (ADR 0020): newsrooms sign facts in their own journals. Another newsroom confirms a fact in its own words, only retells it or disputes it; a correction
// is a new version beside the old one. The person's agent puts the feed together itself and buys a long story when the person wants it.
import { recordId, RESPONSES_SCHEMA_NAME, RT_CHECK, type Json } from 'accord-core';
import { join } from 'node:path';
import { startServer as ixServe } from '../../../accord-indexer/src/index.ts';
import { initNewsIndexer, NewsDesk } from '../../../accord-indexer/examples/news/news-service.ts';
import { MediaService } from '../../../accord-node/examples/media/media-service.ts';
import { Newsroom, NEWSROOM_DISCLOSE } from '../../../accord-node/examples/news/newsroom.ts';
import { readStory, watchNews } from '../../../accord-agent/examples/news/news.ts';
import { FACT, STORY } from '../../../accord-agent/examples/news/profile.ts';
import type { Hit } from '../../../accord-agent/src/index.ts';
import { areaByName } from '../phuket.ts';
import { must, type StartSphere } from './site.ts';

const ROOMS = [
  { id: 'news-coast', name: 'Coast Daily', about: 'What happens on the island today' },
  { id: 'news-harbor', name: 'Harbor News', about: 'The sea, the roads and the weather' },
];
/** what — the first report; again — the same event in the words of another newsroom; fixed — what turned out to be wrong in the first one. */
const EVENTS = [
  { kind: 'road.closed', topic: 'transport', area: 'Kata', what: 'The hill road is closed until the evening: a tree has fallen', again: 'A fallen tree blocks the hill road, workers are on the spot', fixed: 'One lane of the hill road is open again, the other is closed until the evening', note: 'one lane has opened' },
  { kind: 'sea.ferry', topic: 'transport', area: 'Rawai', what: 'Morning ferries are cancelled because of high waves', again: 'The pier confirms: no ferries before noon, the waves are above two metres', fixed: 'Ferries are cancelled until noon, not for the whole day', note: 'the time was wrong' },
  { kind: 'city.market', topic: 'city', area: 'Kathu', what: 'A new night market opens on Friday with 80 stalls', again: 'Eighty sellers have signed up for the night market that opens on Friday', fixed: 'The night market opens on Friday with 60 stalls', note: 'the number of stalls was wrong' },
  { kind: 'power.cut', topic: 'city', area: 'Karon', what: 'No electricity in several streets, the repair takes three hours', again: 'Residents of six streets are without light, a crew is working', fixed: 'Electricity is back in most of the streets', note: 'the crew has finished earlier' },
  { kind: 'weather.storm', topic: 'weather', area: 'Patong', what: 'A thunderstorm is coming from the west within two hours', again: 'Radar shows a storm front, it reaches the coast before the evening', fixed: 'The storm passes to the north, only rain is expected', note: 'the front has turned' },
];
const LONG = [
  { title: 'Where the island gets its water', text: 'Three reservoirs, one dry season and a plan nobody has read to the end.', full: 'The full report: how much water each reservoir holds, who uses it, and what the plan for the next ten years says.' },
  { title: 'A night with the fishermen', text: 'Out at four, back at noon, and what is left after the fuel.', full: 'The full report: one boat, five people, the catch and the prices at the pier.' },
];

export const news: StartSphere = async s => {
  const ix = await initNewsIndexer(join(s.dir, 'indexer-news'), { accreditors: { [s.accreditor.did]: s.accreditor.url }, chains: s.trustedChains });
  const desk = new NewsDesk(ix, { comments_per_hour: 20, reactions: ['useful', 'inaccurate', 'important'], witness_facts_per_hour: 5 });
  ix.usePolicy(desk.policy());
  const srv = await ixServe(ix, 0, '127.0.0.1', { extra: desk.handlers() }), at = { did: ix.did, url: `http://127.0.0.1:${srv.port}` };
  s.onStop(() => srv.stop(true));
  s.add({ id: 'indexer-news', role: 'indexer', name: 'News Index', did: ix.did, url: at.url });

  const rooms: { room: Newsroom; name: string }[] = [];
  for (const r of ROOMS) {
    const claims = { legal_name: r.name, registration_number: `PRESS-${rooms.length + 1}`, address: 'Phuket' };
    let room!: Newsroom;
    const m = await s.member({ id: r.id, role: 'newsroom', name: r.name, from: s.notary, claims, where: { profile: { description: r.about } }, serve: n => {
      const shop = new MediaService(n, { organization_claims: claims, disclose: NEWSROOM_DISCLOSE, card: { name: r.name, kind: 'news' }, plans: [], items: [] }, { chains: [s.chain.did] });
      room = new Newsroom(n, ix.did, shop);
      return { behavior: shop.behavior(), extra: { ...shop.handlers(), ...room.handlers() } };
    } });
    must(await m.node.bindPassport(), r.name);
    await m.node.fetchSchemas(ix.did, at.url);
    await room.card({ name: r.name, about: r.about, zone: areaByName('Kathu').geo, lang: ['en'] });
    await m.node.register(ix.did, NEWSROOM_DISCLOSE);
    s.onStop(() => room.stop());
    rooms.push({ room, name: r.name });
  }
  const reader = await s.person({ id: 'news-reader', name: 'Clara Jensen', from: s.notary, area: 'Kamala', indexers: [at] });
  // her agent hears of every new fact and story the moment the index has it
  const heard = new Map<string, Hit>(), waiting = new Map<string, (h: Hit) => void>();
  const got = (h: Hit) => { heard.set(h.id, h); waiting.get(h.id)?.(h); waiting.delete(h.id); };
  const watches = [watchNews(reader, {}, got), watchNews(reader, {}, got, STORY)];
  await Promise.all(watches.map(w => w.ready));
  s.onStop(() => watches.forEach(w => w.close()));
  const read = (id: string) => heard.get(id) ?? new Promise<Hit>(r => waiting.set(id, r));

  let n = 0;
  return { id: 'news', async story(t) {
    const e = EVENTS[n % EVENTS.length]!, code = `event-${++n}`, [first, second] = t.r.picks(rooms, 2, 2) as [typeof rooms[0], typeof rooms[0]];
    const place = { place: e.area, zone: areaByName(e.area).geo, topics: [e.topic], lang: 'en', kind: e.kind }, happened_at = new Date().toISOString();
    const fact = await first.room.report({ code, what: e.what, happened_at, ...place }), id = recordId(fact);
    await read(id);
    t.log(`news: ${first.name}: ${e.what}`);
    await t.pause(6, 14);
    const how = t.r.chance(0.65) ? 'confirmed' : t.r.chance(0.5) ? 'retold' : 'disputed';
    if (how === 'disputed') {
      await second.room.node.publish(ix.did, RESPONSES_SCHEMA_NAME, RT_CHECK, { about: id, about_author: first.room.node.did, verdict: 'misleading', text: e.fixed, evidence: ['https://example.org/notice'] } as unknown as Json);
      t.log(`news: ${second.name} disputes it`);
    } else {
      await second.room.report({ code, what: how === 'confirmed' ? e.again : `${first.name} reports: ${e.what[0]!.toLowerCase()}${e.what.slice(1)}`, happened_at, ...place, ...(how === 'retold' ? { based_on: [id] } : {}) });
      t.log(`news: ${second.name} ${how === 'confirmed' ? 'has the same from its own source' : 'retells it'}`);
    }
    await t.pause(5, 12);
    if (how === 'disputed' || t.r.chance(0.3)) { await first.room.correct(FACT, code, { what: e.fixed }, e.note); t.log(`news: ${first.name} corrects itself: ${e.note}`); }
    if (n % 2) return;
    // a long story: the beginning is free, her agent buys the rest
    const x = LONG[(n / 2 - 1) % LONG.length]!;
    const story = await first.room.publishPaid({ code: `story-${n}`, title: x.title, text: x.text, form: 'report', topics: [e.topic], lang: 'en', price: { amount: 35_00, currency: s.currency }, full: x.full });
    const hit = await read(recordId(story));
    await t.pause(3, 6);
    await readStory(reader, hit, { chain: s.chain, consent: true });
    t.log(`news: ${x.title}: bought`);
  } };
};
