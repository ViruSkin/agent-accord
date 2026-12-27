// Наём у агента человека (профиль hire/v0, ADR 0040): дипломы и лицензии — пачками копий на одноразовые ключи;
// каждому работодателю — своя неиспользованная копия, свой одноразовый ключ отклика и только поля, которые требует
// вакансия. Копии кончились — агент сам просит у выдавшего новые. При найме человек привязывает отклик к себе и
// показывает паспорт; до этого работодатель не знает, кто он.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashId, request, createEnvelope, HttpChannel, unseal, seal, isSealed, selectDisclosures, type Did, type Json, type HeldDocument, type HashId, type Quote } from 'accord-core';
import type { Agent } from '../../src/agent.ts';
import { PROFILE, DOC, MT_REFERENCE, referenceErrors, applyChallenge, signLink, type Vacancy, type Application, type JobOfferTerms, type Money } from './profile.ts';

const MT_COPIES = 'hire.copies', MT_APPLY = 'hire.apply';
export interface Place { did: Did; url: string }
/** Учёт копий: какая копия кому показана (одна копия — один проверяющий). */
const usedFile = (a: Agent) => join(a.dir, 'hire-copies.json');
const used = (a: Agent): Record<string, Did> => existsSync(usedFile(a)) ? JSON.parse(readFileSync(usedFile(a), 'utf8')) : {};
const markUsed = (a: Agent, id: string, to: Did) => writeFileSync(usedFile(a), JSON.stringify({ ...used(a), [id]: to }));
/** Откуда документ этого вида (чтобы просить копии). */
const sourcesFile = (a: Agent) => join(a.dir, 'hire-sources.json');
const sources = (a: Agent): Record<string, Place> => existsSync(sourcesFile(a)) ? JSON.parse(readFileSync(sourcesFile(a), 'utf8')) : {};

/** Новые одноразовые ключи владельца для копий. */
export const freshKeys = (agent: Agent, n: number) => Array.from({ length: n }, () => agent.holderKey(`copy:${crypto.randomUUID()}`));

/** Забрать выданные копии у выдавшего; запомнить, откуда этот вид документа. */
export async function collectCopies(agent: Agent, issuer: Place, type: string) {
  const n = await agent.fetchDocuments(issuer.did, issuer.url);
  writeFileSync(sourcesFile(agent), JSON.stringify({ ...sources(agent), [type]: issuer }));
  return n;
}
/** Попросить у выдавшего ещё копий на новые ключи (своим did — выдано ему). */
export async function refill(agent: Agent, type: string, n = 3) {
  const src = sources(agent)[type];
  if (!src) throw new Error(`не знаем, кто выдал ${type}`);
  const res = await request(new HttpChannel(src.url), agent.keys, createEnvelope(agent.keys, { to: src.did, type: MT_COPIES, body: { type, keys: freshKeys(agent, n) } }), MT_COPIES);
  const s = (res.body as { sealed?: unknown }).sealed;
  if (!isSealed(s)) throw new Error('копии должны быть запечатаны для нас');
  return agent.documents.add(((await unseal(s, agent.keys)) as unknown as { documents: HeldDocument[] }).documents);
}
/** Неиспользованная копия документа вида type; нет — попросить новые. */
async function freshCopy(agent: Agent, type: string): Promise<HeldDocument> {
  const pick = () => agent.documents.list(type).find(h => !used(agent)[h.document.id] && Date.parse(h.document.expires_at) > Date.now());
  let h = pick();
  if (!h) { await refill(agent, type); h = pick(); }
  if (!h) throw new Error(`нет копии ${type}`);
  return h;
}

/** Одноразовый ключ отклика на вакансию (свой для каждого работодателя и вакансии). */
const appKeys = (agent: Agent, employer: Did, vacancy: string) => agent.party!.dealKey(`apply:${employer}:${vacancy}`);

