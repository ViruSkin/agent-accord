// Сквозные сценарии «новости» (news/v0, ADR 0020): источники — редакции со своими журналами; человек подписывается на
// источник напрямую и на тему — запросом к индексатору; одно событие от разных источников — одна карточка с числом
// независимых подтверждений; правки видны историей; комментарии, реакции и проверки — отклики ядра о чужой записи.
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
  A = await w.source('a', 'Редакция «Утро»', '1000000000001');
  A2 = await w.source('a2', 'Редакция «Утро»', '1000000000001');        // второй узел той же редакции
  B = await w.source('b', 'Городская служба оповещения', '1000000000002');
  C = await w.source('c', 'Агрегатор «Обзор»', '1000000000003');
  checker = await w.source('check', 'Проверка фактов «Факт»', '1000000000004');
  P = await w.source('p', 'Деловая газета «Пример»', '1000000000005', { paid: true });
}, 240_000);
afterAll(() => w?.stop());

const until = <T>(f: (resolve: (v: T) => void) => void) => new Promise<T>(f);
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const byCode = (hs: Hit[], code: string) => hs.find(h => (h.record.body as { code: string }).code === code);

describe('новости', () => {
  test('источник напрямую: факт приходит сразу; правка — новая версия, старая видна; отзыв — пропал из ленты, но в истории', async () => {
    const r = await w.reader('Оля', 'N-100');
    await followSource(r.gw.agent, A.url);
    const changed = until<void>(res => { const off = r.gw.agent.nodes.onChange(() => { off(); res(); }); });
    await A.room.report({ code: 'a-1', what: 'На мосту ремонт, одна полоса закрыта', kind: 'transport.roadworks', topics: ['transport'], zone: NEAR, place: 'Северный мост' });
    await changed;
    const mine = await searchNews(r.gw.agent, {});
    expect(mine.map(h => (h.record.body as { what: string }).what)).toContain('На мосту ремонт, одна полоса закрыта');

    const next = until<void>(res => { const off = r.gw.agent.nodes.onChange(() => { off(); res(); }); });
    await A.room.correct(FACT, 'a-1', { what: 'На мосту ремонт, закрыты две полосы' }, 'уточнено число полос');
    await next;
    const hit = byCode(await searchNews(r.gw.agent, {}), 'a-1')!;
    expect((hit.record.body as { what: string }).what).toBe('На мосту ремонт, закрыты две полосы');
    const v = await history(r.gw.agent, hit);
    expect(v.map(x => x.text)).toEqual(['На мосту ремонт, одна полоса закрыта', 'На мосту ремонт, закрыты две полосы']);
    expect(v[1]!.note).toBe('уточнено число полос');

    const gone = until<void>(res => { const off = r.gw.agent.nodes.onChange(() => { off(); res(); }); });
    await A.room.withdraw(FACT, 'a-1', 'ремонт перенесли');
    await gone;
    expect(byCode(await searchNews(r.gw.agent, {}), 'a-1')).toBeUndefined();
    expect((await history(r.gw.agent, hit)).map(x => x.status)).toEqual(['published', 'published', 'withdrawn']);
  });

  test('тема по запросу: индексатор присылает новое под тему и место события; чужая тема и другой район — нет', async () => {
    const r = await w.reader('Петя', 'N-200');
    const got: Hit[] = [];
    let wake!: () => void;
    const arrived = new Promise<void>(res => { wake = res; });
    const watch = watchNews(r.gw.agent, { topics: ['utilities'], near: { ...CITY, radius_m: 5_000 } }, h => { got.push(h); wake(); });
    await watch.ready;
    await w.accepted(B.node, B.room.report({ code: 'b-far', what: 'Нет воды в посёлке за городом', kind: 'utilities.water', topics: ['utilities'], zone: FAR }));
    await w.accepted(B.node, B.room.report({ code: 'b-other', what: 'Концерт на площади', kind: 'culture.concert', topics: ['culture'], zone: NEAR }));
    await w.accepted(B.node, B.room.report({ code: 'b-near', what: 'Отключение воды до 18:00', kind: 'utilities.water', topics: ['utilities'], zone: NEAR }));
    await arrived;
    watch.close();
    expect(got.map(h => (h.record.body as { code: string }).code)).toEqual(['b-near']);
    expect(got[0]!.claims.legal_name).toBe('Городская служба оповещения');
  });

  test('одно событие — одна карточка: независимые источники по якорям; второй узел той же редакции и пересказ не в счёт', async () => {
    const r = await w.reader('Рита', 'N-300');
    const at = ago(30), ev = { kind: 'weather.storm', topics: ['weather'], happened_at: at, zone: CITY };
    const fa = await w.accepted(A.node, A.room.report({ code: 'storm-a', what: 'Ураган повалил деревья в центре', ...ev }));
    await w.accepted(B.node, B.room.report({ code: 'storm-b', what: 'Штормовое предупреждение, ветер до 25 м/с', ...ev, zone: NEAR }));
    await w.accepted(A2.node, A2.room.report({ code: 'storm-a2', what: 'Ураган в центре: фото с места', ...ev }));
    await w.accepted(C.node, C.room.report({ code: 'storm-c', what: 'Как сообщает «Утро», ураган повалил деревья', ...ev, based_on: [recordId(fa)] }));
    await w.accepted(C.node, C.room.report({ code: 'other-c', what: 'Ураган на побережье', ...ev, zone: FAR }));
    const cards = groupEvents(await searchNews(r.gw.agent, { topics: ['weather'] }));
    const center = cards.find(c => c.facts.some(h => (h.record.body as { code: string }).code === 'storm-a'))!;
    expect(center.facts).toHaveLength(4);
    expect(center.independent).toBe(2);                       // «Утро» (два узла — один источник) и служба оповещения
    expect(center.retold).toBe(1);                            // агрегатор пересказал «Утро»
    expect(cards.find(c => c.facts.some(h => (h.record.body as { code: string }).code === 'other-c'))).not.toBe(center);
  });

  test('обсуждение: комментарий и ответ деревом; реакция — одна от человека, второй аккаунт не накрутит; лимит комментариев', async () => {
    const r1 = await w.reader('Света', 'N-400'), r1b = await w.reader('Света-2', 'N-400'), r2 = await w.reader('Тимур', 'N-500');
    await w.accepted(B.node, B.room.report({ code: 'b-talk', what: 'Новый автобусный маршрут с понедельника', kind: 'transport.bus', topics: ['transport'], zone: NEAR }));
    const hitOf = async (r: Reader) => byCode(await searchNews(r.gw.agent, { topics: ['transport'] }), 'b-talk')!;
    const c1 = await respond(r1.gw.agent, await hitOf(r1), { kind: 'comment', text: 'Наконец-то!' }, { publicUrl: r1.url });
    expect(c1.accepted).toBe(true);
    const c2 = await respond(r2.gw.agent, await hitOf(r2), { kind: 'comment', text: 'А до вокзала доезжает?', parent: recordId(c1.record) }, { publicUrl: r2.url });
    expect(c2.accepted).toBe(true);
    expect((await respond(r1.gw.agent, await hitOf(r1), { kind: 'reaction', value: 'useful' }, { publicUrl: r1.url })).accepted).toBe(true);
    const twin = await respond(r1b.gw.agent, await hitOf(r1b), { kind: 'reaction', value: 'useful' }, { publicUrl: r1b.url });
    expect(twin.accepted).toBe(false);
    expect(twin.errors.join(' ')).toMatch(/с другого аккаунта/);
    expect((await respond(r2.gw.agent, await hitOf(r2), { kind: 'reaction', value: 'useful' }, { publicUrl: r2.url })).accepted).toBe(true);
    // одновременно с двух аккаунтов одного человека — проходит только одна проверка (резерв до записи копии)
    const [h1, h1b] = await Promise.all([hitOf(r1), hitOf(r1b)]);
    const both = await Promise.all([r1, r1b].map((r, i) => respond(r.gw.agent, [h1, h1b][i]!, { kind: 'check', verdict: 'confirmed', text: 'видел объявление на остановке', evidence: ['sha256:' + 'a1'.repeat(32)] }, { publicUrl: r.url })));
    expect(both.filter(x => x.accepted).length).toBe(1);
    expect(both.find(x => !x.accepted)!.errors.join(' ')).toMatch(/с другого аккаунта/);
    expect((await respond(r2.gw.agent, await hitOf(r2), { kind: 'reaction', value: 'лайк-бомба' }, { publicUrl: r2.url })).accepted).toBe(false);

    const talk = await discussion(r2.gw.agent, (await hitOf(r2)).id);
    expect(talk.comments.map(c => c.text)).toEqual(['Наконец-то!']);
    expect(talk.comments[0]!.replies.map(c => c.text)).toEqual(['А до вокзала доезжает?']);
    expect(talk.reactions).toEqual({ useful: 2 });

    // лимит — на человека, а не на аккаунт: три комментария в час с двух аккаунтов, четвёртый — нет
    expect((await respond(r1b.gw.agent, await hitOf(r1b), { kind: 'comment', text: 'И вечером ходит?' }, { publicUrl: r1b.url })).accepted).toBe(true);
    expect((await respond(r1.gw.agent, await hitOf(r1), { kind: 'comment', text: 'И по выходным?' }, { publicUrl: r1.url })).accepted).toBe(true);
    const over = await respond(r1b.gw.agent, await hitOf(r1b), { kind: 'comment', text: 'Ещё вопрос' }, { publicUrl: r1b.url });
    expect(over.accepted).toBe(false);
    expect(over.errors.join(' ')).toMatch(/в час на человека/);
  });

  test('проверка: организация оспаривает факт с доказательствами — человек видит это рядом с фактом', async () => {
    const r = await w.reader('Ульяна', 'N-600');
    const f = await w.accepted(C.node, C.room.report({ code: 'c-fake', what: 'Метро закроют на месяц', kind: 'transport.metro', topics: ['transport'] }));
    await checker.node.fetchSchemas(w.news.did, w.newsUrl);
    await w.accepted(checker.node, checker.node.publish(w.news.did, RESPONSES_SCHEMA_NAME, RT_CHECK, { about: recordId(f), about_author: C.node.did, verdict: 'disputed', text: 'Метрополитен сообщает о закрытии одной станции на выходные', evidence: ['sha256:' + 'a'.repeat(64)] } as unknown as Json));
    const talk = await discussion(r.gw.agent, recordId(f) as RecordId);
    expect(talk.checks).toHaveLength(1);
    expect(talk.checks[0]).toMatchObject({ verdict: 'disputed', by: 'Проверка фактов «Факт»' });
  });

  test('через шлюз: ИИ подписывает человека на тему, собирает ленту из фактов, читает с историей и комментирует', async () => {
    const r = await w.reader('Фёдор', 'N-700');
    const tools = newsTools({ chain: w.chain })(r.gw, new HitBook());
    let seq = r.gw.lastSeq();
    const run = (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
    const confirm = async (c: string) => {
      await r.gw.decide(c, true);
      for (;;) { const e = await r.gw.nextEvent(seq); seq = e.seq; const d = e.data as { id?: string; result?: any; error?: string }; if ((e.kind === 'action.done' || e.kind === 'action.failed') && d.id === c) { expect(d.error ?? null).toBeNull(); return d.result; } }
    };
    await run('news_topics', { add: { name: 'рядом', topics: ['safety'], near_me_radius_m: 3_000 } });
    const from = r.gw.lastSeq();
    await w.accepted(B.node, B.room.report({ code: 'b-fire', what: 'Пожар в складе, перекрыта улица', kind: 'safety.fire', topics: ['safety'], zone: NEAR }));
    let s = from;
    for (;;) { const e = await r.gw.nextEvent(s); s = e.seq; if (e.kind === 'news.new') { expect((e.data as { text: string }).text).toBe('Пожар в складе, перекрыта улица'); break; } }
    const af = await w.accepted(A.node, A.room.report({ code: 'a-fire', what: 'Пожар на складе: пострадавших нет', kind: 'safety.fire', topics: ['safety'], zone: CITY }));
    await w.accepted(A.node, A.room.publishStory({ code: 'a-fire-story', title: 'Что известно о пожаре', text: 'Собрали всё, что подтверждено.', form: 'report', topics: ['safety'], facts: [recordId(af)] }));
    const feed = await run('news_feed', { topics: ['safety'], near_me_radius_m: 3_000 });
    expect(feed.events).toHaveLength(1);
    expect(feed.events[0].independent).toBe(2);
    expect(feed.stories.map((x: { text: string }) => x.text)).toContain('Что известно о пожаре');
    const read = await run('news_read', { hit: feed.events[0].facts[0].hit });
    expect(read.versions).toHaveLength(1);
    const done = await confirm((await run('news_respond', { hit: feed.events[0].facts[0].hit, kind: 'comment', text: 'Объезд через проспект' })).confirmation);
    expect(done.accepted).toBe(true);
    expect((await run('news_read', { hit: feed.events[0].facts[0].hit })).comments.map((c: { text: string }) => c.text)).toEqual(['Объезд через проспект']);
  });

  test('очевидец: человек сообщает факт с места и доказательством — это ещё один независимый источник; без доказательства и сверх лимита — нет', async () => {
    const v = await w.reader('Вера', 'N-800'), v2 = await w.reader('Вера-2', 'N-800'), r = await w.reader('Яна', 'N-810');
    const at = ago(10), ev = { kind: 'utilities.power', topics: ['utilities'], happened_at: at, zone: NEAR };
    await w.accepted(B.node, B.room.report({ code: 'b-power', what: 'Авария на подстанции, нет света', ...ev }));
    const seen = await reportFact(v.gw.agent, { code: 'v-power', what: 'У нас в доме нет света, во дворе тоже', ...ev, evidence: ['sha256:' + 'b'.repeat(64)] }, { publicUrl: v.url });
    expect(seen.accepted).toBe(true);
    const bare = await reportFact(v.gw.agent, { code: 'v-bare', what: 'Слышала, что-то случилось', ...ev }, { publicUrl: v.url });
    expect(bare.accepted).toBe(false);
    expect(bare.errors.join(' ')).toMatch(/доказательств/);
    // лимит — на человека: второй факт со второго аккаунта ещё можно, третий — нет
    expect((await reportFact(v2.gw.agent, { code: 'v2-1', what: 'Светофоры не работают', ...ev, kind: 'transport.lights', evidence: ['x'] }, { publicUrl: v2.url })).accepted).toBe(true);
    const over = await reportFact(v.gw.agent, { code: 'v-3', what: 'Лифт стоит', ...ev, kind: 'utilities.lift', evidence: ['y'] }, { publicUrl: v.url });
    expect(over.accepted).toBe(false);
    expect(over.errors.join(' ')).toMatch(/в час от очевидца/);
    const card = groupEvents(await searchNews(r.gw.agent, { topics: ['utilities'] })).find(c => c.kind === 'utilities.power')!;
    expect(card.independent).toBe(2);                        // служба и очевидец
    expect(card.facts.some(h => h.author === v.gw.agent.did && !h.claims.legal_name)).toBe(true);   // имени очевидца нет — только якорь
  });

  test('платный материал: агент покупает сам в пределах бюджета человека, второй раз не платит; дороже правила — спросить человека', async () => {
    const r = await w.reader('Захар', 'N-900', 100_000);
    await w.accepted(P.node, P.room.publishPaid({ code: 'p-1', title: 'Разбор бюджета города', text: 'Куда пойдут деньги — коротко…', form: 'analysis', topics: ['economy'], price: { amount: 500, currency: 'RUB' }, full: 'Полный разбор: статьи расходов по порядку.' }));
    await w.accepted(P.node, P.room.publishPaid({ code: 'p-2', title: 'Большое расследование', text: 'Вступление…', form: 'report', topics: ['economy'], price: { amount: 5_000, currency: 'RUB' }, full: 'Всё расследование целиком.' }));
    const hits = await searchNews(r.gw.agent, { topics: ['economy'] }, STORY);
    const cheap = byCode(hits, 'p-1')!, big = byCode(hits, 'p-2')!;
    expect((cheap.record.body as { text: string }).text).toBe('Куда пойдут деньги — коротко…');   // в открытом журнале — только вступление
    await expect(readStory(r.gw.agent, cheap, { chain: w.chain })).rejects.toThrow(NeedsConsent);  // бюджета ещё нет
    setBudget(r.gw.agent, { monthly: { amount: 3_000, currency: 'RUB' }, per_item: { amount: 1_000, currency: 'RUB' } });
    const first = await readStory(r.gw.agent, cheap, { chain: w.chain });
    expect(first).toEqual({ text: 'Полный разбор: статьи расходов по порядку.', bought: { amount: 500, currency: 'RUB' } });
    const again = await readStory(r.gw.agent, cheap, { chain: w.chain });
    expect(again.bought).toBeNull();
    expect(budget(r.gw.agent).spent_this_month).toEqual({ amount: 500, currency: 'RUB' });
    const ask = await readStory(r.gw.agent, big, { chain: w.chain }).catch(e => e);
    expect(ask).toBeInstanceOf(NeedsConsent);
    expect((ask as NeedsConsent).reason).toMatch(/за материал/);
    expect((await readStory(r.gw.agent, big, { chain: w.chain, consent: true })).text).toBe('Всё расследование целиком.');
  });

  test('перевод — отдельная запись со своим подписантом; отложенная публикация выходит ровно в срок, не раньше', async () => {
    const r = await w.reader('Эля', 'N-1000');
    const f = await w.accepted(A.node, A.room.report({ code: 'a-expo', what: 'В городе открылась выставка роботов', kind: 'culture.expo', topics: ['culture'] }));
    await w.accepted(C.node, C.room.translate({ code: 'tr-a-expo-en', of: recordId(f) as RecordId, lang: 'en', text: 'A robot exhibition opened in the city' }));
    const tr = await translations(r.gw.agent, recordId(f) as RecordId, 'en');
    expect(tr.map(x => [x.t.text, x.hit.claims.legal_name])).toEqual([['A robot exhibition opened in the city', 'Агрегатор «Обзор»']]);

    const at = new Date(Date.now() + 2_000).toISOString();
    A.room.schedule(at, 'fact', { code: 'a-later', what: 'Итоги голосования', kind: 'politics.vote', topics: ['politics'], happened_at: at });
    const before = (await A.node.log.list()).some(x => (x.body as { code?: string }).code === 'a-later');
    expect(before).toBe(false);
    const out = await w.accepted(A.node, new Promise(res => { const off = A.room.onPublished(x => { off(); res(x); }); }));
    expect(Date.parse(out.created_at)).toBeGreaterThanOrEqual(Date.parse(at));
    expect(byCode(await searchNews(r.gw.agent, { topics: ['politics'] }), 'a-later')).toBeDefined();
  });

  test('доверенные проверяющие: в ленте их вывод виден отдельно от остальных', async () => {
    const r = await w.reader('Юра', 'N-1100');
    const tools = newsTools({ chain: w.chain })(r.gw, new HitBook());
    const run = (nm: string, a: Record<string, unknown>) => tools.find(t => t.name === nm)!.run(a) as Promise<Record<string, any>>;
    const f = await w.accepted(C.node, C.room.report({ code: 'c-bridge', what: 'Мост закроют навсегда', kind: 'transport.bridge', topics: ['bridges'], zone: NEAR }));
    await w.accepted(checker.node, checker.node.publish(w.news.did, RESPONSES_SCHEMA_NAME, RT_CHECK, { about: recordId(f), about_author: C.node.did, verdict: 'misleading', text: 'Закроют на ремонт на неделю', evidence: ['https://example.org/notice'] } as unknown as Json));
    expect((await run('news_feed', { topics: ['bridges'] })).events[0].checks).toEqual({ trusted: [], others: 1 });
    await run('news_checkers', { add: 'org:1000000000004' });
    expect((await run('news_feed', { topics: ['bridges'] })).events[0].checks).toEqual({ trusted: [{ verdict: 'misleading', by: 'Проверка фактов «Факт»' }], others: 0 });
  });

  test('снимок с устройства: свидетельство съёмки проверяется; подделку индексатор не принимает; снятое далеко — не подкрепляет', async () => {
    const v = await w.reader('Тихон', 'N-1200');
    const cam = await w.camera('К-1');
    const photo = new TextEncoder().encode('кадр: дым над складом');
    const hash = fileHash(photo);
    const cap = signCapture(cam.keys, { hash, zone: NEAR }, cam.passport);
    await w.accepted(B.node, B.room.report({ code: 'b-fire', what: 'Пожар на складе у реки', kind: 'emergency.fire', topics: ['fires'], zone: NEAR }));
    const ok = await reportFact(v.gw.agent, { code: 'w-fire', what: 'Горит склад, видно с набережной', kind: 'emergency.fire', topics: ['fires'], zone: NEAR, evidence: [hash], captures: [captureToken(cap)] }, { publicUrl: v.url });
    expect(ok.accepted).toBe(true);
    const forged = await reportFact(v.gw.agent, { code: 'w-fire-2', what: 'Горит склад', kind: 'emergency.fire', topics: ['fires'], zone: FAR, evidence: [hash], captures: [captureToken({ ...cap, zone: FAR })] }, { publicUrl: v.url });
    expect(forged.accepted).toBe(false);
    expect(forged.errors.join(' ')).toMatch(/свидетельство съёмки/);
    const away = signCapture(cam.keys, { hash: fileHash(new TextEncoder().encode('другой кадр')), zone: FAR }, cam.passport);
    const far = await reportFact(v.gw.agent, { code: 'w-fire-3', what: 'Дым над складом', kind: 'emergency.fire', topics: ['fires'], zone: NEAR, evidence: [away.hash], captures: [captureToken(away)] }, { publicUrl: v.url });
    expect(far.accepted).toBe(true);                         // подпись верна — принято, но снято за 20 км

    const r = await w.reader('Роза', 'N-1300');
    const hits = await searchNews(r.gw.agent, { topics: ['fires'] });
    const mine = byCode(hits, 'w-fire')!, other = byCode(hits, 'w-fire-3')!;
    const c1 = await capturesOf(r.gw.agent, mine);
    expect(c1.map(c => [c.ok, c.matches, c.maker, c.model])).toEqual([[true, true, 'Пример-Оптика', 'К-1']]);
    const c3 = await capturesOf(r.gw.agent, other);
    expect(c3[0]!.ok).toBe(true);
    expect(c3[0]!.matches).toBe(false);
    expect(c3[0]!.distance_m!).toBeGreaterThan(10_000);
    const captured = new Set(hits.filter(h => h === mine).map(h => h.id));
    const card = groupEvents(hits, { captured }).find(c => c.kind === 'emergency.fire')!;
    expect(card.independent).toBe(2);
    expect(card.captured).toBe(1);
  });

  test('отклики у источника: редакция видит комментарии и реакции о своих записях сразу и отвечает от своего имени', async () => {
    const r = await w.reader('Лада', 'N-1400');
    const seen: ResponseSeen[] = [];
    let wake: (() => void) | null = null;
    await A.room.watchResponses(x => { seen.push(x); wake?.(); });
    const next = (n: number) => new Promise<void>(res => { if (seen.length >= n) return res(); wake = () => { if (seen.length >= n) res(); }; });
    const f = await w.accepted(A.node, A.room.report({ code: 'a-park', what: 'В парке откроют каток', kind: 'city.park', topics: ['parks'] }));
    const hit = byCode(await searchNews(r.gw.agent, { topics: ['parks'] }), 'a-park')!;
    const base = seen.length;
    await respond(r.gw.agent, hit, { kind: 'comment', text: 'А когда именно?' }, { publicUrl: r.url });
    await next(base + 1);
    await respond(r.gw.agent, hit, { kind: 'reaction', value: 'useful' }, { publicUrl: r.url });
    await next(base + 2);
    const mine = A.room.responses(recordId(f) as RecordId);
    expect(mine.map(x => x.type).sort()).toEqual(['response.comment', 'response.reaction']);
    const q = mine.find(x => x.type === 'response.comment')!;
    await w.accepted(A.node, A.room.reply(q, 'С 1 декабря, вход свободный'));
    const d = await discussion(r.gw.agent, recordId(f) as RecordId);
    expect(d.comments.map(c => [c.text, c.from_source, c.replies.map(x => [x.text, x.from_source, x.by])])).toEqual([['А когда именно?', false, [['С 1 декабря, вход свободный', true, 'Редакция «Утро»']]]]);
  });

  test('эмбарго: партнёр получает запись заранее, запечатанной; перевод выходит сам в ту секунду, когда источник опубликовал', async () => {
    const r = await w.reader('Глеб', 'N-1500');
    const at = new Date(Date.now() + 2_500).toISOString();
    const res = await A.room.embargo(at, 'fact', { code: 'a-water', what: 'Отчёт о качестве воды: норма', kind: 'health.water', topics: ['water'], happened_at: at }, [{ did: C.node.did, url: C.url }]);
    expect(res).toEqual([{ partner: C.node.did, ok: true }]);
    expect(C.room.embargoed().map(e => [e.from, e.code, e.at])).toEqual([[A.node.did, 'a-water', at]]);
    expect(B.room.embargoed()).toEqual([]);
    expect((await A.node.log.list()).some(x => (x.body as { code?: string }).code === 'a-water')).toBe(false);
    expect(byCode(await searchNews(r.gw.agent, { topics: ['water'] }), 'a-water')).toBeUndefined();
    C.room.prepareTranslation(A.node.did, 'a-water', { code: 'tr-a-water-en', lang: 'en', text: 'Water quality report: normal' });
    expect(() => C.room.prepareTranslation(A.node.did, 'нет-такой', { code: 'x', lang: 'en', text: 'x' })).toThrow();
    const lifted = await new Promise<{ record: SignedRecord; published: SignedRecord[] }>(res => { const off = C.room.onLifted(x => { off(); res(x); }); });
    expect(Date.parse(lifted.record.created_at)).toBeGreaterThanOrEqual(Date.parse(at));
    expect(lifted.published.length).toBe(1);
    await w.accepted(C.node, Promise.resolve(lifted.published[0]!));
    expect(C.room.embargoed()).toEqual([]);
    const tr = await translations(r.gw.agent, recordId(lifted.record) as RecordId, 'en');
    expect(tr.map(x => [x.t.text, x.hit.claims.legal_name])).toEqual([['Water quality report: normal', 'Агрегатор «Обзор»']]);
  });

  test('залог очевидца: с ним лимит выше; ложный факт — жалоба, спор у арбитра, залог индексатору, факты под залогом скрыты', async () => {
    const v = await w.reader('Степан', 'N-1600', 100_000);
    const start = w.bal(v.gw.agent.party);
    const b = await witnessBond(v.gw.agent, { chain: w.chain });
    expect(w.bal(v.gw.agent.party)).toBe(start - 50_000);
    expect(activeBond(v.gw.agent)?.id).toBe(b.id);
    const rep = (n: number) => reportFact(v.gw.agent, { code: `w-flood-${n}`, what: `Подтопило улицу, снимок ${n}`, kind: 'city.flood', topics: ['floods'], zone: NEAR, evidence: [`photo-${n}`], bond: b.id }, { publicUrl: v.url });
    for (const n of [1, 2, 3]) expect((await rep(n)).accepted).toBe(true);          // без залога лимит — 2 в час
    const fake = await reportFact(v.gw.agent, { code: 'w-flood-x', what: 'Чужой залог', kind: 'city.flood', topics: ['floods'], zone: NEAR, evidence: ['p'], bond: 'sha256:' + '1'.repeat(64) }, { publicUrl: v.url });
    expect(fake.errors.join(' ')).toMatch(/залог очевидца не найден/);

    const r = await w.reader('Нина', 'N-1700');
    const hit = byCode(await searchNews(r.gw.agent, { topics: ['floods'] }), 'w-flood-3')!;
    const c = await complainNews(r.gw.agent, hit, { text: 'На этом месте сухо, снимок прошлогодний', evidence: ['https://example.org/webcam'] });
    expect(c.bond).toBe(b.id);
    await w.desk.bonds!.dispute(c.id, 'Жалоба читателя: факт ложный');
    const did = w.desk.bonds!.deals.deal(b.id)!.agreement.offer.roles.arbiter!;
    const arb = w.arbiters.find(x => x.a.did === did)!;
    const ruled = new Promise<{ forfeited: boolean }>(res => { const off = w.desk.bonds!.onRuling(x => { off(); res(x); }); });
    await arb.a.rule(b.id, { amounts: { host: 50_000 }, forfeit: ['author'], reason: 'снимок с другого года, на месте сухо' });
    expect((await ruled).forfeited).toBe(true);
    expect((await searchNews(r.gw.agent, { topics: ['floods'] })).filter(h => (h.record.body as { bond?: string }).bond === b.id)).toEqual([]);
    expect(w.bal(v.gw.agent.party)).toBe(start - 50_000);                          // залог не вернулся
  });
});
