// Пример: новости (news/v0, ADR 0020) для ИИ-агентов через шлюз. Источник — журнал редакции (подписка напрямую), тема —
// подписка на запрос у индексаторов новостей. Ленту из фактов собирает ИИ человека: одно событие — одна карточка с числом
// независимых источников, у каждой записи — история правок, комментарии, реакции и проверки. Подачу (коротко, подробно,
// голосом) ИИ выбирает сам под своего человека; каждое утверждение — со ссылкой на подписанный факт.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CHECK_VERDICTS, recordId, distanceM, type Json, type RecordId } from 'aox-core';
import { searchNews, watchNews, followSource, groupEvents, history, respond, discussion, type Interest, type NewsWatch } from '../../../aox-agent/examples/news/news.ts';
import { FACT, STORY, anchorOf, type Fact, type Story } from '../../../aox-agent/examples/news/profile.ts';
import type { Hit } from '../../../aox-agent/src/index.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

interface Topic { name: string; interest: Interest }
const topicsFile = (gw: Gateway) => join(gw.dir, 'news-topics.json');
const loadTopics = (gw: Gateway): Topic[] => existsSync(topicsFile(gw)) ? JSON.parse(readFileSync(topicsFile(gw), 'utf8')) as Topic[] : [];
const saveTopics = (gw: Gateway, t: Topic[]) => writeFileSync(topicsFile(gw), JSON.stringify(t, null, 2) + '\n');
const watches = new WeakMap<Gateway, Map<string, NewsWatch>>();

const label = (h: Hit) => typeof h.claims.legal_name === 'string' ? h.claims.legal_name : h.claims.organization ? 'организация' : 'человек';
const pushHit = (gw: Gateway, topic: string, h: Hit) => {
  const b = h.record.body as unknown as Fact & Story;
  gw.push('news.new', { topic, type: h.record.type, id: h.id, text: b.what ?? b.title, source: label(h), at: b.happened_at ?? h.record.created_at } as unknown as Json);
};
function watchTopic(gw: Gateway, t: Topic) {
  const m = watches.get(gw) ?? new Map<string, NewsWatch>(); watches.set(gw, m);
  m.get(t.name)?.close();
  const w = watchNews(gw.agent, t.interest, h => pushHit(gw, t.name, h));
  m.set(t.name, w);
  return w.ready;
}
/** Вместе со шлюзом: подписки на темы человека — снова, по соединению. */
export function startNews(gw: Gateway) {
  if (watches.has(gw)) return;
  watches.set(gw, new Map());
  for (const t of loadTopics(gw)) void watchTopic(gw, t).catch(() => {});
}
export function stopNews(gw: Gateway) { for (const w of watches.get(gw)?.values() ?? []) w.close(); watches.delete(gw); }

export const newsSphere = (): Sphere => ({
  name: 'news', title: 'Новости', schemas: ['news'], start: startNews, tools: newsTools(),
  about: 'Факты и материалы источников: подписка на источник и на тему (место, рубрики, теги), лента событий с числом независимых подтверждений, история правок, комментарии, реакции, проверки.',
});

const interestInput = {
  topics: z.array(z.string()).optional().describe('рубрики'), tags: z.array(z.string()).optional(), kind: z.string().optional().describe('вид события'),
  text: z.string().optional(), near_me_radius_m: z.number().int().positive().optional().describe('место события — в радиусе от зоны человека'),
};
const interestOf = (gw: Gateway, x: Record<string, unknown>, since?: string): Interest => {
  const zone = gw.owner().zone;
  if (x.near_me_radius_m && !zone) throw new Error('у человека не задана зона');
  return { ...(x.topics ? { topics: x.topics as string[] } : {}), ...(x.tags ? { tags: x.tags as string[] } : {}), ...(x.kind ? { kind: String(x.kind) } : {}),
    ...(x.text ? { text: String(x.text) } : {}), ...(since ? { since } : {}), ...(x.near_me_radius_m ? { near: { lat_e6: zone!.lat_e6, lon_e6: zone!.lon_e6, radius_m: Number(x.near_me_radius_m) } } : {}) };
};

