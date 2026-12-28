// Profile hire/v0 (accord-protocol/spec/domains/hire): hiring and qualifications. Diplomas, licenses and work references are
// holder documents, issued as a batch of copies to one-time keys (spec 09 §Unlinkability): each employer gets
// its own copy and its own one-time application key, only the needed fields. Putting together everything they received, two employers cannot tell
// that the same person applied. A license revocation is a network event. The same for both sides: copies in
// accord-node/examples/hire and accord-agent/examples/hire. ADR 0040
import { canonicalBytes, utf8, concat, signBytes, verifyBytes, toB64u, fromB64u, hashId, distanceM, isDid, isTime, documentDigest, holderProofErrors, holderProofFromQr, verifyDocumentPresentation,
  type Did, type Document, type Json, type KeyPair, type DocumentPresentation, type Credential, type Disclosure, type TrustView } from 'accord-core';

export const PROFILE = 'hire/v0';
export const DOC = { diploma: 'hire.diploma', license: 'hire.license', reference: 'hire.reference' } as const;
/** Claims in the organization passport: who may sign diplomas and licenses. */
export const ISSUER_CLAIM = { [DOC.diploma]: 'education', [DOC.license]: 'licensing', [DOC.reference]: 'organization' } as Record<string, string>;
export interface Money { amount: number; currency: string }
export interface Geo { lat_e6: number; lon_e6: number }
export type BundleT = { credential: Credential; disclosures: Disclosure[] };

/** What the vacancy requires: document type, which fields to show and which values they must equal. */
export interface Requirement { type: string; fields: string[]; match: Record<string, Json> }
export const EMPLOYMENT = ['full', 'part', 'shift', 'project'] as const;
export type Employment = typeof EMPLOYMENT[number];
export interface Vacancy { code: string; title: string; field: string; salary_from: Money; location: Geo; remote: boolean; requires: Requirement[]; text?: string; employment?: Employment; status?: 'active' | 'closed' }

/** Challenge for the holder proof in an application: bound to the vacancy and the application key — nobody else's application can use it. */
export const applyChallenge = (vacancy: string, applicant: Did) => hashId({ vacancy, applicant });
/** An application: from a one-time key; document copies and holder proofs by their keys — for this employer and challenge. */
/** card — an answer to an invitation: the card key signed this application key, so the employer knows whom it invited. */
export interface Application { vacancy: string; documents: ShownDocument[]; card?: { did: Did; sig: string } }
export interface ShownDocument { presentation: DocumentPresentation; proof: string }

/** One shown copy: a genuine document of an issuer with the right, held by whoever shows it to `requester` for this challenge, not revoked. */
export async function checkShown(d: ShownDocument, o: { requester: Did; challenge: string; view: TrustView; revoked: (d: Document) => Promise<boolean>; maxAgeMs?: number }): Promise<{ ok: true; type: string; fields: Record<string, Json>; document: Document } | { ok: false; why: string }> {
  const doc = d?.presentation?.document as { holder?: Did; type?: string } | undefined, type = String(doc?.type);
  if (!doc?.holder) return { ok: false, why: 'there is no document' };
  const p = verifyDocumentPresentation(d.presentation, doc.holder, o.view);
  if (!p.ok) return { ok: false, why: `${type}: ${p.errors.join('; ')}` };
  let errs: string[];
  try { errs = holderProofErrors(holderProofFromQr(d.proof), { tag: documentDigest(p.document), holder: doc.holder, requester: o.requester, challenge: o.challenge, ...(o.maxAgeMs ? { maxAgeMs: o.maxAgeMs } : {}) }); } catch { errs = ['no holder proof']; }
  if (errs.length) return { ok: false, why: `${type}: ${errs[0]}` };
  if (!ISSUER_CLAIM[type] || !p.signers.some(s => s.kind === 'organization' && s.claims[ISSUER_CLAIM[type]!] === true)) return { ok: false, why: `${type} was issued by someone not entitled to issue it` };
  if (await o.revoked(p.document)) return { ok: false, why: `${type} is revoked` };
  return { ok: true, type, fields: p.fields, document: p.document };
}

/** Application link to the person at hiring: the person's did signs the application key — the employer knows it is the same person. */
const LINK_DOMAIN = 'accord/hire-link/v0\n';
const linkBytes = (application: Did, person: Did, employer: Did) => concat(utf8(LINK_DOMAIN), canonicalBytes({ application, person, employer } as Json));
export const signLink = (appKeys: KeyPair, person: Did, employer: Did) => toB64u(signBytes(appKeys, linkBytes(appKeys.did, person, employer)));
export const linkOk = (application: Did, person: Did, employer: Did, sig: string) => { try { return verifyBytes(application, fromB64u(sig), linkBytes(application, person, employer), { live: true }); } catch { return false; } };

