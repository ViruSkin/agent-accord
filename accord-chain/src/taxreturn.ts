// Tax back when the money for a purchase has gone back (spec 12 §Tax back, ADR 0136): what the seller shows the treasury and how the treasury
// checks it against the network. Neither the seller nor the buyer is named.
import { canonicalBytes, concat, fromB64u, signBytes, toB64u, utf8, verifyBytes, type Did, type Json, type KeyPair } from 'accord-core';
import { activeKeys, type PEscrow } from './state.ts';
import { Wallet, type LineOpening, type ShieldedAddress } from './wallet.ts';
import { hex, taxCommitment, taxOf, taxTermsFit, type TaxRow, type TaxTerms } from './zk.ts';

/** seller → treasury: { sealed: TaxBackAsk }, signed with the seller's key in the purchase. The reply: { refunded, cm }. */
export const MT_TAX_BACK = 'tax.back';
export type TaxParts = { kind: string; share: number }[];
/** What the buyer signs with their key in the purchase: this deal returns the money for it — to this owner, for these parts. */
export interface ReturnClaim { chain: string; /** The purchase and the number of its taxed payout. */ purchase: { escrow: string; payout: number }; /** The buyer's key in the return deal. */ key: Did; /** The owner of the address the money goes to. */ to: string; parts: TaxParts }
const returnBytes = (c: ReturnClaim) => concat(utf8('accord/tax-return/v1\n'), canonicalBytes({ chain: c.chain, purchase: c.purchase, key: c.key, to: c.to, parts: c.parts } as unknown as Json));
export const signReturn = (key: KeyPair, c: ReturnClaim): string => toB64u(signBytes(key, returnBytes(c)));
export function returnFits(by: Did, sig: unknown, c: ReturnClaim): boolean { try { return verifyBytes(by, fromB64u(sig as string), returnBytes(c), { live: true }); } catch { return false; } }

/** A row of the rate table as it was at the payout, and where the treasury answers. */
export interface TaxTableRow extends TaxRow { treasury: Did; url?: string }
/** Our payout that was taxed: line — its number in the deal, amount — before the tax. */
export interface TaxPaid { escrow: string; line: number; amount: number; currency: string; terms: TaxTerms; table: TaxTableRow[] }
export interface TaxBackAsk { purchase: TaxPaid; back: LineOpening; parts: TaxParts; sig: string; pay_to: ShieldedAddress }

export type ByKind = Record<string, number>;
const sums = (parts: { kind: string; amount: number }[]): ByKind => { const o: ByKind = {}; for (const p of parts) o[p.kind] = (o[p.kind] ?? 0) + p.amount; return o; };
/** The tax to give back when `back` comes on top of `before`: all of a kind returned gives exactly the tax that was withheld for it. */
export function taxBackDue(rates: TaxRow['rates'], paid: { amount: number; terms: TaxTerms }, before: ByKind, back: TaxParts): { due: number; returned: ByKind } | null {
  const parts = taxOf(paid.amount, rates, paid.terms.parts), amounts = sums(parts), taxes = sums(parts.map(p => ({ kind: p.kind, amount: p.tax })));
  const bp = (kind: string) => parts.find(p => p.kind === kind)!.bp;
  const at = (kind: string, sum: number) => sum === amounts[kind] ? taxes[kind]! : Math.min(taxes[kind]!, Number(BigInt(sum) * BigInt(bp(kind)) / 10_000n));
  const returned = { ...before };
  let due = 0;
  for (const p of back) {
    if (!Number.isSafeInteger(p?.share) || p.share <= 0 || !Object.hasOwn(amounts, p.kind)) return null;
    const was = returned[p.kind] ?? 0, now = was + p.share;
    if (now > amounts[p.kind]!) return null;
    due += at(p.kind, now) - at(p.kind, was); returned[p.kind] = now;
  }
  return { due, returned };
}

/**
 * The treasury's check. purchase, back — both deals as the network has proven them; withheld — what our wallet has received for the line of the purchase.
 * Returns the reason for a refusal, or the row of the table the tax was withheld by.
 */
export function checkTaxBack(ask: TaxBackAsk, from: Did, chain: string, purchase: PEscrow | null, back: PEscrow | null, withheld: { value: number; currency: string } | null): { error: string } | { row: TaxTableRow } {
  const no = (error: string) => ({ error });
  try {
    const p = ask.purchase, l = purchase?.lines[p.line], po = l && purchase!.plan.payouts[l.payout];
    if (!l || !po || purchase!.id !== p.escrow || l.state !== 'claimed' || l.mode !== 0 || !po.tax) return no('there is no such taxed payout');
    const keys = activeKeys(purchase!);
    if (keys[po.to] !== from) return no('the request is not from the recipient of that payout');
    if (!withheld) return no('no tax for this payout has come to this treasury');
    if (l.tax_cm !== hex(taxCommitment(p.table))) return no('the rate table is not the one the payout was taxed by');
    if (!taxTermsFit(p.terms, po.tax)) return no('the terms of tax are not those of the deal');
    const row = p.table.find(r => r.currency === withheld.currency);
    if (!row || p.currency !== withheld.currency || taxOf(p.amount, row.rates, p.terms.parts).reduce((s, x) => s + x.tax, 0) !== withheld.value) return no('the amount does not give the tax that was withheld');
    const b = ask.back, k = back?.lines.findIndex(x => x.cm === b.cm) ?? -1, r = back?.lines[k];
    if (!r || back!.id !== b.escrow || back!.id === purchase!.id || r.payout !== b.index || !Wallet.checkOpening(b, r.cm)) return no('there is no such line in the return deal');
    if (r.state !== 'claimed' || r.mode !== 0 || BigInt(r.src_cm) !== 0n) return no('the money has not gone to the buyer');
    if (b.currency !== withheld.currency || !Array.isArray(ask.parts) || ask.parts.reduce((s, x) => s + x.share, 0) !== b.cap) return no('the parts are not the sum that was returned');
    const key = activeKeys(back!)[back!.plan.payouts[r.payout]!.to]!;
    if (!returnFits(keys[purchase!.plan.payer]!, ask.sig, { chain, purchase: { escrow: p.escrow, payout: l.payout }, key, to: b.recipient.owner, parts: ask.parts })) return no('the buyer has not signed this return');
    return { row };
  } catch { return no('the request is malformed'); }
}
