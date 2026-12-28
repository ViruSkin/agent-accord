// An organization's report on its turnover (spec 11 §Turnover report): the recipient names its payouts from shielded
// deals — the deal, line, amount and the payout note's randomness. The tax authority checks each against the network state by a leaf
// proof: the line was claimed as a payout, the payout note is for this owner and this amount. There are no buyers in the report:
// a payout note holds only the amount, currency, receiving owner and randomness.
import { canonicalBytes, concat, utf8, signBytes, verifyBytes, toB64u, fromB64u, type Did, type Json, type KeyPair } from 'accord-core';
import { assetField, hex, noteCommitment, unhex } from './zk.ts';
import { provenState } from './client.ts';
import type { Party } from './party.ts';
import type { PEscrow } from './state.ts';

export interface TurnoverItem { escrow: string; line: number; value: number; rho: string }
export interface TurnoverReport {
  v: 0; chain: string; org: Did;
  /** The owner of the organization's shielded wallet: payout notes are for it. */
  owner: string;
  currency: string;
  /** The period by network time: [from, to). */
  from: number; to: number;
  total: number; items: TurnoverItem[];
  at: number; sig: string;
}
const DOMAIN = utf8('accord/turnover/v0\n');
const bytes = (r: Omit<TurnoverReport, 'sig'>) => concat(DOMAIN, canonicalBytes(r as unknown as Json));
export function signTurnover(keys: KeyPair, r: Omit<TurnoverReport, 'sig' | 'v' | 'org' | 'at'>): TurnoverReport {
  const body = { v: 0 as const, org: keys.did, at: Date.now(), ...r };
  return { ...body, sig: toB64u(signBytes(keys, bytes(body))) };
}

export interface Trust { chain: string; validators: Did[] }
const pescrow = async (url: string, id: string, trust: Trust) => (await provenState(url, ['pescrow', id], trust)).value as unknown as PEscrow | null;

/** Build a report for a period: payouts to the party from its deals, claimed in this period, in one currency. */
export async function buildTurnoverReport(party: Party, o: { currency: string; from: number; to: number; trust: Trust }): Promise<TurnoverReport> {
  const items: TurnoverItem[] = [];
  for (const id of party.dealIds()) {
    const e = await pescrow(party.client.url, id, o.trust);
    if (!e) continue;
    e.lines.forEach((l, i) => {
      if (l.state !== 'claimed' || l.mode !== 0 || !l.pay || l.at === null || l.at < o.from || l.at >= o.to) return;
      const n = party.wallet.noteOf(l.pay);
      if (n && n.currency === o.currency && n.value > 0) items.push({ escrow: id, line: i, value: n.value, rho: hex(n.rho) });
    });
  }
  return signTurnover(party.keys, { chain: o.trust.chain, owner: party.wallet.address.owner, currency: o.currency, from: o.from, to: o.to,
    total: items.reduce((s, x) => s + x.value, 0), items });
}

/**
 * Check a report: the organization's signature; each payout is in the network state (a quorum of validators): the line was claimed as
 * a payout in this period, the payout note = H(amount, currency, owner, randomness); no repeats; the total is the sum of the lines.
 * The report does not prove completeness: underpayment is found by spot checks by warrant (audit copies name the recipient).
 */
export async function verifyTurnoverReport(r: TurnoverReport, o: { chainUrl: string; trust: Trust }): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];
  const { sig, ...body } = r;
  let sigOk = false;
  try { sigOk = verifyBytes(r.org, fromB64u(sig), bytes(body), { at: r.at }); } catch { sigOk = false; }
  if (!sigOk) return { ok: false, errors: ['the organization\'s signature does not match'] };
  if (r.chain !== o.trust.chain) errors.push('the report is about another network');
  const seen = new Set<string>();
  const cache = new Map<string, PEscrow | null>();
  let sum = 0;
  for (const it of r.items) {
    const k = `${it.escrow}#${it.line}`;
    if (seen.has(k)) { errors.push(`${k}: the payout is listed twice`); continue; }
    seen.add(k);
    if (!cache.has(it.escrow)) cache.set(it.escrow, await pescrow(o.chainUrl, it.escrow, o.trust).catch(() => null));
    const l = cache.get(it.escrow)?.lines[it.line];
    if (!l) { errors.push(`${k}: no such line on the network`); continue; }
    if (l.state !== 'claimed' || l.mode !== 0 || !l.pay) { errors.push(`${k}: the line was not claimed as a payout`); continue; }
    if (l.at === null || l.at < r.from || l.at >= r.to) errors.push(`${k}: the payout is not in this period`);
    let cm = '';
    try { cm = hex(noteCommitment(BigInt(it.value), assetField(r.currency), unhex(r.owner), unhex(it.rho))); } catch { cm = ''; }
    if (cm !== l.pay) errors.push(`${k}: the payout note does not match the amount and owner`);
    sum += it.value;
  }
  if (sum !== r.total) errors.push(`total ${r.total} is not equal to the sum of the lines ${sum}`);
  return { ok: errors.length === 0, errors };
}