/**
 * Work reference (ADR 0047): only these fields. No reason for leaving, no grades, no health, no salary — they
 * cannot be in the reference. Issued with the worker's consent: they see the draft and check it against their contract.
 */
export const REFERENCE_FIELDS = ['employer', 'position', 'field', 'from', 'to'] as const;
export const MT_REFERENCE = 'hire.reference';
export function referenceErrors(fields: Record<string, Json>): string[] {
  const extra = Object.keys(fields).filter(k => !(REFERENCE_FIELDS as readonly string[]).includes(k));
  const missing = REFERENCE_FIELDS.filter(k => typeof fields[k] !== 'string');
  return [...extra.map(k => `a work reference must not contain "${k}"`), ...missing.map(k => `missing field ${k}`)];
}

/** Quote for a job offer — only for a shortlisted application: the salary is sealed for the two of them. */
export interface JobOfferTerms { vacancy: string; application: Did; title: string; salary: Json; start: string; trial_days: number }

// ---------- job board (ADR 0126): anonymous candidate cards at an indexer, invitations from employers ----------

export const JOBS_SCHEMA = 'jobs', RT_VACANCY = 'jobs.vacancy', RT_JOB_RULES = 'jobs.rules';
export const MT_JOBS = { rules: 'jobs.rules', tokens: 'jobs.tokens', place: 'jobs.card.place', withdraw: 'jobs.card.withdraw', find: 'jobs.card.find', found: 'jobs.card.found', watch: 'jobs.card.watch', match: 'jobs.card.match',
  invite: 'jobs.invite', inbox: 'jobs.inbox', invited: 'jobs.invited', down: 'jobs.card.down', ready: 'jobs.ready' } as const;
/** Rules of a period — a public record of the board, one per period: the same token key for everybody, otherwise the board could mark a person. */
export interface JobRules { period: number; from: string; until: string; key: string; cards: number; card_ms: number; invites_per_day: number }

/** What a person writes about themselves. No name and no contacts: the answer goes through the board. zone — the area, not the address. */
export interface JobCard { title: string; field: string; employment: Employment[]; remote: boolean; salary_from: Money; experience_years?: number; skills?: string[]; zone?: Geo; text?: string }
/** The card with verified documents, signed by its one-time key: the board can neither change it nor make one up. */
export interface SignedCard { v: 0; by: Did; board: Did; card: JobCard; documents: ShownDocument[]; at: string; until: string; sig: string }

export const ZONE_STEP_E6 = 50_000;          // about five kilometres
export const roundZone = (g: Geo): Geo => ({ lat_e6: Math.round(g.lat_e6 / ZONE_STEP_E6) * ZONE_STEP_E6, lon_e6: Math.round(g.lon_e6 / ZONE_STEP_E6) * ZONE_STEP_E6 });
const CONTACT = /[^\s@]+@[^\s@]+|https?:|www\.|\b[a-z0-9-]+\.(com|net|org|me|io|ru|th)\b|did:accord:|(?:\d[\s().-]*){8,}/i;
const text = (x: unknown, max: number) => typeof x === 'string' && x.trim().length > 0 && x.length <= max;
export function cardErrors(c: JobCard): string[] {
  if (!c || typeof c !== 'object') return ['a card is required'];
  const e: string[] = [], known = ['title', 'field', 'employment', 'remote', 'salary_from', 'experience_years', 'skills', 'zone', 'text'];
  for (const k of Object.keys(c)) if (!known.includes(k)) e.push(`${k}: a card has no such field`);
  if (!text(c.title, 200)) e.push('title: up to 200 characters');
  if (!text(c.field, 64)) e.push('field: up to 64 characters');
  if (!Array.isArray(c.employment) || !c.employment.length || c.employment.some(x => !EMPLOYMENT.includes(x))) e.push(`employment: ${EMPLOYMENT.join(', ')}`);
  if (typeof c.remote !== 'boolean') e.push('remote: true or false');
  if (!Number.isSafeInteger(c.salary_from?.amount) || c.salary_from.amount < 0 || !/^[A-Z]{3}$/.test(c.salary_from.currency)) e.push('salary_from: { amount, currency }');
  if (c.experience_years !== undefined && (!Number.isSafeInteger(c.experience_years) || c.experience_years < 0 || c.experience_years > 80)) e.push('experience_years: whole years');
  if (c.skills !== undefined && (!Array.isArray(c.skills) || c.skills.length > 30 || c.skills.some(s => !text(s, 64)))) e.push('skills: up to 30');
  if (c.zone !== undefined && (!Number.isSafeInteger(c.zone?.lat_e6) || !Number.isSafeInteger(c.zone.lon_e6) || c.zone.lat_e6 % ZONE_STEP_E6 || c.zone.lon_e6 % ZONE_STEP_E6)) e.push('zone: only the area, rounded');
  if (c.text !== undefined && !text(c.text, 2_000)) e.push('text: up to 2000 characters');
  if ([c.title, c.field, c.text, ...(Array.isArray(c.skills) ? c.skills : [])].some(s => typeof s === 'string' && CONTACT.test(s))) e.push('no contacts in a card: they give the person away, employers answer through the board');
  return e;
}
const CARD_DOMAIN = 'accord/job-card/v0\n';
const cardBytes = ({ sig: _s, ...c }: SignedCard) => concat(utf8(CARD_DOMAIN), canonicalBytes(c as unknown as Json));
/** The challenge for documents on a card: the proof is good only for this card at this board. */
export const cardChallenge = (card: Did) => hashId({ card });
export const signCard = (k: KeyPair, c: Omit<SignedCard, 'v' | 'by' | 'sig'>): SignedCard => { const u = { v: 0 as const, by: k.did, ...c, sig: '' }; return { ...u, sig: toB64u(signBytes(k, cardBytes(u))) }; };
export function signedCardErrors(c: SignedCard, board: Did, now = Date.now()): string[] {
  if (!c || typeof c !== 'object' || c.v !== 0 || !isDid(c.by) || !isTime(c.at) || !isTime(c.until) || !Array.isArray(c.documents) || c.documents.length > 5 || typeof c.sig !== 'string') return ['a signed card is required'];
  if (c.board !== board) return ['the card is for another board'];
  if (Date.parse(c.until) <= now || Date.parse(c.at) > now + 60_000) return ['the card is out of date'];
  const e = cardErrors(c.card);
  if (e.length) return e;
  try { if (!verifyBytes(c.by, fromB64u(c.sig), cardBytes(c), { live: true })) return ['the signature of the card does not match']; } catch { return ['the signature of the card does not match']; }
  return [];
}

