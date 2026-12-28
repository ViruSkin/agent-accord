// Job board (ADR 0126, profile hire/v0): a person's anonymous card with a genuine license, a search by employers, an invitation, an answer and a
// contract; new vacancies at once; a person has only so many cards; the present employer learns nothing; the same through the gateway by an AI.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Did } from '../../accord-core/src/index.ts';
import type { Agent } from '../../accord-agent/src/index.ts';
import type { Gateway } from '../../accord-gateway/src/index.ts';
import { HitBook } from '../../accord-gateway/src/tools.ts';
import { jobsTools } from '../../accord-gateway/examples/hire/jobs.ts';
import type { Issuer } from '../../accord-node/examples/hire/issuer-service.ts';
import { publishVacancy, type Employer } from '../../accord-node/examples/hire/employer-service.ts';
import { findCandidates, invite, watchCandidates, type Candidate } from '../../accord-node/examples/hire/recruiting.ts';
import { DOC, type JobCard, type Vacancy } from '../../accord-node/examples/hire/profile.ts';
import { acceptJob, collectCopies, freshKeys, jobOffer } from '../../accord-agent/examples/hire/candidate.ts';
import { answerInvitation, blockEmployer, findJobs, placeCard, updateCard, vacancyOf, watchInvitations, watchJobs, withdrawCard, type Invitation } from '../../accord-agent/examples/hire/jobs.ts';
import { startHireWorld, CUR, type HireWorld } from '../src/hire-world.ts';

const DAY = 86_400_000, thb = (n: number) => ({ amount: n * 100, currency: CUR }), TOWN = { lat_e6: 7_890_123, lon_e6: 98_391_456 };
const job = (code: string, title: string, field: string, salary: number, x: Partial<Vacancy> = {}): Vacancy => ({ code, title, field, salary_from: thb(salary), location: TOWN, remote: false, employment: 'full', requires: [], ...x });
const electrician: JobCard = { title: 'Electrician', field: 'electrics', employment: ['full', 'project'], remote: false, salary_from: thb(30_000), experience_years: 8, skills: ['Solar', 'Panels'], zone: TOWN, text: 'Houses and small hotels.' };
/** A queue of events: next — wait for one that fits. */
function inbox<T>() { const all: T[] = []; let wake = () => {}; return { put: (x: T) => { all.push(x); wake(); }, all, next: async (f: (x: T) => boolean) => { for (;;) { const x = all.find(f); if (x) return x; await new Promise<void>(r => { wake = r; }); } } }; }

let w: HireWorld, guild: Issuer & { url: string }, solar: Employer & { url: string }, boss: Employer & { url: string }, ann: Agent, card: Did;
const mail = inbox<Invitation>(), down = inbox<string>();
beforeAll(async () => {
  w = await startHireWorld({ dir: new URL('../.test-data/jobs/', import.meta.url).pathname });
  guild = await w.addIssuer('Electricians Licensing Board', ['licensing']);
  const licensed = { requires: [{ type: DOC.license, fields: ['profession', 'status'], match: { profession: 'electrician', status: 'active' } }] };
  solar = await w.addEmployer('Andaman Solar', { industry: 'energy', vacancies: [job('sol-1', 'Solar panel installer', 'electrics', 38_000, licensed)], salary: () => thb(41_000) });
  boss = await w.addEmployer('Old Town Repairs', { industry: 'services', vacancies: [job('old-1', 'Handyman', 'electrics', 25_000)], salary: () => thb(25_000) });
  ann = await w.addCandidate('ann');
  guild.issue(ann.did, DOC.license, { profession: 'electrician', status: 'active', license_no: 'EL-77123' }, 365 * DAY, freshKeys(ann, 3));
  await collectCopies(ann, { did: guild.did, url: guild.url }, DOC.license);
}, 240_000);
afterAll(() => w?.stop());

