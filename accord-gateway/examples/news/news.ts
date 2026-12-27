// Пример: новости (news/v0, ADR 0020) для ИИ-агентов через шлюз. Источник — журнал редакции (подписка напрямую), тема —
// подписка на запрос у индексаторов новостей. Ленту из фактов собирает ИИ человека: одно событие — одна карточка с числом
// независимых источников, у каждой записи — история правок, комментарии, реакции и проверки. Подачу (коротко, подробно,
// голосом) ИИ выбирает сам под своего человека; каждое утверждение — со ссылкой на подписанный факт.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CHECK_VERDICTS, recordId, distanceM, type Json, type RecordId } from 'accord-core';
import { searchNews, watchNews, followSource, groupEvents, history, respond, discussion, reportFact, translations, readStory, budget, setBudget, checksFor, capturesOf, activeBond, witnessBond, complainNews, NeedsConsent, type Interest, type NewsWatch } from '../../../accord-agent/examples/news/news.ts';
import type { ChainRef } from '../../../accord-agent/examples/media/media.ts';
import { FACT, STORY, anchorOf, type Fact, type Story } from '../../../accord-agent/examples/news/profile.ts';
import type { Hit } from '../../../accord-agent/src/index.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

interface Topic { name: string; interest: Interest }
const topicsFile = (gw: Gateway) => join(gw.dir, 'news-topics.json');
const loadTopics = (gw: Gateway): Topic[] => existsSync(topicsFile(gw)) ? JSON.parse(readFileSync(topicsFile(gw), 'utf8')) as Topic[] : [];
const saveTopics = (gw: Gateway, t: Topic[]) => writeFileSync(topicsFile(gw), JSON.stringify(t, null, 2) + '\n');
const watches = new WeakMap<Gateway, Map<string, NewsWatch>>();

const label = (h: Hit) => typeof h.claims.legal_name === 'string' ? h.claims.legal_name : h.claims.organization ? 'организация' : h.record.type === FACT ? 'очевидец' : 'человек';
const checkersFile = (gw: Gateway) => join(gw.dir, 'news-checkers.json');
const trustedCheckers = (gw: Gateway): string[] => existsSync(checkersFile(gw)) ? JSON.parse(readFileSync(checkersFile(gw), 'utf8')) as string[] : [];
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