/** Откликнуться: свежие копии, только требуемые поля, коды владения — для этого работодателя и этого отклика. */
export async function applyTo(agent: Agent, employer: Place, v: Vacancy): Promise<{ status: string; application: Did }> {
  const k = appKeys(agent, employer.did, v.code), challenge = applyChallenge(v.code, k.did);
  const documents: Application['documents'] = [];
  for (const r of v.requires) {
    const h = await freshCopy(agent, r.type);
    documents.push({ presentation: agent.documents.present(h.document.id, r.fields), proof: agent.holderCode(h.document.id, employer.did, challenge) });
    markUsed(agent, h.document.id, employer.did);
  }
  const res = await request(new HttpChannel(employer.url), k, createEnvelope(k, { to: employer.did, type: MT_APPLY, body: { vacancy: v.code, documents } as unknown as Json }), MT_APPLY);
  return { status: String((res.body as { status?: unknown }).status), application: k.did };
}

/** Предложение о работе: человек своим did показывает, что отклик его (подпись ключа отклика). */
export async function jobOffer(agent: Agent, employer: Place, vacancy: string): Promise<{ quote: Quote; terms: JobOfferTerms; salary: Money }> {
  const k = appKeys(agent, employer.did, vacancy);
  const quote = await agent.deals.requestQuote(employer.did, employer.url, { application: k.did, link: signLink(k, agent.did, employer.did) });
  const terms = quote.terms as unknown as JobOfferTerms;
  return { quote, terms, salary: await unseal(terms.salary as never, agent.keys) as unknown as Money };
}
/** Согласиться: договор, паспорт человека (только человек и якорь) — работодателю. */
export async function acceptJob(agent: Agent, employer: Place, o: { quote: Quote; terms: JobOfferTerms }): Promise<HashId> {
  const c = agent.credentialState();
  if (!c?.credential || !c.disclosures) throw new Error('нет паспорта');
  const k = appKeys(agent, employer.did, o.terms.vacancy);
  const res = await agent.deals.propose({ profile: PROFILE, roles: { employee: agent.did, employer: employer.did }, quotes: [o.quote], urls: { [employer.did]: employer.url },
    terms: { vacancy: o.terms.vacancy, link: signLink(k, agent.did, employer.did),
      credential: await seal({ credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['human', 'anchor']) } as unknown as Json, [employer.did]) } as unknown as Json });
  if (!res.ok) throw new Error(`работодатель не принял: ${res.refusals.map(x => x.reason).join('; ')}`);
  return res.id;
}

/**
 * Запись о прежней работе (ADR 0047): черновик работодателя сверяется с договором — только поля профиля, должность,
 * область и начало — как в договоре, работодатель — тот, с кем договор. Согласен — копии на свои одноразовые ключи.
 * Не согласен — ошибка, записи нет (дальше спор).
 */
export async function takeReference(agent: Agent, employer: Place, contract: HashId, n = 2) {
  const ask = (body: Record<string, Json>) => request(new HttpChannel(employer.url), agent.keys, createEnvelope(agent.keys, { to: employer.did, type: MT_REFERENCE, body }), MT_REFERENCE);
  const draft = ((await ask({})).body as { draft?: Record<string, Json> }).draft ?? {};
  const errs = referenceErrors(draft);
  if (errs.length) throw new Error(errs.join('; '));
  const a = agent.deals.agreement(contract);
  if (!a || a.offer.roles.employer !== employer.did || a.offer.roles.employee !== agent.did) throw new Error('договора с этим работодателем нет');
  const qt = a.offer.quotes.find(x => x.issuer === employer.did)!.terms as unknown as JobOfferTerms;
  if (draft.position !== qt.title) throw new Error(`должность не та: «${String(draft.position)}», в договоре «${qt.title}»`);
  if (draft.from !== qt.start) throw new Error('начало работы не как в договоре');
  if (!(Date.parse(String(draft.to)) >= Date.parse(qt.start))) throw new Error('окончание раньше начала');
  const res = await ask({ confirm: hashId(draft), keys: freshKeys(agent, n) });
  const s = (res.body as { sealed?: unknown }).sealed;
  if (!isSealed(s)) throw new Error('копии должны быть запечатаны для нас');
  const docs = ((await unseal(s, agent.keys)) as unknown as { documents: HeldDocument[] }).documents;
  agent.documents.add(docs);
  writeFileSync(sourcesFile(agent), JSON.stringify({ ...sources(agent), [DOC.reference]: employer }));
  return draft;
}