/** What an employer looks for. salary_max — cards asking for more are not shown; near — the area, remote cards fit anywhere. */
export interface CardQuery { field?: string; employment?: Employment; salary_max?: Money; experience_from?: number; skills?: string[]; text?: string; near?: Geo & { radius_m: number }; with_documents?: string[] }
export function cardMatches(q: CardQuery, s: SignedCard): boolean {
  const c = s.card, low = (x: string) => x.toLowerCase();
  if (q.field && low(q.field) !== low(c.field)) return false;
  if (q.employment && !c.employment.includes(q.employment)) return false;
  if (q.salary_max && (c.salary_from.currency !== q.salary_max.currency || c.salary_from.amount > q.salary_max.amount)) return false;
  if (q.experience_from !== undefined && (c.experience_years ?? 0) < q.experience_from) return false;
  if (q.skills?.length && !q.skills.every(x => (c.skills ?? []).some(y => low(y) === low(x)))) return false;
  if (q.text && !low([c.title, c.text ?? '', ...(c.skills ?? [])].join(' ')).includes(low(q.text))) return false;
  if (q.near && !c.remote && !(c.zone && distanceM(q.near, c.zone) <= q.near.radius_m)) return false;
  if (q.with_documents?.some(t => !s.documents.some(d => (d.presentation.document as { type?: string }).type === t))) return false;
  return true;
}

/** An invitation: signed by the employer, sealed for the card. The vacancy itself the person's agent takes from the catalog. */
export interface Invite { employer: Did; url: string; card: Did; vacancy: string; text?: string; at: string; sig: string }
const INVITE_DOMAIN = 'accord/job-invite/v0\n';
const inviteBytes = ({ sig: _s, ...i }: Invite) => concat(utf8(INVITE_DOMAIN), canonicalBytes(i as unknown as Json));
export const signInvite = (k: KeyPair, i: Omit<Invite, 'employer' | 'sig'>): Invite => { const u = { ...i, employer: k.did, sig: '' }; return { ...u, sig: toB64u(signBytes(k, inviteBytes(u))) }; };
export const inviteOk = (i: Invite, card: Did): boolean => { try { return i.card === card && isDid(i.employer) && isTime(i.at) && verifyBytes(i.employer, fromB64u(i.sig), inviteBytes(i), { at: i.at }); } catch { return false; } };

/** The answer to an invitation: the card key names the application key for this employer. */
const CARD_LINK_DOMAIN = 'accord/job-card-link/v0\n';
const cardLinkBytes = (card: Did, application: Did, employer: Did) => concat(utf8(CARD_LINK_DOMAIN), canonicalBytes({ card, application, employer } as Json));
export const signCardLink = (card: KeyPair, application: Did, employer: Did) => toB64u(signBytes(card, cardLinkBytes(card.did, application, employer)));
export const cardLinkOk = (card: Did, application: Did, employer: Did, sig: string) => { try { return verifyBytes(card, fromB64u(sig), cardLinkBytes(card, application, employer), { live: true }); } catch { return false; } };
