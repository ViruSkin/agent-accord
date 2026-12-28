// Client of the ledger (Accord settlement network): balance, escrow, facts. spec: 05
import { request } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import type { Did, KeyPair } from './identity.ts';
import type { HashId, Json } from './canonical.ts';
import type { Agreement } from './agreement.ts';
import type { Fact } from './fulfillment.ts';

export const MT_LEDGER_TRANSFER = 'ledger.transfer';
export const MT_LEDGER_ESCROW_OPEN = 'ledger.escrow.open';
export const MT_LEDGER_FACT = 'ledger.fact';
export const MT_LEDGER_ESCROW_DEPOSIT = 'ledger.escrow.deposit';
export const MT_LEDGER_ACCOUNT = 'ledger.account';
export const MT_LEDGER_ESCROW = 'ledger.escrow';

export type EscrowState = 'locked' | 'settled' | 'refunded';

export interface EscrowView {
  id: HashId;
  state: EscrowState;
  currency: string;
  locked: number;
  funded_at: string;
  payouts: { role: string; to: Did; cap: number; paid: number | null; paid_at: string | null; cancelled: boolean }[];
  /** The parties' deposits in the deal. */
  deposits: { role: string; party: Did; amount: number; at: string; returned: number | null }[];
  refunded: number;
  facts: { event: string; role: string; party: Did; received_at: string; data: Json }[];
  /** Closure certificate (after closing). */
  closure: Closure | null;
}

const call = async (ch: Channel, keys: KeyPair, ledger: Did, type: string, body: Json, expect: string) =>
  (await request(ch, keys, createEnvelope(keys, { to: ledger, type, body }), expect)).body;

export const ledgerTransfer = async (ch: Channel, keys: KeyPair, ledger: Did, to: Did, amount: number, currency: string) =>
  (await call(ch, keys, ledger, MT_LEDGER_TRANSFER, { to, amount, currency }, MT_LEDGER_ACCOUNT)) as unknown as { did: Did; balances: Record<string, number> };

/** Lock funds for an agreement (done by the payer). */
export const openEscrow = async (ch: Channel, keys: KeyPair, ledger: Did, agreement: Agreement) =>
  (await call(ch, keys, ledger, MT_LEDGER_ESCROW_OPEN, { agreement } as unknown as Json, MT_LEDGER_ESCROW)) as unknown as EscrowView;

/** Pay a deposit into the deal (for example, the arbiter fee when opening a dispute). */
export const depositToEscrow = async (ch: Channel, keys: KeyPair, ledger: Did, agreement: HashId, amount: number, role?: string) =>
  (await call(ch, keys, ledger, MT_LEDGER_ESCROW_DEPOSIT, { agreement, amount, ...(role ? { role } : {}) }, MT_LEDGER_ESCROW)) as unknown as EscrowView;

/** Report a fulfillment fact to the ledger. */
export const submitFact = async (ch: Channel, keys: KeyPair, ledger: Did, fact: Fact) =>
  (await call(ch, keys, ledger, MT_LEDGER_FACT, { fact } as unknown as Json, MT_LEDGER_ESCROW)) as unknown as EscrowView;


// ---------- pushing changes ----------
import { subscribeStream, type StreamSubscription } from './ws.ts';
import type { Envelope } from './envelope.ts';

export const MT_LEDGER_SUBSCRIBE = 'ledger.subscribe';
export const MT_LEDGER_UPDATE = 'ledger.update';

/** What changed: locking, a new fact, a payout, a refund. snapshot — the current state on subscription. */
export type EscrowChange =
  | { kind: 'snapshot' }
  | { kind: 'opened' }
  | { kind: 'fact'; fact: Fact }
  | { kind: 'payout'; role: string; to: Did; amount: number }
  | { kind: 'refund'; amount: number }
  | { kind: 'deposit'; role: string; amount: number }
  | { kind: 'deposit_returned'; role: string; amount: number }
  | { kind: 'cancelled'; role: string }
  | { kind: 'closed'; state: EscrowState; closure?: Closure };

