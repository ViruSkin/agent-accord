// Search subscription (spec 03 §Search subscription, ADR 0055): the indexer's plans are a public record, a paid
// period is a pass for the agent's one-time key. A search with a pass is signed with this key, not with the person's did.
import { canonicalBytes, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const RT_PRICING = 'accord.pricing';
/** The indexer's plans on request. */
export const MT_INDEXER_PRICING = 'indexer.pricing';
export const MT_INDEXER_PRICING_LIST = 'indexer.pricing.list';
/** A pass at the holder's request (the envelope is signed with the holder's key). */
export const MT_INDEXER_PASS = 'indexer.pass';
export const MT_INDEXER_PASS_ISSUED = 'indexer.pass.issued';
/** The free share of this hour for a person: { person } — an anonymous proof of a passport (ADR 0118); the reply is a pass. */
export const MT_INDEXER_FREE = 'indexer.free';
/** The plan named in a pass for the free share. */
export const FREE_PLAN = 'free';
export const SEARCH_PASS_DOMAIN = 'accord/search-pass/v1\n';

export interface Money { amount: number; currency: string }
/** Plan: period, price, how many searches (null — not counted). */
export interface SearchPlan { id: string; title: string; period_ms: number; price: Money; searches: number | null }
/** Plans: free searches per hour per person (null — none) and subscriptions. */
export interface Pricing { free_per_hour: number | null; plans: SearchPlan[] }

export interface SearchPass { v: 1; issuer: Did; holder: Did; plan: string; from: string; until: string; searches: number | null; sig: string }
const FIELDS = ['v', 'issuer', 'holder', 'plan', 'from', 'until', 'searches'] as const;
const passBytes = (p: Omit<SearchPass, 'sig'>) => { const u: Record<string, unknown> = {}; for (const k of FIELDS) u[k] = p[k]; return concat(utf8(SEARCH_PASS_DOMAIN), canonicalBytes(u as Json)); };

export function signSearchPass(keys: KeyPair, p: { holder: Did; plan: string; from: string; until: string; searches: number | null }): SearchPass {
  const u = { v: 1 as const, issuer: keys.did, holder: p.holder, plan: p.plan, from: p.from, until: p.until, searches: p.searches };
  return { ...u, sig: toB64u(signBytes(keys, passBytes(u))) };
}

export function verifySearchPass(raw: unknown, o: { issuer?: Did; holder?: Did; now?: Date } = {}): { ok: true; pass: SearchPass } | { ok: false; errors: string[] } {
  const p = raw as SearchPass;
  if (!p || typeof p !== 'object') return { ok: false, errors: ['the pass must be an object'] };
  const e: string[] = [];
  for (const k of Object.keys(p)) if (![...FIELDS, 'sig'].includes(k as never)) e.push(`${k}: extra field`);
  if (p.v !== 1 || !isDid(p.issuer) || !isDid(p.holder) || typeof p.plan !== 'string' || typeof p.sig !== 'string') e.push('pass structure');
  if (Number.isNaN(Date.parse(p.from)) || Number.isNaN(Date.parse(p.until))) e.push('dates');
  if (p.searches !== null && !(Number.isSafeInteger(p.searches) && p.searches > 0)) e.push('searches: an integer > 0 or null');
  if (e.length) return { ok: false, errors: e };
  let ok = false;
  try { ok = verifyBytes(p.issuer, fromB64u(p.sig), passBytes(p), { at: p.from }); } catch { /* */ }
  if (!ok) return { ok: false, errors: ['the pass signature does not match'] };
  if (o.issuer && p.issuer !== o.issuer) e.push('the pass is not from this indexer');
  if (o.holder && p.holder !== o.holder) e.push('the pass is issued to another key');
  if (o.now && (o.now.getTime() < Date.parse(p.from) || o.now.getTime() >= Date.parse(p.until))) e.push('the pass is not valid now');
  return e.length ? { ok: false, errors: e } : { ok: true, pass: p };
}

export function pricingErrors(raw: unknown): string[] {
  const p = raw as Pricing;
  if (!p || typeof p !== 'object' || !Array.isArray(p.plans)) return ['plans: { free_per_hour, plans }'];
  const e: string[] = [];
  if (p.free_per_hour !== null && !(Number.isSafeInteger(p.free_per_hour) && p.free_per_hour >= 0)) e.push('free_per_hour: an integer ≥ 0 or null');
  p.plans.forEach((x, i) => {
    if (typeof x?.id !== 'string' || typeof x.title !== 'string' || !(Number.isSafeInteger(x.period_ms) && x.period_ms > 0)) e.push(`plans[${i}]: id, title, period_ms`);
    if (!x?.price || !Number.isSafeInteger(x.price.amount) || x.price.amount < 0 || !/^[A-Z]{3}$/.test(x.price.currency)) e.push(`plans[${i}].price`);
    if (x?.searches !== null && !(Number.isSafeInteger(x?.searches) && x.searches > 0)) e.push(`plans[${i}].searches`);
  });
  return e;
}
