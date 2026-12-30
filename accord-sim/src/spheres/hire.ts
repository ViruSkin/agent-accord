// Finding a job (ADR 0040): the application shows only what the vacancy asks for, from a one-time key; who it is the employer learns only when both agree.
import { hireRegistryPolicy } from '../../../accord-verifier/examples/hire-registry/policy.ts';
import { Employer, publishVacancies, publishVacancy } from '../../../accord-node/examples/hire/employer-service.ts';
import { Issuer } from '../../../accord-node/examples/hire/issuer-service.ts';
import { DOC, type Vacancy } from '../../../accord-node/examples/hire/profile.ts';
import { acceptJob, applyTo, collectCopies, freshKeys, jobOffer } from '../../../accord-agent/examples/hire/candidate.ts';
import { employerOf, findJobs, vacancyOf } from '../../../accord-agent/examples/hire/jobs.ts';
import { areaByName } from '../phuket.ts';
import { DAY, must, type StartSphere } from './site.ts';

const WORK = [['Night chef', 'cooking', 32_000], ['Pastry cook', 'cooking', 29_000], ['Sous-chef', 'cooking', 48_000]] as const;

export const hire: StartSphere = async s => {
  const registry = await s.registry('labour-registry', 'Registry of Schools and Employers', hireRegistryPolicy(), ['person', 'organization']);
  await s.known(registry);   // the school signs in the network: a revoked diploma is known to everybody at once
  const ix = await s.indexer('indexer-jobs', 'Jobs Index', 'jobs-indexer', { require_credential: ['organization', 'person'] });
  let school!: Issuer, e!: Employer;
  const sc = await s.member({ id: 'cooking-school', role: 'school', name: 'Andaman Cooking School', from: registry, claims: { legal_name: 'Andaman Cooking School', education: true }, where: { profile: { description: 'Diplomas nobody can fake' } }, serve: n => { school = new Issuer(n, { claims: ['education'] }); return { extra: school.handlers() }; } });
  must(await sc.node.bindPassport(), 'the school');
  const m = await s.member({ id: 'hotel-employer', role: 'employer', name: 'Laguna View Hotel', from: registry, claims: { legal_name: 'Laguna View Hotel' }, where: { profile: { description: 'Looks for cooks' } },
    serve: n => { e = new Employer(n, { vacancies: [], trust: s.feed, salary: v => ({ ...v.salary_from, amount: Math.round(v.salary_from.amount * 1.1) }) }); return { behavior: e.behavior(), extra: e.handlers() }; } });
  e.watch();
  await m.node.fetchSchemas(ix.did, ix.url);
  await publishVacancies(e, ix.did, { name: 'Laguna View Hotel', industry: 'hotels' });
  await m.node.register(ix.did, ['organization', 'legal_name']);
  const people = await Promise.all(([['cook-1', 'Dao Srisai'], ['cook-2', 'Marco Rossi']] as const).map(async ([id, name], i) => {
    const a = await s.person({ id, name, from: registry, area: 'Cherng Talay', indexers: [ix] });
    school.issue(a.did, DOC.diploma, { degree: 'Diploma', field: 'cooking', student_no: `ACS-${1000 + i}` }, 5 * 365 * DAY, freshKeys(a, 3));
    await collectCopies(a, { did: sc.did, url: sc.url }, DOC.diploma);
    return { a, name };
  }));
  let n = 0;

  return { id: 'hire', async story(t) {
    const [title, field, thb] = t.r.pick(WORK), code = `job-${++n}`, w = t.r.pick(people);
    const v: Vacancy = { code, title, field, salary_from: { amount: thb * 100, currency: s.currency }, location: areaByName('Cherng Talay').geo, remote: false, employment: 'full', requires: [{ type: DOC.diploma, fields: ['degree', 'field'], match: { field: 'cooking' } }] };
    await publishVacancy(e, ix.did, v);
    await t.pause(2, 4);
    const hit = (await findJobs(w.a, { field })).find(h => vacancyOf(h).code === code);
    if (!hit) throw new Error('the vacancy is not found');
    const place = employerOf(hit), r = await applyTo(w.a, place, vacancyOf(hit));
    t.log(`hire: an application for "${title}" without a name: ${r.status}`);
    await t.pause(5, 10);
    await acceptJob(w.a, place, await jobOffer(w.a, place, code));
    t.log(`hire: ${w.name} is hired`);
    await publishVacancy(e, ix.did, { ...v, status: 'closed' });
  } };
};
