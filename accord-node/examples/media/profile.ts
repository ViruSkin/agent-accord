// Profile media/v0 (accord-protocol/spec/domains/media): subscriptions and purchases of digital access — online cinema,
// music, channels. The same for both sides: copies in accord-node/examples/media and accord-agent/examples/media. ADR 0017
import { canonicalBytes, toB64u, type Did, type Json, type Cond } from 'accord-core';
import type { PlanPublic, ShieldedAddress } from '../../../accord-chain/src/index.ts';

export const PROFILE = 'media/v0';
/** Access document: a subscription for a period, a rental for a time or a purchase forever. Bound to a person (not transferable). */
export const ACCESS_TYPE = 'media.access';
export interface Money { amount: number; currency: string }

/** Payment at the start of the period: the payout to the service — on the fact "access issued"; not issued in time — everything back. */
export function mediaPlan(p: { issue_ms: number }): PlanPublic {
  const issued: Cond = { fact: 'issued', by: 'provider' };
  return { payer: 'buyer', payouts: [{ to: 'provider', release: issued }], refund_all: { all: [{ deadline: { ms: p.issue_ms } }, { not: issued }] } };
}
export const samePlan = (a: unknown, b: unknown) => toB64u(canonicalBytes(a as Json)) === toB64u(canonicalBytes(b as Json));

/** What is bought: a subscription (plan) or a title (purchase forever or rental for hours). */
export type What = { plan: string; title: string; period_ms: number } | { item: string; title: string; hours: number | null };
export interface MediaQuoteTerms { what: What; price: Json; access: { from: string; until: string }; holder: Did; deal_key: Did; pay_to: ShieldedAddress }
export interface MediaPayment { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress> }
/** Fields of the access document. */
export interface AccessFields { service: string; kind: 'subscription' | 'rental' | 'purchase'; plan?: string; item?: string; title: string; from: string; until: string }
export const MT_PLAY = 'media.play';
export const MT_KEY = 'media.key';
