// Example: news (news/v0, ADR 0020) for AI agents through the gateway. A source is a newsroom's journal (a direct subscription), a topic is
// a subscription to a query at news indexers. The person's AI builds the feed from facts: one event — one card with the number of
// independent sources, and every record has its edit history, comments, reactions and checks. The AI chooses the presentation (short, detailed,
// spoken) itself for its person; every statement links to a signed fact.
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

const label = (h: Hit) => typeof h.claims.legal_name === 'string' ? h.claims.legal_name : h.claims.organization ? 'organisation' : h.record.type === FACT ? 'eyewitness' : 'person';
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
/** Together with the gateway: subscriptions to the person's topics are restored, over a connection. */
export function startNews(gw: Gateway) {
  if (watches.has(gw)) return;
  watches.set(gw, new Map());
  for (const t of loadTopics(gw)) void watchTopic(gw, t).catch(() => {});
}
export function stopNews(gw: Gateway) { for (const w of watches.get(gw)?.values() ?? []) w.close(); watches.delete(gw); }

export const newsSphere = (o: { chain: ChainRef }): Sphere => ({
  name: 'news', title: 'News', schemas: ['news'], start: startNews, tools: newsTools(o),
  about: 'Facts and stories from sources: subscribing to a source and to a topic (place, sections, tags), a feed of events with the number of independent confirmations, edit history and translations, comments, reactions, checks; reporting a fact as an eyewitness; paid stories — the agent buys them itself within the person\'s budget.',
});

const interestInput = {
  topics: z.array(z.string()).optional().describe('sections'), tags: z.array(z.string()).optional(), kind: z.string().optional().describe('kind of event'),
  text: z.string().optional(), near_me_radius_m: z.number().int().positive().optional().describe('the event\'s place is within a radius of the person\'s area'),
};
const interestOf = (gw: Gateway, x: Record<string, unknown>, since?: string): Interest => {
  const zone = gw.owner().zone;
  if (x.near_me_radius_m && !zone) throw new Error('the person\'s area is not set');
  return { ...(x.topics ? { topics: x.topics as string[] } : {}), ...(x.tags ? { tags: x.tags as string[] } : {}), ...(x.kind ? { kind: String(x.kind) } : {}),
    ...(x.text ? { text: String(x.text) } : {}), ...(since ? { since } : {}), ...(x.near_me_radius_m ? { near: { lat_e6: zone!.lat_e6, lon_e6: zone!.lon_e6, radius_m: Number(x.near_me_radius_m) } } : {}) };
};