export function newsTools() {
  return (gw: Gateway, book: HitBook): Tool[] => {
    startNews(gw);
    const a = gw.agent;
    const short = (h: Hit) => { const b = h.record.body as unknown as Fact & Story; return { hit: book.put(h), type: h.record.type === FACT ? 'fact' : 'story', text: b.what ?? b.title, kind: b.kind ?? b.form, source: label(h), anchor: anchorOf(h.claims, h.author), status: b.status, at: b.happened_at ?? h.record.created_at, corrected: !!b.note && b.status === 'published' }; };
    return [{
      name: 'news_sources', title: 'Источники новостей',
      description: 'Свои источники — журналы редакций и служб, на которые человек подписан напрямую (без индексатора): новые записи приходят сразу. add_url — подписаться по ссылке (паспорт организации проверяется). Без параметров — список.',
      input: z.object({ add_url: z.string().optional() }),
      async run(x) {
        if (x.add_url) await followSource(a, String(x.add_url));
        return { sources: a.nodes.list().map(n => ({ did: n.did, name: n.name, legal_name: n.claims.legal_name ?? null, active: !n.dropped, reason: n.dropped })) } as unknown as Json;
      },
    }, {
      name: 'news_topics', title: 'Темы человека',
      description: 'Подписки на темы: место события, рубрики, теги, вид, слова. Новая запись под тему приходит событием news.new (у индексаторов — подписка на запрос, у своих источников — по журналу). add — добавить или заменить по имени, remove — убрать. Без параметров — список.',
      input: z.object({ add: z.object({ name: z.string(), ...interestInput }).optional(), remove: z.string().optional() }),
      async run(x) {
        let list = loadTopics(gw);
        if (x.remove) { list = list.filter(t => t.name !== x.remove); watches.get(gw)?.get(String(x.remove))?.close(); watches.get(gw)?.delete(String(x.remove)); }
        if (x.add) {
          const add = x.add as Record<string, unknown>;
          const t: Topic = { name: String(add.name), interest: interestOf(gw, add) };
          list = [...list.filter(y => y.name !== t.name), t];
          await watchTopic(gw, t);
        }
        saveTopics(gw, list);
        return { topics: list } as unknown as Json;
      },
    }, {
      name: 'news_feed', title: 'Лента: события из фактов',
      description: 'Факты по интересу человека, склеенные в события: одно событие от разных источников — одна карточка. independent — сколько разных источников сообщили сами (два аккаунта одной редакции — один; пересказ чужого факта не считается). Материалы (репортажи, разборы, мнения) — отдельно. Новость человеку пиши сам, под него, и ссылайся на факты (hit).',
      input: z.object({ ...interestInput, since_hours: z.number().int().positive().optional().describe('по умолчанию 24') }),
      async run(x) {
        const since = new Date(Date.now() - Number(x.since_hours ?? 24) * 3_600_000).toISOString();
        const i = interestOf(gw, x as Record<string, unknown>, since);
        const { near, ...wide } = i;
        const [facts, all] = await Promise.all([searchNews(a, i, FACT), searchNews(a, { ...wide, since: undefined }, STORY)]);
        // материал — в ленту, если он о найденных фактах; без места — только так, с местом — если он в зоне
        const found = new Set(facts.map(h => h.id));
        const stories = all.filter(h => { const s = h.record.body as unknown as Story; return (s.facts ?? []).some(id => found.has(id)) || (!near || (s.zone && distanceM(near, s.zone) <= near.radius_m)); });
        const events = groupEvents(facts).map(c => ({ kind: c.kind, what: c.what, happened_at: c.happened_at, place: c.place, independent: c.independent, retold: c.retold, facts: c.facts.map(short) }));
        return { events, stories: stories.map(short) } as unknown as Json;
      },
    }, {
      name: 'news_read', title: 'Прочитать запись',
      description: 'Факт или материал по hit: текст, на чём основан, история правок (из журнала источника — старые версии не спрятать), комментарии деревом, реакции (по людям, не по аккаунтам), проверки с доказательствами.',
      input: z.object({ hit: z.string() }),
      async run(x) {
        const h = book.get(String(x.hit));
        const [versions, talk] = await Promise.all([history(a, h), discussion(a, h.id)]);
        return { ...short(h), body: h.record.body, signed_by: h.author, versions, ...talk } as unknown as Json;
      },
    }, {
      name: 'news_respond', title: 'Откликнуться',
      description: 'От имени человека, публично: comment (reply_to — id комментария для ответа), reaction (value из словаря индексатора), check (verdict и доказательства). Отклик ложится в журнал человека; индексатор принимает по своим правилам (одна реакция и одна проверка от человека, лимит комментариев). Подтверждает человек.',
      input: z.object({ hit: z.string(), kind: z.enum(['comment', 'reaction', 'check']), text: z.string().optional(), reply_to: z.string().optional(),
        value: z.string().optional(), verdict: z.enum(CHECK_VERDICTS).optional(), evidence: z.array(z.string()).optional() }),
      async run(x) {
        const h = book.get(String(x.hit));
        if (!gw.url) throw new Error('у шлюза нет адреса для других участников');
        const input = x.kind === 'comment' ? { kind: 'comment' as const, text: String(x.text ?? ''), ...(x.reply_to ? { parent: String(x.reply_to) as RecordId } : {}) }
          : x.kind === 'reaction' ? { kind: 'reaction' as const, value: String(x.value ?? '') }
          : { kind: 'check' as const, verdict: x.verdict as typeof CHECK_VERDICTS[number], text: String(x.text ?? ''), evidence: (x.evidence as string[] | undefined) ?? [] };
        return askHuman(gw, `Публично: ${x.kind === 'comment' ? 'комментарий' : x.kind === 'reaction' ? 'реакция' : 'проверка'} к записи «${short(h).text.slice(0, 60)}»`, input as unknown as Json, async () => {
          const r = await respond(a, h, input, { publicUrl: gw.url! });
          return { id: recordId(r.record), accepted: r.accepted, refused: r.errors } as unknown as Json;
        });
      },
    }];
  };
}
