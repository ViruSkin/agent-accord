// Что участник видит о своём счёте.
import type { Did, Json } from 'accord-core';
import type { State } from './state.ts';

export interface AccountView {
  did: Did;
  balances: Record<string, number>;
  passport: { issuer: Did; kind: string; limit: { burst: number; per_min: number }; expires: number } | null;
  roles: string[];
  escrows: { id: string; state: string; currency: string; locked: number; payouts: { role: string; paid: number | null }[]; closure: Json | null }[];
  stakes: { id: string; beneficiary: Did; party: Did; amount: number; currency: string; state: string }[];
  /** claim — sha256 секрета закрытого гашения: эмитент сверяет с ним секрет, который предъявил держатель. */
  redemptions: { id: string; issuer: Did; currency: string; amount: number; claim: string | null; paid_at: number | null }[];
  /** Для эмитента: его позиции по валютам. */
  positions: Record<string, { position: number; issued: number; redeemed: number; reserve: number | null }>;
}

export function accountView(s: State, did: Did): AccountView {
  const p = s.passports[did];
  const positions: AccountView['positions'] = {};
  for (const [c, m] of Object.entries(s.issuers)) if (m[did]) positions[c] = { ...m[did]!, reserve: s.reserves[c]?.[did]?.amount ?? null };
  return {
    did,
    balances: { ...(s.balances[did] ?? {}) },
    passport: p ? { issuer: p.issuer, kind: p.kind, limit: p.limit, expires: p.expires } : null,
    roles: s.accreditations[did]?.roles ?? [],
    escrows: Object.values(s.escrows).filter(e => Object.values(e.agreement.offer.roles).includes(did)).map(e => ({
      id: e.id, state: e.state, currency: e.plan.currency, locked: e.locked,
      payouts: e.plan.payouts.map((po, i) => ({ role: po.to, paid: e.paid[i]?.amount ?? null })), closure: e.closure })),
    stakes: Object.values(s.stakes).filter(x => x.party === did || x.beneficiary === did).map(x => ({ id: x.id, beneficiary: x.beneficiary, party: x.party, amount: x.amount, currency: x.currency, state: x.state })),
    redemptions: Object.entries(s.redemptions).filter(([, r]) => r.holder === did || r.issuer === did).map(([id, r]) => ({ id, issuer: r.issuer, currency: r.currency, amount: r.amount, claim: r.claim, paid_at: r.paid_at })),
    positions,
  };
}
