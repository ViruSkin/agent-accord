// Подписка на поиск (spec 03 §Подписка на поиск, ADR 0055): тарифы индексатора — публичная запись, оплаченный
// период — пропуск на одноразовый ключ агента. Поиск с пропуском подписан этим ключом, а не did человека.
import { canonicalBytes, type Json } from './canonical.ts';
import { isDid, signBytes, verifyBytes, type Did, type KeyPair } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const RT_PRICING = 'accord.pricing';
/** Тарифы индексатора по запросу. */
export const MT_INDEXER_PRICING = 'indexer.pricing';
export const MT_INDEXER_PRICING_LIST = 'indexer.pricing.list';
/** Пропуск по запросу владельца (конверт подписан ключом владельца). */
export const MT_INDEXER_PASS = 'indexer.pass';
export const MT_INDEXER_PASS_ISSUED = 'indexer.pass.issued';
export const SEARCH_PASS_DOMAIN = 'accord/search-pass/v1\n';

export interface Money { amount: number; currency: string }
/** Тариф: период, цена, сколько поисков (null — без счёта). */
export interface SearchPlan { id: string; title: string; period_ms: number; price: Money; searches: number | null }
/** Тарифы: бесплатные поиски в час на отправителя (null — нет) и подписки. */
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
  if (!p || typeof p !== 'object') return { ok: false, errors: ['пропуск — объект'] };
  const e: string[] = [];
  for (const k of Object.keys(p)) if (![...FIELDS, 'sig'].includes(k as never)) e.push(`${k}: лишнее поле`);
  if (p.v !== 1 || !isDid(p.issuer) || !isDid(p.holder) || typeof p.plan !== 'string' || typeof p.sig !== 'string') e.push('структура пропуска');
  if (Number.isNaN(Date.parse(p.from)) || Number.isNaN(Date.parse(p.until))) e.push('сроки');
  if (p.searches !== null && !(Number.isSafeInteger(p.searches) && p.searches > 0)) e.push('searches: целое > 0 или null');
  if (e.length) return { ok: false, errors: e };
  let ok = false;
  try { ok = verifyBytes(p.issuer, fromB64u(p.sig), passBytes(p), { at: p.from }); } catch { /* */ }
  if (!ok) return { ok: false, errors: ['подпись пропуска не сходится'] };
  if (o.issuer && p.issuer !== o.issuer) e.push('пропуск не этого индексатора');
  if (o.holder && p.holder !== o.holder) e.push('пропуск выдан другому ключу');
  if (o.now && (o.now.getTime() < Date.parse(p.from) || o.now.getTime() >= Date.parse(p.until))) e.push('пропуск не действует сейчас');
  return e.length ? { ok: false, errors: e } : { ok: true, pass: p };
}

export function pricingErrors(raw: unknown): string[] {
  const p = raw as Pricing;
  if (!p || typeof p !== 'object' || !Array.isArray(p.plans)) return ['тарифы: { free_per_hour, plans }'];
  const e: string[] = [];
  if (p.free_per_hour !== null && !(Number.isSafeInteger(p.free_per_hour) && p.free_per_hour >= 0)) e.push('free_per_hour: целое ≥ 0 или null');
  p.plans.forEach((x, i) => {
    if (typeof x?.id !== 'string' || typeof x.title !== 'string' || !(Number.isSafeInteger(x.period_ms) && x.period_ms > 0)) e.push(`plans[${i}]: id, title, period_ms`);
    if (!x?.price || !Number.isSafeInteger(x.price.amount) || x.price.amount < 0 || !/^[A-Z]{3}$/.test(x.price.currency)) e.push(`plans[${i}].price`);
    if (x?.searches !== null && !(Number.isSafeInteger(x?.searches) && x.searches > 0)) e.push(`plans[${i}].searches`);
  });
  return e;
}
