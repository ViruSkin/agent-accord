// Offer, acceptance, multi-party agreement. spec: 04
import { canonicalBytes, hashId, assertAccordJson, type HashId, type Json } from './canonical.ts';
import { historyFor, isDid, signBytes, verifyBytes, type Did, type KeyHistories, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';
import { isTime } from './time.ts';
import { DEFAULT_SKEW_MS } from './envelope.ts';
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
  /** Role → participant. One participant may hold several roles. */
  roles: Record<string, Did>;
  /** Terms by the sphere profile. Private parts are sealed for the roles that need them. */
  terms: Json;
  /** Quotes the offer is built on — in full, so that the agreement is self-contained. */
  quotes: Quote[];
  created_at: string;
  /** All parties must sign their acceptance before this moment. */
  expires_at: string;
  /**
   * Author's roles held as a representative (spec 04 §Deal by power of attorney): role → on whose behalf and the power
   * of attorney. The party to the deal in the network is the representative (its keys and money), but the deal is made
   * for the principal.
   */
  principals?: Record<string, { principal: Did; power: DocumentPresentation }>;
}
export interface Offer extends UnsignedOffer { sig: string }

export interface UnsignedAcceptance {
  v: 0; offer: HashId; party: Did; accepted_at: string;
  /**
   * The party accepts as a representative (spec 04 §Deal by power of attorney): on whose behalf and the power of
   * attorney — for all its roles in the offer. The author checks this before the agreement is concluded.
   */
  principal?: { principal: Did; power: DocumentPresentation };
}
export interface Acceptance extends UnsignedAcceptance { sig: string }

/** Agreement — the offer and the acceptances of all other parties. */
export interface Agreement { offer: Offer; acceptances: Acceptance[] }

const OFFER_FIELDS = ['v', 'id', 'author', 'profile', 'roles', 'terms', 'quotes', 'created_at', 'expires_at', 'principals'] as const;
const ACC_FIELDS = ['v', 'offer', 'party', 'accepted_at', 'principal'] as const;
const pick = <T extends object>(o: T, ks: readonly (keyof T)[]) => Object.fromEntries(ks.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

export const offerSigningBytes = (o: UnsignedOffer) => concat(utf8(OFFER_SIG_DOMAIN), canonicalBytes(pick(o, OFFER_FIELDS)));
export const acceptanceSigningBytes = (a: UnsignedAcceptance) => concat(utf8(ACCEPTANCE_SIG_DOMAIN), canonicalBytes(pick(a, ACC_FIELDS)));

/** Identifier of the offer and the agreement — hash of the signed offer. */
export const offerId = (o: Offer): HashId => hashId(o);

/** All participants of the agreement (without repeats). */
export const partiesOf = (o: UnsignedOffer): Did[] => [...new Set(Object.values(o.roles))];
/** Roles of a participant in the offer. */
export const rolesOf = (o: UnsignedOffer, did: Did): string[] => Object.entries(o.roles).filter(([, d]) => d === did).map(([r]) => r);

export function createOffer(keys: KeyPair, input: { profile: string; roles: Record<string, Did>; terms: Json; quotes?: Quote[]; ttlMs: number; now?: Date; principals?: UnsignedOffer['principals'] }): Offer {
  assertAccordJson(input.terms);
  if (!Object.values(input.roles).includes(keys.did)) throw new Error('the offer author must hold one of the roles');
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
  if (o.v !== 0 || typeof o.id !== 'string' || typeof o.profile !== 'string') e.push('offer structure');
  if (!isDid(o.author)) e.push('author: did');
  if (typeof o.roles !== 'object' || o.roles === null || !Object.keys(o.roles).length || !Object.entries(o.roles).every(([r, d]) => /^[a-z_][a-z0-9_]*$/.test(r) && isDid(d))) e.push('roles: { role: did }');
  else if (!Object.values(o.roles).includes(o.author)) e.push('the author holds no role');
  if (!Array.isArray(o.quotes)) e.push('quotes: a list');
  if (!isTime(o.created_at) || !isTime(o.expires_at) || Date.parse(o.expires_at) <= Date.parse(o.created_at)) e.push('offer dates');
  if (o.principals !== undefined) {
    // power of attorney — only for the author's roles: other parties speak for themselves through their acceptances
    if (typeof o.principals !== 'object' || o.principals === null || Array.isArray(o.principals) || !Object.keys(o.principals).length) e.push('principals: { role: { principal, power } }');
    else for (const [r, p] of Object.entries(o.principals)) {
      if (o.roles?.[r] !== o.author) { e.push(`principals.${r}: power of attorney is only for a role of the author`); continue; }
      if (!p || !isDid(p.principal) || p.principal === o.author) e.push(`principals.${r}: principal is the did of the principal, not of the author`);
      else if (!p.power || typeof p.power !== 'object' || (p.power as { document?: { holder?: unknown } }).document?.holder !== o.author) e.push(`principals.${r}: the power of attorney is not issued to the author`);
    }
  }
  return e;
}

/** Offer verification: signature, structure, embedded quotes (issued to the author and valid at the time of the offer). */
export function verifyOffer(raw: unknown, opts: KeyHistories = {}): { ok: true; offer: Offer; id: HashId } | { ok: false; errors: string[] } {
  const o = raw as Offer;
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['the offer must be an object'] };
  for (const k of Object.keys(o)) if (![...OFFER_FIELDS, 'sig'].includes(k as never)) return { ok: false, errors: [`${k}: extra field`] };
  const e = offerErrors(o);
  if (e.length) return { ok: false, errors: e };
  let sig: Uint8Array;
  try { sig = fromB64u(o.sig); } catch { return { ok: false, errors: ['sig'] }; }
  if (!verifyBytes(o.author, sig, offerSigningBytes(o), { at: o.created_at, ...historyFor(opts, o.author) })) return { ok: false, errors: ['the offer signature does not match'] };
  for (const q of o.quotes) {
    const v = verifyQuote(q, { to: o.author, ...opts });
    if (!v.ok) return { ok: false, errors: [`quote: ${v.errors.join('; ')}`] };
    if (!partiesOf(o).includes(q.issuer)) return { ok: false, errors: ['quote from a participant outside the agreement'] };
    if (Date.parse(q.expires_at) < Date.parse(o.created_at)) return { ok: false, errors: ['the quote expired before the offer'] };
  }
  return { ok: true, offer: o, id: offerId(o) };
}

