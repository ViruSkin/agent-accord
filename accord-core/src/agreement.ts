// Предложение, согласие, многостороннее соглашение. spec: 04
import { canonicalBytes, hashId, assertAccordJson, type HashId, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { verifyQuote, type Quote } from './quote.ts';
import type { DocumentPresentation } from './document.ts';

export const MT_AGREEMENT_PROPOSE = 'agreement.propose';
export const MT_AGREEMENT_ACCEPT = 'agreement.accept';
export const MT_AGREEMENT_COMPLETE = 'agreement.complete';
export const MT_AGREEMENT_STORED = 'agreement.stored';
export const OFFER_SIG_DOMAIN = 'accord/offer/v0\n';
export const ACCEPTANCE_SIG_DOMAIN = 'accord/acceptance/v0\n';

export interface UnsignedOffer {
  v: 0;
  id: string;
  author: Did;
  profile: string;
  /** Роль → участник. Один участник может занимать несколько ролей. */
  roles: Record<string, Did>;
  /** Условия по профилю сферы. Закрытые части — запечатаны (sealed) для нужных ролей. */
  terms: Json;
  /** Котировки, на которых построено предложение — целиком, чтобы соглашение было самодостаточным. */
  quotes: Quote[];
  created_at: string;
  /** До этого момента все стороны должны подписать согласие. */
  expires_at: string;
  /**
   * Роли автора, которые он занимает как представитель (spec 04 §Сделка по доверенности): роль → от чьего имени и
   * доверенность. Сторона сделки в сети — представитель (его ключи и деньги), а сделка заключена для доверителя.
   */
  principals?: Record<string, { principal: Did; power: DocumentPresentation }>;
}
export interface Offer extends UnsignedOffer { sig: string }

export interface UnsignedAcceptance {
  v: 0; offer: HashId; party: Did; accepted_at: string;
  /**
   * Сторона соглашается как представитель (spec 04 §Сделка по доверенности): от чьего имени и доверенность — на все её
   * роли в предложении. Автор проверяет до заключения.
   */
  principal?: { principal: Did; power: DocumentPresentation };
}
export interface Acceptance extends UnsignedAcceptance { sig: string }

/** Соглашение — предложение и согласия всех остальных сторон. */
export interface Agreement { offer: Offer; acceptances: Acceptance[] }

const OFFER_FIELDS = ['v', 'id', 'author', 'profile', 'roles', 'terms', 'quotes', 'created_at', 'expires_at', 'principals'] as const;
const ACC_FIELDS = ['v', 'offer', 'party', 'accepted_at', 'principal'] as const;
const pick = <T extends object>(o: T, ks: readonly (keyof T)[]) => Object.fromEntries(ks.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

export const offerSigningBytes = (o: UnsignedOffer) => concat(utf8(OFFER_SIG_DOMAIN), canonicalBytes(pick(o, OFFER_FIELDS)));
export const acceptanceSigningBytes = (a: UnsignedAcceptance) => concat(utf8(ACCEPTANCE_SIG_DOMAIN), canonicalBytes(pick(a, ACC_FIELDS)));

/** Идентификатор предложения и соглашения — хеш подписанного предложения. */
export const offerId = (o: Offer): HashId => hashId(o);

/** Все участники соглашения (без повторов). */
export const partiesOf = (o: UnsignedOffer): Did[] => [...new Set(Object.values(o.roles))];
/** Роли участника в предложении. */
export const rolesOf = (o: UnsignedOffer, did: Did): string[] => Object.entries(o.roles).filter(([, d]) => d === did).map(([r]) => r);

export function createOffer(keys: KeyPair, input: { profile: string; roles: Record<string, Did>; terms: Json; quotes?: Quote[]; ttlMs: number; now?: Date; principals?: UnsignedOffer['principals'] }): Offer {
  assertAccordJson(input.terms);
  if (!Object.values(input.roles).includes(keys.did)) throw new Error('автор предложения должен занимать одну из ролей');
  const now = input.now ?? new Date();
  const u: UnsignedOffer = { v: 0, id: toB64u(crypto.getRandomValues(new Uint8Array(16))), author: keys.did, profile: input.profile, roles: input.roles,
    terms: input.terms, quotes: input.quotes ?? [], created_at: now.toISOString(), expires_at: new Date(now.getTime() + input.ttlMs).toISOString(),
    ...(input.principals && Object.keys(input.principals).length ? { principals: input.principals } : {}) };
  const e = offerErrors(u);
  if (e.length) throw new Error(e.join('; '));
  return { ...u, sig: toB64u(signBytes(keys, offerSigningBytes(u))) };
}

function offerErrors(o: UnsignedOffer): string[] {
  const e: string[] = [];
  if (o.v !== 0 || typeof o.id !== 'string' || typeof o.profile !== 'string') e.push('структура предложения');
  if (!isDid(o.author)) e.push('author: did');
  if (typeof o.roles !== 'object' || o.roles === null || !Object.keys(o.roles).length || !Object.entries(o.roles).every(([r, d]) => /^[a-z_][a-z0-9_]*$/.test(r) && isDid(d))) e.push('roles: { роль: did }');
  else if (!Object.values(o.roles).includes(o.author)) e.push('автор не занимает ни одной роли');
  if (!Array.isArray(o.quotes)) e.push('quotes: список');
  if (Number.isNaN(Date.parse(o.created_at)) || Number.isNaN(Date.parse(o.expires_at)) || Date.parse(o.expires_at) <= Date.parse(o.created_at)) e.push('сроки предложения');
  if (o.principals !== undefined) {
    // доверенность — только на роли автора: остальные стороны говорят за себя своими согласиями
    if (typeof o.principals !== 'object' || o.principals === null || Array.isArray(o.principals) || !Object.keys(o.principals).length) e.push('principals: { роль: { principal, power } }');
    else for (const [r, p] of Object.entries(o.principals)) {
      if (o.roles?.[r] !== o.author) { e.push(`principals.${r}: доверенность — только на роль автора`); continue; }
      if (!p || !isDid(p.principal) || p.principal === o.author) e.push(`principals.${r}: principal — did доверителя, не автора`);
      else if (!p.power || typeof p.power !== 'object' || (p.power as { document?: { holder?: unknown } }).document?.holder !== o.author) e.push(`principals.${r}: доверенность выдана не автору`);
    }
  }
  return e;
}

/** Проверка предложения: подпись, структура, вложенные котировки (выданы автору и действовали на момент предложения). */
export function verifyOffer(raw: unknown): { ok: true; offer: Offer; id: HashId } | { ok: false; errors: string[] } {
  const o = raw as Offer;
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['предложение — объект'] };
  for (const k of Object.keys(o)) if (![...OFFER_FIELDS, 'sig'].includes(k as never)) return { ok: false, errors: [`${k}: лишнее поле`] };
  const e = offerErrors(o);
  if (e.length) return { ok: false, errors: e };
  let sig: Uint8Array;
  try { sig = fromB64u(o.sig); } catch { return { ok: false, errors: ['sig'] }; }
  if (!verifyBytes(o.author, sig, offerSigningBytes(o), { at: o.created_at })) return { ok: false, errors: ['подпись предложения не сходится'] };
  for (const q of o.quotes) {
    const v = verifyQuote(q, { to: o.author });
    if (!v.ok) return { ok: false, errors: [`котировка: ${v.errors.join('; ')}`] };
    if (!partiesOf(o).includes(q.issuer)) return { ok: false, errors: ['котировка от участника вне соглашения'] };
    if (Date.parse(q.expires_at) < Date.parse(o.created_at)) return { ok: false, errors: ['котировка истекла до предложения'] };
  }
  return { ok: true, offer: o, id: offerId(o) };
}

export function acceptOffer(keys: KeyPair, offer: Offer, now = new Date(), principal?: UnsignedAcceptance['principal']): Acceptance {
  if (!partiesOf(offer).includes(keys.did)) throw new Error('мы не участник этого предложения');
  if (keys.did === offer.author) throw new Error('автор подписывает само предложение');
  if (Date.parse(offer.expires_at) <= now.getTime()) throw new Error('предложение истекло');
  const u: UnsignedAcceptance = { v: 0, offer: offerId(offer), party: keys.did, accepted_at: now.toISOString(), ...(principal ? { principal } : {}) };
  const e = principalErrors(u.principal, keys.did);
  if (e.length) throw new Error(e.join('; '));
  return { ...u, sig: toB64u(signBytes(keys, acceptanceSigningBytes(u))) };
}

export function verifyAcceptance(a: unknown, offer: Offer): string[] {
  const x = a as Acceptance;
  if (typeof a !== 'object' || a === null || x.v !== 0 || !isDid(x.party)) return ['структура согласия'];
  if (x.offer !== offerId(offer)) return ['согласие на другое предложение'];
  if (!partiesOf(offer).includes(x.party) || x.party === offer.author) return ['согласие не от стороны соглашения'];
  if (Date.parse(x.accepted_at) > Date.parse(offer.expires_at)) return ['согласие после срока предложения'];
  const pe = principalErrors(x.principal, x.party);
  if (pe.length) return pe;
  let sig: Uint8Array;
  try { sig = fromB64u(x.sig); } catch { return ['sig']; }
  if (!verifyBytes(x.party, sig, acceptanceSigningBytes(x), { at: x.accepted_at })) return ['подпись согласия не сходится'];
  return [];
}

function principalErrors(p: UnsignedAcceptance['principal'], party: Did): string[] {
  if (p === undefined) return [];
  if (!p || typeof p !== 'object' || !isDid(p.principal) || p.principal === party) return ['principal: did доверителя, не самой стороны'];
  if (!p.power || typeof p.power !== 'object' || (p.power as { document?: { holder?: unknown } }).document?.holder !== party) return ['principal: доверенность выдана не этой стороне'];
  return [];
}

/** От чьего имени стороны: роль → доверитель (по предложению автора и по согласиям остальных); роли без доверенности — нет. */
export function principalsOf(a: Agreement): Record<string, Did> {
  const out: Record<string, Did> = {};
  for (const [r, p] of Object.entries(a.offer.principals ?? {})) out[r] = p.principal;
  for (const x of a.acceptances) if (x.principal) for (const [r, d] of Object.entries(a.offer.roles)) if (d === x.party) out[r] = x.principal.principal;
  return out;
}

export type AgreementResult =
  | { ok: true; id: HashId; complete: boolean; missing: Did[]; offer: Offer }
  | { ok: false; errors: string[] };

/** Проверка соглашения: complete — все стороны, кроме автора, подписали согласие. */
/** Имя профиля без версии: `lease/v2` → `lease`. */
export const profileName = (p: string) => p.replace(/\/v\d+$/, '');

/**
 * Переход заключённой сделки на новую версию профиля (spec 08 §Версии профиля): новое соглашение с
 * `terms.supersedes` = id прежнего, профиль того же имени другой версии, и все стороны прежнего — стороны нового
 * (значит, подписали его). Сама прежняя сделка закрывается по своему плану; без согласия всех она живёт по своей версии.
 */
export function supersedeErrors(next: Agreement, prev: Agreement): string[] {
  const e: string[] = [];
  const t = next.offer.terms as { supersedes?: unknown } | null;
  if (!t || typeof t !== 'object' || t.supersedes !== offerId(prev.offer)) e.push('terms.supersedes — не id прежнего соглашения');
  if (profileName(next.offer.profile) !== profileName(prev.offer.profile)) e.push('профиль другого имени: это не новая версия, а другая сделка');
  else if (next.offer.profile === prev.offer.profile) e.push('та же версия профиля');
  const now = new Set(partiesOf(next.offer));
  for (const d of partiesOf(prev.offer)) if (!now.has(d)) e.push(`сторона прежнего соглашения ${d} не подписала новое`);
  return e;
}

export function verifyAgreement(a: unknown): AgreementResult {
  const ag = a as Agreement;
  if (typeof a !== 'object' || a === null || !Array.isArray(ag.acceptances)) return { ok: false, errors: ['ожидается { offer, acceptances }'] };
  const vo = verifyOffer(ag.offer);
  if (!vo.ok) return vo;
  const errors: string[] = [];
  const signed = new Set<Did>();
  for (const x of ag.acceptances) { const e = verifyAcceptance(x, vo.offer); if (e.length) errors.push(...e); else signed.add(x.party); }
  if (errors.length) return { ok: false, errors };
  const missing = partiesOf(vo.offer).filter(d => d !== vo.offer.author && !signed.has(d));
  return { ok: true, id: vo.id, complete: missing.length === 0, missing, offer: vo.offer };
}
