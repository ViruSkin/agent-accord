// The council of accreditors (spec 12 §Council, ADR 0177): who decides the roles of organizations, and how the council itself is changed
import { canonicalBytes, isDid, type Did, type Json } from 'accord-core';
import type { TxType } from './tx.ts';

/** k — how many accreditors a decision needs; wait_ms — how long a change of the council waits before it is in force. */
export interface CouncilRules { k: number; wait_ms: number }
export interface Council extends CouncilRules { accreditors: Did[] }
/** What the council decides by votes. */
export const COUNCIL_TYPES = ['accredit', 'unaccredit', 'issuer.succession', 'council.change'] as const satisfies readonly TxType[];
export type CouncilType = typeof COUNCIL_TYPES[number];
/** A decision that is gathering votes or, with at, waiting to be in force. until — the last moment to gather them. */
export interface Decision { type: CouncilType; body: Json; votes: Did[]; opened_at: number; until: number; at: number | null }

const DAY = 86_400_000;
export const MAX_ACCREDITORS = 32;
/** Open decisions of one accreditor: whoever has stolen its key does not fill the state. */
export const MAX_OPEN_DECISIONS = 100;
export const DECISION_MS = 14 * DAY;
export const MAX_COUNCIL_WAIT_MS = 90 * DAY;

/** More than a half, so that two halves do not decide opposite things; one vote may be lost if there are three accreditors or more. */
export const defaultCouncil = (n: number): CouncilRules => ({ k: Math.floor(n / 2) + 1, wait_ms: 7 * DAY });

/** Why such a council is impossible; null — it is fine. */
export function councilError(c: { accreditors?: unknown; k?: unknown; wait_ms?: unknown }): string | null {
  const a = c.accreditors, k = c.k as number, w = c.wait_ms as number;
  if (!Array.isArray(a) || !a.length || a.length > MAX_ACCREDITORS || !a.every(isDid) || new Set(a).size !== a.length) return `accreditors: from 1 to ${MAX_ACCREDITORS} different dids`;
  if (!Number.isSafeInteger(k) || k * 2 <= a.length || k > a.length) return 'k: more than half of the accreditors';
  if (a.length >= 3 && k === a.length) return 'k: one accreditor fewer than all, or a lost key would stop the council for good';
  if (!Number.isSafeInteger(w) || w < 0 || w > MAX_COUNCIL_WAIT_MS) return 'wait_ms: from 0 to 90 days';
  return null;
}
/** The votes that count now: an accreditor that has left the council no longer has one. */
export const votesOf = (d: Decision, accreditors: readonly Did[]): number => d.votes.filter(v => accreditors.includes(v)).length;
export const sameDecision = (d: Decision, type: string, body: Json): boolean => d.type === type && Buffer.compare(canonicalBytes(d.body), canonicalBytes(body)) === 0;