export function acceptOffer(keys: KeyPair, offer: Offer, now = new Date(), principal?: UnsignedAcceptance['principal']): Acceptance {
  if (!partiesOf(offer).includes(keys.did)) throw new Error('we are not a participant of this offer');
  if (keys.did === offer.author) throw new Error('the author signs the offer itself');
  if (Date.parse(offer.expires_at) <= now.getTime()) throw new Error('the offer has expired');
  const u: UnsignedAcceptance = { v: 0, offer: offerId(offer), party: keys.did, accepted_at: now.toISOString(), ...(principal ? { principal } : {}) };
  const e = principalErrors(u.principal, keys.did);
  if (e.length) throw new Error(e.join('; '));
  return { ...u, sig: toB64u(signBytes(keys, acceptanceSigningBytes(u))) };
}

export function verifyAcceptance(a: unknown, offer: Offer, opts: KeyHistories = {}): string[] {
  const x = a as Acceptance;
  if (typeof a !== 'object' || a === null || x.v !== 0 || !isDid(x.party)) return ['acceptance structure'];
  if (x.offer !== offerId(offer)) return ['acceptance of another offer'];
  if (!partiesOf(offer).includes(x.party) || x.party === offer.author) return ['acceptance is not from a party to the agreement'];
  if (!isTime(x.accepted_at)) return ['accepted_at: a time'];
  if (Date.parse(x.accepted_at) > Date.parse(offer.expires_at)) return ['acceptance after the offer deadline'];
  if (Date.parse(x.accepted_at) < Date.parse(offer.created_at) - DEFAULT_SKEW_MS) return ['acceptance before the offer'];
  const pe = principalErrors(x.principal, x.party);
  if (pe.length) return pe;
  let sig: Uint8Array;
  try { sig = fromB64u(x.sig); } catch { return ['sig']; }
  if (!verifyBytes(x.party, sig, acceptanceSigningBytes(x), { at: x.accepted_at, ...historyFor(opts, x.party) })) return ['the acceptance signature does not match'];
  return [];
}