describe('the card', () => {
  test('contacts are not accepted; the place is rounded; an employer finds the card and sees a genuine license, the board does not know whose it is', async () => {
    await expect(placeCard(ann, w.boardRef, { ...electrician, text: 'Call me: 081 234 5678' })).rejects.toThrow('no contacts');
    const fresh = inbox<Candidate>(), sub = watchCandidates(solar, w.boardRef, { field: 'electrics' }, fresh.put);
    await sub.ready;
    card = (await placeCard(ann, w.boardRef, electrician, { documents: [{ type: DOC.license, fields: ['profession', 'status'] }] })).did;
    expect((await fresh.next(() => true)).card).toBe(card);
    sub.close();
    const q = { field: 'electrics', salary_max: thb(38_000), experience_from: 5, skills: ['solar'], near: { ...TOWN, radius_m: 15_000 }, with_documents: [DOC.license] };
    const { total, candidates: [c] } = await findCandidates(solar, w.boardRef, q);
    expect([total, c!.about.zone]).toEqual([1, { lat_e6: 7_900_000, lon_e6: 98_400_000 }]);
    expect(c!.documents).toEqual([{ type: DOC.license, fields: { profession: 'electrician', status: 'active' } }]);
    expect((await findCandidates(solar, w.boardRef, { ...q, salary_max: thb(20_000) })).total).toBe(0);
    // everything the board keeps about cards: neither the person nor the license number
    const dir = w.indexer.ix.dir, kept = readdirSync(dir).filter(f => /^job-(cards|used|invites)/.test(f)).map(f => readFileSync(join(dir, f), 'utf8')).join();
    expect(kept).toContain(card);
    for (const s of [ann.did, 'EL-77123']) expect(kept).not.toContain(s);
  });

  test('cards per person, not per account; only organizations see cards', async () => {
    const second = (await placeCard(ann, w.boardRef, { ...electrician, title: 'Teacher of electrics' })).did;
    await expect(placeCard(ann, w.boardRef, electrician)).rejects.toThrow('already received');
    const twin = await w.addCandidate('ann-again', 'person-ann');
    await expect(placeCard(twin, w.boardRef, electrician)).rejects.toThrow('already received');
    await withdrawCard(ann, second);
    expect((await findCandidates(solar, w.boardRef, {})).total).toBe(1);
    const { request, createEnvelope, HttpChannel } = await import('../../accord-core/src/index.ts');
    await expect(request(new HttpChannel(w.boardRef.url), twin.keys, createEnvelope(twin.keys, { to: w.boardRef.did, type: 'jobs.card.find', body: { query: {} } }), 'jobs.card.found')).rejects.toThrow('only an organization');
  });
});

describe('invitations', () => {
  test('only to an open vacancy, once; the blocked present employer is not heard; an answer becomes a contract', async () => {
    blockEmployer(ann, boss.did);
    const sub = watchInvitations(ann, { invited: mail.put, down: (_c, r) => down.put(r) });
    await sub.ready;
    await invite(boss, w.boardRef, card, 'old-1', 'Is that you?');
    await expect(invite(solar, w.boardRef, card, 'sol-none')).rejects.toThrow('no such open vacancy');
    await invite(solar, w.boardRef, card, 'sol-1', 'We like your experience');
    await expect(invite(solar, w.boardRef, card, 'sol-1')).rejects.toThrow('already invited');
    const i = await mail.next(() => true);
    expect([i.employer.name, i.vacancy.title, i.text]).toEqual(['Andaman Solar', 'Solar panel installer', 'We like your experience']);
    expect((await answerInvitation(ann, i)).status).toBe('shortlisted');
    const got = solar.applications()[0]!;
    expect(got.card).toBe(card);
    expect(JSON.stringify(got.raw)).not.toContain(ann.did);
    await acceptJob(ann, i.employer, await jobOffer(ann, i.employer, 'sol-1'));
    expect(solar.applications()[0]!.status).toBe('hired');
    expect(mail.all.length).toBe(1);
    // after a restart the invitation is still there
    sub.close();
    const again = inbox<Invitation>(), sub2 = watchInvitations(ann, { invited: again.put, down: (_c, r) => down.put(r) });
    expect((await again.next(() => true)).id).toBe(i.id);
    void sub2;
  });

  test('the license is revoked — the card is taken down at once and the person knows why; without it the card comes back', async () => {
    expect((await guild.revoke(ann.did, DOC.license, 'expired training')).ok).toBe(true);
    expect(await down.next(() => true)).toContain('revoked');
    expect((await findCandidates(solar, w.boardRef, {})).total).toBe(0);
    await expect(updateCard(ann, card, electrician)).rejects.toThrow('revoked');
    await updateCard(ann, card, { ...electrician, title: 'Handyman' }, { documents: [] });
    expect((await findCandidates(solar, w.boardRef, {})).candidates[0]!.about.title).toBe('Handyman');
  });
});

