// What a participant sees about their account.
import type { Did, Json } from 'accord-core';
import type { Stake, State } from './state.ts';

export interface AccountView {
  did: Did;
  balances: Record<string, number>;
  passport: { issuer: Did; kind: string; limit: { burst: number; per_min: number }; expires: number } | null;
  roles: string[];
  escrows: { id: string; state: string; currency: string; locked: number; payouts: { role: string; paid: number | null }[]; closure: Json | null }[];
  /** Ours, in our favor, and those we are a judge of. */
  stakes: ({ id: string; beneficiary: Did; party: Did; amount: number; currency: string; state: string } & Pick<Stake, 'terms' | 'leaving' | 'accused' | 'taken' | 'last' | 'promised'>)[];
  /** claim — sha256 of the secret of a shielded redemption: the issuer checks the secret presented by the holder against it. */
  redemptions: { id: string; issuer: Did; currency: string; amount: number; claim: string | null; paid_at: number | null }[];
  /** For an issuer: its positions by currency. */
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
    stakes: Object.values(s.stakes).filter(x => x.party === did || x.beneficiary === did || x.terms?.judges.includes(did)).map(x => ({ id: x.id, beneficiary: x.beneficiary, party: x.party, amount: x.amount, currency: x.currency, state: x.state,
      ...(x.terms ? { terms: x.terms } : {}), ...(x.leaving !== undefined ? { leaving: x.leaving } : {}), ...(x.accused ? { accused: x.accused } : {}), ...(x.taken ? { taken: x.taken } : {}), ...(x.last ? { last: x.last } : {}), ...(x.promised ? { promised: x.promised } : {}) })),
    redemptions: Object.entries(s.redemptions).filter(([, r]) => r.holder === did || r.issuer === did).map(([id, r]) => ({ id, issuer: r.issuer, currency: r.currency, amount: r.amount, claim: r.claim, paid_at: r.paid_at })),
    positions,
  };
}