export interface EscrowUpdate { escrow: EscrowView; change: EscrowChange }

export interface AccountUpdate { did: Did; balances: Record<string, number> }

/**
 * Subscribe to the ledger: own account and all escrows where we are a party. First come snapshots
 * (the balance and each deal, kind = "snapshot"), then every change at the moment it happens.
 */
export function watchLedger(ledgerUrl: string, keys: KeyPair, ledger: Did, on: { escrow?: (u: EscrowUpdate) => void; account?: (a: AccountUpdate) => void },
  opts: { onError?: (e: Error) => void; onClose?: () => void } = {}): StreamSubscription {
  return subscribeStream(ledgerUrl, keys, ledger, MT_LEDGER_SUBSCRIBE, null, {
    onEvent: (env: Envelope) => {
      if (env.type === MT_LEDGER_UPDATE) on.escrow?.(env.body as unknown as EscrowUpdate);
      if (env.type === MT_LEDGER_ACCOUNT) on.account?.(env.body as unknown as AccountUpdate);
    },
    ...opts,
  });
}

/** Escrow changes only. */
export const watchEscrows = (ledgerUrl: string, keys: KeyPair, ledger: Did, onUpdate: (u: EscrowUpdate) => void, opts: { onError?: (e: Error) => void; onClose?: () => void } = {}) =>
  watchLedger(ledgerUrl, keys, ledger, { escrow: onUpdate }, opts);

// ---------- deal closure certificate ----------
import { canonicalBytes } from './canonical.ts';
import { isDid, signBytes, verifyBytes } from './identity.ts';
import { concat, fromB64u, toB64u, utf8 } from './bytes.ts';

export const CLOSURE_SIG_DOMAIN = 'accord/closure/v0\n';

/**
 * The ledger's certificate of a closed deal: who held which roles, how it ended. Without prices and terms.
 * shares — the share of the maximum received by the role (in hundredths of a percent: 10000 = in full, 0 = nothing).
 */
export interface UnsignedClosure {
  v: 0;
  ledger: Did;
  agreement: HashId;
  roles: Record<string, Did>;
  state: 'settled' | 'refunded';
  disputed: boolean;
  ruled: boolean;
  settled_by_agreement: boolean;
  shares: Record<string, number>;
  closed_at: string;
}
export interface Closure extends UnsignedClosure { sig: string }

const CLOSURE_FIELDS = ['v', 'ledger', 'agreement', 'roles', 'state', 'disputed', 'ruled', 'settled_by_agreement', 'shares', 'closed_at'] as const;
const closureBytes = (c: UnsignedClosure) => concat(utf8(CLOSURE_SIG_DOMAIN), canonicalBytes(Object.fromEntries(CLOSURE_FIELDS.map(k => [k, c[k]]))));

export function signClosure(keys: KeyPair, c: Omit<UnsignedClosure, 'v' | 'ledger'>): Closure {
  const u: UnsignedClosure = { v: 0, ledger: keys.did, ...c };
  return { ...u, sig: toB64u(signBytes(keys, closureBytes(u))) };
}

/** Verification of a certificate: the ledger's signature and (if given) that the ledger is among the trusted ones. */
export function verifyClosure(raw: unknown, trustedLedgers?: Did[]): { ok: true; closure: Closure } | { ok: false; errors: string[] } {
  const c = raw as Closure;
  if (typeof raw !== 'object' || raw === null || c.v !== 0 || !isDid(c.ledger) || typeof c.agreement !== 'string' || typeof c.roles !== 'object') return { ok: false, errors: ['certificate: invalid format'] };
  for (const k of Object.keys(c)) if (![...CLOSURE_FIELDS, 'sig'].includes(k as never)) return { ok: false, errors: [`certificate: extra field ${k}`] };
  let sig: Uint8Array;
  try { sig = fromB64u(c.sig); } catch { return { ok: false, errors: ['certificate: sig'] }; }
  if (!verifyBytes(c.ledger, sig, closureBytes(c), { at: c.closed_at })) return { ok: false, errors: ['certificate: the ledger signature does not match'] };
  if (trustedLedgers && !trustedLedgers.includes(c.ledger)) return { ok: false, errors: ['certificate: the ledger is not trusted'] };
  return { ok: true, closure: c };
}