export function newsTools(o: { chain: ChainRef }) {
  return (gw: Gateway, book: HitBook): Tool[] => {
    startNews(gw);
    const a = gw.agent;
    const short = (h: Hit) => { const b = h.record.body as unknown as Fact & Story; return { hit: book.put(h), type: h.record.type === FACT ? 'fact' : 'story', text: b.what ?? b.title, kind: b.kind ?? b.form, source: label(h), anchor: anchorOf(h.claims, h.author), status: b.status, at: b.happened_at ?? h.record.created_at, corrected: !!b.note && b.status === 'published', ...(b.price ? { price: b.price } : {}), ...(b.bond ? { bonded: true } : {}) }; };
    return [{
      name: 'news_sources', title: 'News sources',
      description: 'The person\'s own sources: journals of newsrooms and services they are subscribed to directly (without an indexer); new records arrive immediately. add_url — subscribe by link (the organisation\'s passport is checked). Without parameters — the list.',
      input: z.object({ add_url: z.string().optional() }),
      async run(x) {
        if (x.add_url) await followSource(a, String(x.add_url));
        return { sources: a.nodes.list().map(n => ({ did: n.did, name: n.name, legal_name: n.claims.legal_name ?? null, active: !n.dropped, reason: n.dropped })) } as unknown as Json;
      },
    }, {
      name: 'news_topics', title: 'The person\'s topics',
      description: 'Subscriptions to topics: place of the event, sections, tags, kind, words. A new record on a topic arrives as a news.new event (from indexers — a query subscription, from the person\'s own sources — through the journal). add — add or replace by name, remove — remove. Without parameters — the list.',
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
      name: 'news_feed', title: 'Feed: events built from facts',
      description: 'Facts matching the person\'s interests, merged into events: one event from different sources is one card. independent — how many different sources reported it themselves (two accounts of one newsroom count as one; retelling someone else\'s fact does not count; eyewitnesses are sources too). captured — how many facts are backed by a photo signed by a device with a verified passport, near the place and time of the fact. checks.trusted — the conclusions of checkers the person trusts (news_checkers). Stories (reports, analysis, opinion; paid ones have price) are listed separately. Write the news for the person yourself, to suit them, and link to the facts (hit).',
      input: z.object({ ...interestInput, since_hours: z.number().int().positive().optional().describe('24 by default') }),
      async run(x) {
        const since = new Date(Date.now() - Number(x.since_hours ?? 24) * 3_600_000).toISOString();
        const i = interestOf(gw, x as Record<string, unknown>, since);
        const { near, ...wide } = i;
        const [facts, all] = await Promise.all([searchNews(a, i, FACT), searchNews(a, { ...wide, since: undefined }, STORY)]);
        // a story goes into the feed if it is about the facts found; without a place — only this way, with a place — if it is in the area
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
      name: 'news_read', title: 'Read a record',
      description: 'A fact or a story by hit: the text, what it is based on, the edit history (from the source\'s journal, so old versions cannot be hidden), translations (lang — into which language), capture proofs (captures: device, manufacturer, model, when and how far from the fact\'s place it was taken, matches), comments as a tree (from_source — the source\'s own answer), reactions (by people, not by accounts), checks with evidence (trusted — from trusted checkers). A paid story: within the person\'s budget (news_budget) the gateway buys it itself and returns the full text; beyond the budget — paid.needs_consent, then ask the person (news_buy).',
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
      name: 'news_buy', title: 'Buy a story beyond the budget',
      description: 'A paid story the budget did not cover: buy it with the person\'s consent (permanently, the access is personal). The person confirms it.',
      input: z.object({ hit: z.string() }),
      async run(x) {
        const h = book.get(String(x.hit));
        const s = h.record.body as unknown as Story;
        if (!s.price) throw new Error('the story is free — use news_read');
        return askHuman(gw, `Buy "${s.title}" for ${s.price.amount / 100} ${s.price.currency}`, { price: s.price, source: label(h) } as unknown as Json, async () => {
          const r = await readStory(a, h, { chain: o.chain, consent: true });
          return { full_text: r.text, price: r.bought } as unknown as Json;
        });
      },
    }, {
      name: 'news_budget', title: 'News budget',
      description: 'The person\'s rule: how much per month and per story the gateway may spend on paid stories without asking. Without parameters — the rule and what has been spent this month. Setting or changing it needs the person\'s confirmation.',
      input: z.object({ monthly: z.number().int().positive().optional().describe('in minor units'), per_item: z.number().int().positive().optional(), currency: z.string().optional() }),
      async run(x) {
        if (x.monthly === undefined && x.per_item === undefined) return budget(a) as unknown as Json;
        const cur = String(x.currency ?? budget(a).rule?.monthly.currency ?? 'RUB');
        const rule = { monthly: { amount: Number(x.monthly ?? budget(a).rule?.monthly.amount ?? 0), currency: cur }, per_item: { amount: Number(x.per_item ?? budget(a).rule?.per_item.amount ?? 0), currency: cur } };
        return askHuman(gw, `News: up to ${rule.monthly.amount / 100} ${cur} per month, at most ${rule.per_item.amount / 100} ${cur} per story`, rule as unknown as Json, async () => { setBudget(a, rule); return budget(a) as unknown as Json; });
      },
    }, {
      name: 'news_checkers', title: 'Trusted checkers',
      description: 'Which checkers the person trusts (an anchor from a check: org:<number> or a person\'s anchor). Their conclusions are shown separately in the feed and when reading. add / remove; without parameters — the list.',
      input: z.object({ add: z.string().optional(), remove: z.string().optional() }),
      async run(x) {
        let l = trustedCheckers(gw);
        if (x.add) l = [...new Set([...l, String(x.add)])];
        if (x.remove) l = l.filter(y => y !== x.remove);
        writeFileSync(checkersFile(gw), JSON.stringify(l, null, 2));
        return { trusted: l } as unknown as Json;
      },
    }, {
      name: 'news_report', title: 'Report a fact as an eyewitness',
      description: 'The person saw the event themselves: a fact in their name (only their anchor is visible, not their name). The place is the person\'s area or a given point; at least one piece of evidence is required (a photo\'s hash, a link). captures — capture proofs from the person\'s camera (strings axc0.…): the device signed the photo, the time and the place; the photo must be among evidence. If there is a witness bond (news_bond), the fact goes under it. The indexer limits the number of facts per hour per person. The person confirms it.',
      input: z.object({ what: z.string(), kind: z.string(), topics: z.array(z.string()).optional(), place: z.string().optional(), evidence: z.array(z.string()).min(1),
        captures: z.array(z.string()).optional(), lat_e6: z.number().int().optional(), lon_e6: z.number().int().optional() }),
      async run(x) {
        if (!gw.url) throw new Error('the gateway has no address for other participants');
        const zone = x.lat_e6 !== undefined && x.lon_e6 !== undefined ? { lat_e6: Number(x.lat_e6), lon_e6: Number(x.lon_e6) } : gw.owner().zone;
        if (!zone) throw new Error('a place is required: the person\'s area or lat_e6/lon_e6');
        const f = { code: `w-${crypto.randomUUID()}`, what: String(x.what), kind: String(x.kind), zone, evidence: x.evidence as string[], ...(x.captures ? { captures: x.captures as string[] } : {}), ...(activeBond(a) ? { bond: activeBond(a)!.id } : {}), ...(x.topics ? { topics: x.topics as string[] } : {}), ...(x.place ? { place: String(x.place) } : {}) };
        return askHuman(gw, `Report as an eyewitness: "${f.what}"`, f as unknown as Json, async () => {
          const r = await reportFact(a, f, { publicUrl: gw.url! });
          return { id: recordId(r.record), accepted: r.accepted, refused: r.errors } as unknown as Json;
        });
      },
    }, {
      name: 'news_bond', title: 'Witness bond',
      description: 'A witness bond at a news indexer: it raises the limit of facts per hour and marks the person\'s facts as bonded. It returns by itself at the end of its term; it can be lost only if someone complained about a fact and an arbiter ruled that it was false. post: true — place it (the person confirms it). Without parameters — the current bond.',
      input: z.object({ post: z.boolean().optional() }),
      async run(x) {
        if (!x.post) return { bond: activeBond(a) } as unknown as Json;
        const ix = a.indexers().find(i => i.schemas.some(s => s.name === 'news'));
        if (!ix) throw new Error('no news indexer is connected');
        const { terms } = await (await import('../../../accord-agent/examples/bond/bond.ts')).bondTerms(a, { did: ix.did, url: ix.url }, { witness: true });
        return askHuman(gw, `Witness bond ${terms.deposit.amount / 100} ${terms.deposit.currency} for ${Math.round(terms.term_ms / 86_400_000)} days (returns by itself; can be lost only by an arbiter's ruling)`, { deposit: terms.deposit, term_ms: terms.term_ms, rules: terms.rules ?? null } as unknown as Json, async () => {
          const b = await witnessBond(a, { chain: o.chain, indexer: ix.did, maxDeposit: terms.deposit.amount });
          return { bond: b } as unknown as Json;
        });
      },
    }, {
      name: 'news_complain', title: 'Complain about a record',
      description: 'A complaint to a news indexer about a record (for example, an eyewitness\'s false fact) with evidence. If there is a bond behind the fact, the indexer can open a dispute with an arbiter. It is not public but is made in the person\'s name, so the person confirms it.',
      input: z.object({ hit: z.string(), text: z.string(), evidence: z.array(z.string()).min(1) }),
      async run(x) {
        const h = book.get(String(x.hit));
        return askHuman(gw, `Complain about "${short(h).text.slice(0, 60)}"`, { text: String(x.text), evidence: x.evidence as string[] } as unknown as Json, async () =>
          complainNews(a, h, { text: String(x.text), evidence: x.evidence as string[] }) as unknown as Json);
      },
    }, {
      name: 'news_respond', title: 'Respond',
      description: 'In the person\'s name, publicly: comment (reply_to — id of the comment being answered), reaction (value from the indexer\'s vocabulary), check (verdict and evidence). The response goes into the person\'s journal; the indexer accepts it by its own rules (one reaction and one check per person, a limit on comments). The person confirms it.',
      input: z.object({ hit: z.string(), kind: z.enum(['comment', 'reaction', 'check']), text: z.string().optional(), reply_to: z.string().optional(),
        value: z.string().optional(), verdict: z.enum(CHECK_VERDICTS).optional(), evidence: z.array(z.string()).optional() }),
      async run(x) {
        const h = book.get(String(x.hit));
        if (!gw.url) throw new Error('the gateway has no address for other participants');
        const input = x.kind === 'comment' ? { kind: 'comment' as const, text: String(x.text ?? ''), ...(x.reply_to ? { parent: String(x.reply_to) as RecordId } : {}) }
          : x.kind === 'reaction' ? { kind: 'reaction' as const, value: String(x.value ?? '') }
          : { kind: 'check' as const, verdict: x.verdict as typeof CHECK_VERDICTS[number], text: String(x.text ?? ''), evidence: (x.evidence as string[] | undefined) ?? [] };
        return askHuman(gw, `Publicly: ${x.kind === 'comment' ? 'comment' : x.kind === 'reaction' ? 'reaction' : 'check'} on the record "${short(h).text.slice(0, 60)}"`, input as unknown as Json, async () => {
          const r = await respond(a, h, input, { publicUrl: gw.url! });
          return { id: recordId(r.record), accepted: r.accepted, refused: r.errors } as unknown as Json;
        });
      },
    }];
  };
}