describe('vacancies', () => {
  test('a new one that fits comes at once; a closed one is not found and takes no applications', async () => {
    const news = inbox<string>(), sub = watchJobs(ann, { field: 'gardening', salary_from: thb(20_000) }, h => news.put(vacancyOf(h).code));
    await sub.ready;
    const v = job('gar-2', 'Gardener', 'gardening', 22_000);
    await publishVacancy(boss, w.boardRef.did, job('gar-1', 'Gardener', 'gardening', 15_000));
    await publishVacancy(boss, w.boardRef.did, v);
    await news.next(c => c === 'gar-2');
    expect(news.all).toEqual(['gar-2']);
    sub.close();
    await publishVacancy(boss, w.boardRef.did, { ...v, status: 'closed' });
    await publishVacancy(boss, w.boardRef.did, job('gar-3', 'Head gardener', 'gardening', 30_000));
    const seen = watchJobs(ann, { field: 'gardening' }, () => {});
    await seen.ready; seen.close();
    const found = async () => (await findJobs(ann, { field: 'gardening' })).map(h => vacancyOf(h).code).sort();
    for (let l = await found(); !l.includes('gar-3'); l = await found()) await Bun.sleep(100);
    expect(await found()).toEqual(['gar-1', 'gar-3']);
  });
});

describe('through the gateway', () => {
  test('the AI finds a vacancy, writes a card, brings an invitation; the person confirms the card, the application, the offer and the contract', async () => {
    const gw: Gateway = await w.addPerson('niran'), tools = jobsTools()(gw, new HitBook());
    let seq = gw.lastSeq();
    const run = (n: string, a: Record<string, unknown>) => { const t = tools.find(t => t.name === n)!; return t.run(t.input.parse(a) as Record<string, unknown>) as Promise<Record<string, any>>; };
    const event = async (f: (e: { kind: string; data: any }) => boolean) => { for (;;) { const e = await gw.nextEvent(seq); seq = e.seq; if (f(e as never)) return e.data as any; } };
    const yes = async (r: Record<string, any>) => { await gw.decide(r.confirmation, true); const d = await event(e => /^action\.(done|failed)$/.test(e.kind) && e.data.id === r.confirmation); expect(d.error ?? null).toBeNull(); return d.result; };
    expect((await run('jobs_search', { field: 'gardening' })).vacancies.map((v: { title: string }) => v.title).sort()).toEqual(['Gardener', 'Head gardener']);
    const mine = await yes(await run('jobs_card', { title: 'Gardener', field: 'gardening', employment: ['full'], remote: false, salary_from: 20_000_00, currency: CUR, text: 'Orchids and lawns.' }));
    const { candidates } = await findCandidates(boss, w.boardRef, { field: 'gardening' });
    expect(candidates.map(c => c.card)).toEqual([mine.card]);
    await invite(boss, w.boardRef, mine.card, 'gar-3');
    const i = await event(e => e.kind === 'jobs.invited');
    expect((await yes(await run('jobs_apply', { invitation: i.invitation }))).status).toBe('shortlisted');
    const offer = await yes(await run('jobs_offer', { invitation: i.invitation }));
    expect(offer.terms.salary).toEqual(thb(25_000));
    expect((await yes(offer.accept)).contract).toStartWith('sha256:');
  });
});