// ---------- stakes outside deals (for example, an arbiter's stake with an accreditor) ----------
export const MT_LEDGER_STAKE = 'ledger.stake';
export const MT_LEDGER_STAKE_RESOLVE = 'ledger.stake.resolve';
export const MT_LEDGER_STAKE_RECEIPT = 'ledger.stake.receipt';
export const STAKE_SIG_DOMAIN = 'accord/stake/v0\n';

/** The ledger's stake receipt: a participant has locked a stake in favor of a beneficiary. Only the beneficiary can dispose of it. */
export interface UnsignedStake { v: 0; ledger: Did; id: string; party: Did; beneficiary: Did; amount: number; currency: string; purpose: string; at: string; state: 'locked' | 'released' | 'slashed' }
export interface StakeReceipt extends UnsignedStake { sig: string }
const STAKE_FIELDS = ['v', 'ledger', 'id', 'party', 'beneficiary', 'amount', 'currency', 'purpose', 'at', 'state'] as const;
const stakeBytes = (s: UnsignedStake) => concat(utf8(STAKE_SIG_DOMAIN), canonicalBytes(Object.fromEntries(STAKE_FIELDS.map(k => [k, s[k]]))));

export function signStake(keys: KeyPair, s: Omit<UnsignedStake, 'v' | 'ledger'>): StakeReceipt {
  const u: UnsignedStake = { v: 0, ledger: keys.did, ...s };
  return { ...u, sig: toB64u(signBytes(keys, stakeBytes(u))) };
}
export function verifyStake(raw: unknown, trustedLedgers?: Did[]): { ok: true; stake: StakeReceipt } | { ok: false; errors: string[] } {
  const s = raw as StakeReceipt;
  if (typeof raw !== 'object' || raw === null || s.v !== 0 || !isDid(s.ledger) || !isDid(s.party) || !isDid(s.beneficiary)) return { ok: false, errors: ['stake receipt: format'] };
  let sig: Uint8Array;
  try { sig = fromB64u(s.sig); } catch { return { ok: false, errors: ['stake receipt: sig'] }; }
  if (!verifyBytes(s.ledger, sig, stakeBytes(s), { at: s.at })) return { ok: false, errors: ['stake receipt: the ledger signature does not match'] };
  if (trustedLedgers && !trustedLedgers.includes(s.ledger)) return { ok: false, errors: ['stake receipt: the ledger is not trusted'] };
  return { ok: true, stake: s };
}

/** Lock a stake in favor of a beneficiary. The reply is a signed stake receipt. */
export const lockStake = async (ch: Channel, keys: KeyPair, ledger: Did, input: { beneficiary: Did; amount: number; currency: string; purpose: string }) =>
  ((await call(ch, keys, ledger, MT_LEDGER_STAKE, input as unknown as Json, MT_LEDGER_STAKE_RECEIPT)) as unknown as { receipt: StakeReceipt }).receipt;

/** The beneficiary disposes of the stake: returns it to the owner or takes it. */
export const resolveStake = async (ch: Channel, keys: KeyPair, ledger: Did, id: string, action: 'release' | 'slash') =>
  ((await call(ch, keys, ledger, MT_LEDGER_STAKE_RESOLVE, { id, action }, MT_LEDGER_STAKE_RECEIPT)) as unknown as { receipt: StakeReceipt }).receipt;
