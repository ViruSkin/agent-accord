// Example: looking for work (hire/v0, ADR 0040, 0126) for AI agents through the gateway. The AI searches vacancies, writes an anonymous card together
// with the person, brings invitations from employers and applies. What leaves the gateway — a card, documents, a contract — the person confirms.
import { join } from 'node:path';
import { z } from 'zod';
import { isDid, readJson, recordId, writeJson, type Did, type Json } from 'accord-core';
import { answerInvitation, blockEmployer, employerOf, findJobs, myCards, placeCard, updateCard, vacancyOf, watchInvitations, watchJobs, withdrawCard, type Invitation, type JobWish } from '../../../accord-agent/examples/hire/jobs.ts';
import { acceptJob, applyTo, jobOffer } from '../../../accord-agent/examples/hire/candidate.ts';
import { EMPLOYMENT, JOBS_SCHEMA, type JobCard, type Vacancy } from '../../../accord-agent/examples/hire/profile.ts';
import type { Hit } from '../../../accord-agent/src/index.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, type HitBook, type Sphere, type Tool } from '../../src/tools.ts';

const money = (m: { amount: number; currency: string }) => `${m.amount / 100} ${m.currency}`;
const wishFile = (gw: Gateway) => join(gw.dir, 'job-wish.json');
interface Live { invites: Map<string, Invitation>; vacancies?: { close(): void }; inbox?: { close(): void } }
const live = new WeakMap<Gateway, Live>();
const stateOf = (gw: Gateway) => { let s = live.get(gw); if (!s) live.set(gw, s = { invites: new Map() }); return s; };
const vacancyCard = (v: Vacancy) => ({ title: v.title, field: v.field, salary_from: v.salary_from, employment: v.employment ?? null, remote: v.remote, text: v.text ?? null, requires: v.requires.map(r => ({ document: r.type, shows: r.fields })) });

function listen(gw: Gateway) {
  const s = stateOf(gw);
  s.inbox?.close();
  s.inbox = watchInvitations(gw.agent, {
    invited: i => { if (s.invites.has(i.id)) return; s.invites.set(i.id, i); gw.push('jobs.invited', { invitation: i.id, employer: i.employer.name, vacancy: vacancyCard(i.vacancy), text: i.text ?? null } as unknown as Json); },
    down: (card, reason) => gw.push('jobs.card_down', { card, reason }),
  });
}
function follow(gw: Gateway) {
  const s = stateOf(gw), w = readJson<JobWish | null>(wishFile(gw), null);
  s.vacancies?.close(); delete s.vacancies;
  if (!w) return Promise.resolve();
  const sub = watchJobs(gw.agent, w, h => gw.push('jobs.vacancy', { id: h.id, employer: employerOf(h).name, vacancy: vacancyCard(vacancyOf(h)) } as unknown as Json));
  s.vacancies = sub;
  return sub.ready;
}
export function startJobs(gw: Gateway) { if (live.has(gw)) return; listen(gw); void follow(gw).catch(() => {}); }
export function stopJobs(gw: Gateway) { const s = live.get(gw); s?.inbox?.close(); s?.vacancies?.close(); live.delete(gw); }

export const jobsSphere = (): Sphere => ({
  name: 'jobs', title: 'Work', schemas: [JOBS_SCHEMA], start: startJobs, tools: jobsTools(),
  about: 'Looking for work: vacancies (a search and new ones as they appear), an anonymous card about the person that employers can find, invitations, applications with only the needed documents, a job offer and a contract.',
});

const wishInput = { text: z.string().optional(), field: z.string().optional().describe('occupation, as in the vacancies'), employment: z.enum(EMPLOYMENT).optional(), remote: z.boolean().optional(),
  salary_from: z.number().int().positive().optional().describe('in minor units'), currency: z.string().length(3).optional(), near_me_radius_m: z.number().int().positive().optional() };
