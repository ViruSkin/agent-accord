// Сквозные сценарии «новости» (news/v0, ADR 0020): источники — редакции со своими журналами; человек подписывается на
// источник напрямую и на тему — запросом к индексатору; одно событие от разных источников — одна карточка с числом
// независимых подтверждений; правки видны историей; комментарии, реакции и проверки — отклики ядра о чужой записи.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { recordId, RESPONSES_SCHEMA_NAME, RT_CHECK, type Json, type RecordId } from '../../aox-core/src/index.ts';
import { followSource, searchNews, watchNews, groupEvents, history, respond, discussion } from '../../aox-agent/examples/news/news.ts';
import { FACT } from '../../aox-agent/examples/news/profile.ts';
import type { Hit } from '../../aox-agent/src/index.ts';
import { HitBook } from '../../aox-gateway/src/tools.ts';
import { newsTools } from '../../aox-gateway/examples/news/news.ts';
import { startNewsWorld, CITY, NEAR, FAR, type NewsWorld, type Reader, type Source } from '../src/news-world.ts';

let w: NewsWorld;
let A: Source, A2: Source, B: Source, C: Source, checker: Source;
beforeAll(async () => {
  w = await startNewsWorld({ dir: new URL('../.test-data/news/', import.meta.url).pathname, tune: f => { f.rules.comments_per_hour = 3; } });
  A = await w.source('a', 'Редакция «Утро»', '1000000000001');
  A2 = await w.source('a2', 'Редакция «Утро»', '1000000000001');        // второй узел той же редакции
  B = await w.source('b', 'Городская служба оповещения', '1000000000002');
  C = await w.source('c', 'Агрегатор «Обзор»', '1000000000003');
  checker = await w.source('check', 'Проверка фактов «Факт»', '1000000000004');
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
    const tools = newsTools()(r.gw, new HitBook());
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
});