export const newsSphere = (o: { chain: ChainRef }): Sphere => ({
  name: 'news', title: 'Новости', schemas: ['news'], start: startNews, tools: newsTools(o),
  about: 'Факты и материалы источников: подписка на источник и на тему (место, рубрики, теги), лента событий с числом независимых подтверждений, история правок и переводы, комментарии, реакции, проверки; сообщить факт очевидцем; платные материалы — агент покупает сам в пределах бюджета человека.',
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

export function newsTools(o: { chain: ChainRef }) {
  return (gw: Gateway, book: HitBook): Tool[] => {
    startNews(gw);
    const a = gw.agent;
    const short = (h: Hit) => { const b = h.record.body as unknown as Fact & Story; return { hit: book.put(h), type: h.record.type === FACT ? 'fact' : 'story', text: b.what ?? b.title, kind: b.kind ?? b.form, source: label(h), anchor: anchorOf(h.claims, h.author), status: b.status, at: b.happened_at ?? h.record.created_at, corrected: !!b.note && b.status === 'published', ...(b.price ? { price: b.price } : {}), ...(b.bond ? { bonded: true } : {}) }; };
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
      description: 'Факты по интересу человека, склеенные в события: одно событие от разных источников — одна карточка. independent — сколько разных источников сообщили сами (два аккаунта одной редакции — один; пересказ чужого факта не считается; очевидцы — тоже источники). captured — сколько фактов подкреплены снимком, который подписало устройство с проверенным паспортом, рядом с местом и временем факта. checks.trusted — выводы проверяющих, которым доверяет человек (news_checkers). Материалы (репортажи, разборы, мнения; у платных — price) — отдельно. Новость человеку пиши сам, под него, и ссылайся на факты (hit).',
      input: z.object({ ...interestInput, since_hours: z.number().int().positive().optional().describe('по умолчанию 24') }),
      async run(x) {
        const since = new Date(Date.now() - Number(x.since_hours ?? 24) * 3_600_000).toISOString();
        const i = interestOf(gw, x as Record<string, unknown>, since);
        const { near, ...wide } = i;
        const [facts, all] = await Promise.all([searchNews(a, i, FACT), searchNews(a, { ...wide, since: undefined }, STORY)]);
        // материал — в ленту, если он о найденных фактах; без места — только так, с местом — если он в зоне
        const found = new Set(facts.map(h => h.id));
        const stories = all.filter(h => { const s = h.record.body as unknown as Story; return (s.facts ?? []).some(id => found.has(id)) || (!near || (s.zone && distanceM(near, s.zone) <= near.radius_m)); });
        const checks = await checksFor(a, facts.map(h => h.id), trustedCheckers(gw));
        const captured = new Set<RecordId>();
        await Promise.all(facts.map(async h => { if ((await capturesOf(a, h)).some(c => c.matches)) captured.add(h.id); }));
        const events = groupEvents(facts, { captured }).map(c => {
          const cs = c.facts.flatMap(h => checks.get(h.id) ?? []);
          return { kind: c.kind, what: c.what, happened_at: c.happened_at, place: c.place, independent: c.independent, retold: c.retold, captured: c.captured, facts: c.facts.map(short),
            checks: { trusted: cs.filter(x => x.trusted).map(x => ({ verdict: x.verdict, by: x.by })), others: cs.filter(x => !x.trusted).length } };
        });
        return { events, stories: stories.map(short) } as unknown as Json;
      },
    }, {
      name: 'news_read', title: 'Прочитать запись',
      description: 'Факт или материал по hit: текст, на чём основан, история правок (из журнала источника — старые версии не спрятать), переводы (lang — на какой язык), свидетельства съёмки (captures: устройство, производитель, модель, когда и как далеко от места факта снято, matches), комментарии деревом (from_source — ответ самого источника), реакции (по людям, не по аккаунтам), проверки с доказательствами (trusted — от доверенных проверяющих). Платный материал: в пределах бюджета человека (news_budget) шлюз покупает сам и отдаёт полный текст; сверх бюджета — paid.needs_consent, тогда спроси человека (news_buy).',
      input: z.object({ hit: z.string(), lang: z.string().optional() }),
      async run(x) {
        const h = book.get(String(x.hit));
        const [versions, talk, tr, caps] = await Promise.all([history(a, h), discussion(a, h.id), translations(a, h.id, x.lang ? String(x.lang) : undefined), capturesOf(a, h)]);
        const trusted = trustedCheckers(gw);
        let paid: Json | undefined, text: string | undefined;
        if (h.record.type === STORY && (h.record.body as unknown as Story).price) {
          try { const r = await readStory(a, h, { chain: o.chain }); text = r.text; paid = { price: (h.record.body as unknown as Story).price!, bought_now: r.bought } as unknown as Json; if (r.bought) gw.push('news.bought', { hit: h.id, price: r.bought } as unknown as Json); }
          catch (e) { if (!(e instanceof NeedsConsent)) throw e; paid = { price: e.price, needs_consent: e.reason } as unknown as Json; }
        }
        return { ...short(h), body: h.record.body, ...(text ? { full_text: text } : {}), ...(paid ? { paid } : {}), signed_by: h.author, versions,
          ...(caps.length ? { captures: caps } : {}),
          translations: tr.map(t => ({ lang: t.t.lang, title: t.t.title ?? null, text: t.t.text, by: label(t.hit) })),
          ...talk, checks: talk.checks.map(c => ({ ...c, trusted: trusted.includes(c.anchor) })) } as unknown as Json;
      },
    }, {
      name: 'news_buy', title: 'Купить материал сверх бюджета',
      description: 'Платный материал, на который бюджета не хватило: купить с согласия человека (навсегда, доступ — именной). Подтверждает человек.',
      input: z.object({ hit: z.string() }),
      async run(x) {
        const h = book.get(String(x.hit));
        const s = h.record.body as unknown as Story;
        if (!s.price) throw new Error('материал бесплатный — news_read');
        return askHuman(gw, `Купить «${s.title}» за ${s.price.amount / 100} ${s.price.currency}`, { price: s.price, source: label(h) } as unknown as Json, async () => {
          const r = await readStory(a, h, { chain: o.chain, consent: true });
          return { full_text: r.text, price: r.bought } as unknown as Json;
        });
      },
    }, {
      name: 'news_budget', title: 'Бюджет на новости',
      description: 'Правило человека: сколько в месяц и сколько за один материал шлюз может тратить на платные материалы без вопроса. Без параметров — правило и потрачено за месяц. Задать или изменить — с подтверждения человека.',
      input: z.object({ monthly: z.number().int().positive().optional().describe('в минимальных единицах'), per_item: z.number().int().positive().optional(), currency: z.string().optional() }),
      async run(x) {
        if (x.monthly === undefined && x.per_item === undefined) return budget(a) as unknown as Json;
        const cur = String(x.currency ?? budget(a).rule?.monthly.currency ?? 'RUB');
        const rule = { monthly: { amount: Number(x.monthly ?? budget(a).rule?.monthly.amount ?? 0), currency: cur }, per_item: { amount: Number(x.per_item ?? budget(a).rule?.per_item.amount ?? 0), currency: cur } };
        return askHuman(gw, `Новости: до ${rule.monthly.amount / 100} ${cur} в месяц, не дороже ${rule.per_item.amount / 100} ${cur} за материал`, rule as unknown as Json, async () => { setBudget(a, rule); return budget(a) as unknown as Json; });
      },
    }, {
      name: 'news_checkers', title: 'Доверенные проверяющие',
      description: 'Кому из проверяющих доверяет человек (якорь из проверки: org:<номер> или якорь человека). Их выводы показываются отдельно в ленте и при чтении. add / remove; без параметров — список.',
      input: z.object({ add: z.string().optional(), remove: z.string().optional() }),
      async run(x) {
        let l = trustedCheckers(gw);
        if (x.add) l = [...new Set([...l, String(x.add)])];
        if (x.remove) l = l.filter(y => y !== x.remove);
        writeFileSync(checkersFile(gw), JSON.stringify(l, null, 2));
        return { trusted: l } as unknown as Json;
      },
    }, {
      name: 'news_report', title: 'Сообщить факт очевидцем',
      description: 'Человек видел событие сам: факт от его имени (видно только его якорь, не имя). Место — зона человека или указанная точка; хотя бы одно доказательство (хеш снимка, ссылка). captures — свидетельства съёмки от камеры человека (строки axc0.…): устройство подписало снимок, время и место; снимок должен быть среди evidence. Есть залог очевидца (news_bond) — факт идёт под ним. Индексатор ограничивает число фактов в час на человека. Подтверждает человек.',
      input: z.object({ what: z.string(), kind: z.string(), topics: z.array(z.string()).optional(), place: z.string().optional(), evidence: z.array(z.string()).min(1),
        captures: z.array(z.string()).optional(), lat_e6: z.number().int().optional(), lon_e6: z.number().int().optional() }),
      async run(x) {
        if (!gw.url) throw new Error('у шлюза нет адреса для других участников');
        const zone = x.lat_e6 !== undefined && x.lon_e6 !== undefined ? { lat_e6: Number(x.lat_e6), lon_e6: Number(x.lon_e6) } : gw.owner().zone;
        if (!zone) throw new Error('нужно место: зона человека или lat_e6/lon_e6');
        const f = { code: `w-${crypto.randomUUID()}`, what: String(x.what), kind: String(x.kind), zone, evidence: x.evidence as string[], ...(x.captures ? { captures: x.captures as string[] } : {}), ...(activeBond(a) ? { bond: activeBond(a)!.id } : {}), ...(x.topics ? { topics: x.topics as string[] } : {}), ...(x.place ? { place: String(x.place) } : {}) };
        return askHuman(gw, `Сообщить как очевидец: «${f.what}»`, f as unknown as Json, async () => {
          const r = await reportFact(a, f, { publicUrl: gw.url! });
          return { id: recordId(r.record), accepted: r.accepted, refused: r.errors } as unknown as Json;
        });
      },
    }, {
      name: 'news_bond', title: 'Залог очевидца',
      description: 'Залог очевидца у индексатора новостей: с ним лимит фактов в час выше, а у фактов человека — отметка bonded. Вернётся сам в срок; потерять — только если на факт пожаловались и арбитр решил, что он ложный. post: true — внести (подтверждает человек). Без параметров — действующий залог.',
      input: z.object({ post: z.boolean().optional() }),
      async run(x) {
        if (!x.post) return { bond: activeBond(a) } as unknown as Json;
        const ix = a.indexers().find(i => i.schemas.some(s => s.name === 'news'));
        if (!ix) throw new Error('нет подключённого индексатора новостей');
        const { terms } = await (await import('../../../accord-agent/examples/bond/bond.ts')).bondTerms(a, { did: ix.did, url: ix.url }, { witness: true });
        return askHuman(gw, `Залог очевидца ${terms.deposit.amount / 100} ${terms.deposit.currency} на ${Math.round(terms.term_ms / 86_400_000)} дн. (вернётся сам; потерять — только по решению арбитра)`, { deposit: terms.deposit, term_ms: terms.term_ms, rules: terms.rules ?? null } as unknown as Json, async () => {
          const b = await witnessBond(a, { chain: o.chain, indexer: ix.did, maxDeposit: terms.deposit.amount });
          return { bond: b } as unknown as Json;
        });
      },
    }, {
      name: 'news_complain', title: 'Пожаловаться на запись',
      description: 'Жалоба индексатору новостей на запись (например, ложный факт очевидца) с доказательствами. Если за фактом стоит залог, индексатор может открыть спор у арбитра. Не публично, но от имени человека — подтверждает человек.',
      input: z.object({ hit: z.string(), text: z.string(), evidence: z.array(z.string()).min(1) }),
      async run(x) {
        const h = book.get(String(x.hit));
        return askHuman(gw, `Пожаловаться на «${short(h).text.slice(0, 60)}»`, { text: String(x.text), evidence: x.evidence as string[] } as unknown as Json, async () =>
          complainNews(a, h, { text: String(x.text), evidence: x.evidence as string[] }) as unknown as Json);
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