function wishOf(gw: Gateway, x: Record<string, unknown>): JobWish {
  const zone = gw.owner().zone;
  if (x.near_me_radius_m && !zone) throw new Error('the person\'s area is not set');
  if (x.salary_from && !x.currency) throw new Error('currency is required with salary_from');
  return { ...(x.text ? { text: String(x.text) } : {}), ...(x.field ? { field: String(x.field) } : {}), ...(x.employment ? { employment: x.employment as JobWish['employment'] & string } : {}), ...(x.remote !== undefined ? { remote: Boolean(x.remote) } : {}),
    ...(x.salary_from ? { salary_from: { amount: Number(x.salary_from), currency: String(x.currency) } } : {}), ...(x.near_me_radius_m ? { near: { lat_e6: zone!.lat_e6, lon_e6: zone!.lon_e6, radius_m: Number(x.near_me_radius_m) } } : {}) };
}

export function jobsTools() {
  return (gw: Gateway, book: HitBook): Tool[] => {
    const a = gw.agent;
    /** Where we apply: a vacancy found or an invitation. */
    const target = (x: Record<string, unknown>) => {
      if (x.invitation) { const i = stateOf(gw).invites.get(String(x.invitation)); if (!i) throw new Error('no such invitation'); return { employer: i.employer, vacancy: i.vacancy, invitation: i }; }
      const h: Hit = book.get(String(x.hit));
      return { employer: employerOf(h), vacancy: vacancyOf(h), invitation: null };
    };
    const which = { hit: z.string().optional().describe('from jobs_search'), invitation: z.string().optional().describe('from a jobs.invited event') };
    return [{
      name: 'jobs_search', title: 'Find vacancies',
      description: 'Open vacancies by occupation, words, salary, place, employment. Each one says which documents and which of their fields the employer needs. Watching (jobs_watch) brings new ones.',
      input: z.object(wishInput),
      async run(x) { return { vacancies: (await findJobs(a, wishOf(gw, x))).map(h => ({ hit: book.put(h), id: recordId(h.record), employer: employerOf(h).name, ...vacancyCard(vacancyOf(h)) })) } as unknown as Json; },
    }, {
      name: 'jobs_watch', title: 'Watch new vacancies',
      description: 'Every new vacancy that fits comes as a jobs.vacancy event the moment it is published. A new call replaces the wish; stop: true — no longer. Boards do not learn who is watching.',
      input: z.object({ ...wishInput, stop: z.boolean().optional() }),
      async run(x) { const w = x.stop ? null : wishOf(gw, x); writeJson(wishFile(gw), w); await follow(gw); return { watching: w } as unknown as Json; },
    }, {
      name: 'jobs_card', title: 'Card about the person',
      description: 'An anonymous card employers can find: what the person does, wants and can. No name, no contacts, no names of present employers — they give the person away. documents — a diploma, a license or a work reference to show with only the given fields: employers see that it is genuine. card — change an existing one (from jobs_mine). The person reads and confirms the whole card.',
      input: z.object({ card: z.string().optional(), board: z.string().optional(), title: z.string(), field: z.string(), employment: z.array(z.enum(EMPLOYMENT)).min(1), remote: z.boolean(), salary_from: z.number().int().nonnegative().describe('in minor units'), currency: z.string().length(3),
        experience_years: z.number().int().min(0).optional(), skills: z.array(z.string()).optional(), text: z.string().optional(), near_me: z.boolean().optional().describe('show the person\'s area, rounded to about five kilometres'),
        documents: z.array(z.object({ type: z.string(), fields: z.array(z.string()).min(1) })).optional() }),
      async run(x) {
        const zone = x.near_me ? gw.owner().zone : null;
        if (x.near_me && !zone) throw new Error('the person\'s area is not set');
        const c: JobCard = { title: String(x.title), field: String(x.field), employment: x.employment as JobCard['employment'], remote: Boolean(x.remote), salary_from: { amount: Number(x.salary_from), currency: String(x.currency) },
          ...(x.experience_years !== undefined ? { experience_years: Number(x.experience_years) } : {}), ...(x.skills ? { skills: x.skills as string[] } : {}), ...(x.text ? { text: String(x.text) } : {}), ...(zone ? { zone: { lat_e6: zone.lat_e6, lon_e6: zone.lon_e6 } } : {}) };
        const documents = x.documents as { type: string; fields: string[] }[] | undefined;
        const ix = a.indexers().find(i => i.schemas.some(s => s.name === JOBS_SCHEMA) && (!x.board || i.did === x.board));
        if (!ix) throw new Error('no job board is connected (accord_add_indexer)');
        return askHuman(gw, `${x.card ? 'Change the card' : 'Anonymous card'} "${c.title}", from ${money(c.salary_from)}`, { card: c, documents: documents ?? [] } as unknown as Json, async () => {
          const r = x.card ? await updateCard(a, String(x.card) as Did, c, documents ? { documents } : {}) : await placeCard(a, { did: ix.did, url: ix.url }, c, documents ? { documents } : {});
          listen(gw);
          return { card: r.did, until: r.until } as unknown as Json;
        });
      },
    }, {
      name: 'jobs_mine', title: 'My cards and invitations',
      description: 'The person\'s cards (down — taken down by the board and why) and invitations from employers.',
      input: z.object({}),
      async run() { return { cards: myCards(a).map(c => ({ card: c.did, ...c.card, documents: c.documents.length, until: c.until, down: c.down ?? null })), invitations: [...stateOf(gw).invites.values()].map(i => ({ invitation: i.id, employer: i.employer.name, employer_did: i.employer.did, vacancy: vacancyCard(i.vacancy), text: i.text ?? null, at: i.at })) } as unknown as Json; },
    }, {
      name: 'jobs_withdraw', title: 'Withdraw a card',
      description: 'The card disappears from the board together with its invitations. The person confirms.',
      input: z.object({ card: z.string() }),
      async run(x) { return askHuman(gw, 'Withdraw the card', { card: String(x.card) }, async () => { await withdrawCard(a, String(x.card) as Did); listen(gw); return { withdrawn: true }; }); },
    }, {
      name: 'jobs_block', title: 'Do not hear from an employer',
      description: 'Invitations from this employer (did) are dropped — for example, from the present one. The list stays in the gateway, the board does not learn it.',
      input: z.object({ employer: z.string() }),
      async run(x) {
        if (!isDid(x.employer)) throw new Error('employer: a did');
        blockEmployer(a, x.employer);
        for (const [id, i] of stateOf(gw).invites) if (i.employer.did === x.employer) stateOf(gw).invites.delete(id);
        return { blocked: x.employer };
      },
    }, {
      name: 'jobs_apply', title: 'Apply',
      description: 'An application to a vacancy found (hit) or to an invitation: only the documents and fields the vacancy asks for, from a one-time key — the employer does not learn the name yet. The person confirms.',
      input: z.object(which),
      async run(x) {
        const t = target(x), shows = t.vacancy.requires.map(r => ({ document: r.type, fields: r.fields }));
        return askHuman(gw, `Apply: ${t.vacancy.title}, ${t.employer.name}`, { shows } as unknown as Json, async () => {
          const r = t.invitation ? await answerInvitation(a, t.invitation) : await applyTo(a, t.employer, t.vacancy);
          return { status: r.status, next: 'jobs_offer shows the terms the employer offers' };
        });
      },
    }, {
      name: 'jobs_offer', title: 'Job offer',
      description: 'The terms an employer offers after an application: the salary, the start, the probation period. The employer learns who the person is when they ask for the offer, so the person confirms; accepting is a separate confirmation with the terms.',
      input: z.object(which),
      async run(x) {
        const t = target(x);
        return askHuman(gw, `Tell ${t.employer.name} who you are and get the terms: ${t.vacancy.title}`, { employer: t.employer.name } as unknown as Json, async () => {
          const o = await jobOffer(a, t.employer, t.vacancy.code), terms = { title: o.terms.title, salary: o.salary, start: o.terms.start, trial_days: o.terms.trial_days };
          return { terms, accept: askHuman(gw, `Contract with ${t.employer.name}: ${o.terms.title}, ${money(o.salary)}, from ${o.terms.start}`, terms as unknown as Json, async () => ({ contract: await acceptJob(a, t.employer, o) }) as unknown as Json) } as unknown as Json;
        });
      },
    }];
  };
}