function principalErrors(p: UnsignedAcceptance['principal'], party: Did): string[] {
  if (p === undefined) return [];
  if (!p || typeof p !== 'object' || !isDid(p.principal) || p.principal === party) return ['principal: did of the principal, not of the party itself'];
  if (!p.power || typeof p.power !== 'object' || (p.power as { document?: { holder?: unknown } }).document?.holder !== party) return ['principal: the power of attorney is not issued to this party'];
  return [];
}

/** On whose behalf the parties act: role → principal (from the author's offer and the others' acceptances); roles without a power of attorney are absent. */
export function principalsOf(a: Agreement): Record<string, Did> {
  const out: Record<string, Did> = {};
  for (const [r, p] of Object.entries(a.offer.principals ?? {})) out[r] = p.principal;
  for (const x of a.acceptances) if (x.principal) for (const [r, d] of Object.entries(a.offer.roles)) if (d === x.party) out[r] = x.principal.principal;
  return out;
}

export type AgreementResult =
  | { ok: true; id: HashId; complete: boolean; missing: Did[]; offer: Offer }
  | { ok: false; errors: string[] };

/** Agreement verification: complete — all parties except the author have signed an acceptance. */
/** Profile name without the version: `lease/v2` → `lease`. */
export const profileName = (p: string) => p.replace(/\/v\d+$/, '');

/**
 * Moving a concluded deal to a new profile version (spec 08 §Profile versions in concluded deals): a new agreement with
 * `terms.supersedes` = id of the previous one, a profile of the same name and another version, and all parties of the
 * previous one are parties of the new one (so they have signed it). The previous deal itself closes by its own plan;
 * without everyone's acceptance it lives by its own version.
 */
export function supersedeErrors(next: Agreement, prev: Agreement): string[] {
  const e: string[] = [];
  const t = next.offer.terms as { supersedes?: unknown } | null;
  if (!t || typeof t !== 'object' || t.supersedes !== offerId(prev.offer)) e.push('terms.supersedes is not the id of the previous agreement');
  if (profileName(next.offer.profile) !== profileName(prev.offer.profile)) e.push('profile with another name: this is another deal, not a new version');
  else if (next.offer.profile === prev.offer.profile) e.push('same profile version');
  const now = new Set(partiesOf(next.offer));
  for (const d of partiesOf(prev.offer)) if (!now.has(d)) e.push(`party of the previous agreement ${d} has not signed the new one`);
  return e;
}

/**
 * How long after the offer deadline the full set of signatures may still arrive. The times in the signatures are put by the
 * signers, so whoever the agreement is brought to (the other party, the network) compares the deadline with its own clock:
 * otherwise a party could hold an offer for weeks and sign it backdated when the price suits it (spec 04 §Conclusion).
 */
export const CONCLUDE_GRACE_MS = 10 * 60_000;
export const concludedLate = (offer: Offer, now: number): boolean => now > Date.parse(offer.expires_at) + CONCLUDE_GRACE_MS;

export function verifyAgreement(a: unknown, opts: KeyHistories = {}): AgreementResult {
  const ag = a as Agreement;
  if (typeof a !== 'object' || a === null || !Array.isArray(ag.acceptances)) return { ok: false, errors: ['expected { offer, acceptances }'] };
  const vo = verifyOffer(ag.offer, opts);
  if (!vo.ok) return vo;
  const errors: string[] = [];
  const signed = new Set<Did>();
  for (const x of ag.acceptances) { const e = verifyAcceptance(x, vo.offer, opts); if (e.length) errors.push(...e); else signed.add(x.party); }
  if (errors.length) return { ok: false, errors };
  const missing = partiesOf(vo.offer).filter(d => d !== vo.offer.author && !signed.has(d));
  return { ok: true, id: vo.id, complete: missing.length === 0, missing, offer: vo.offer };
}
