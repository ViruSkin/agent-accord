// The state of the Accord network and its deterministic transitions. ADR 0009, spec 05
// The same set of blocks gives the same state on any node: only integers,
// time is only the network clock (block time), no Date.now() and no randomness.
import { HOLDER_ROLE, shareProxyOk, shareTag, shareVoteError } from './ballot.ts';
import { MAX_HEIRS, sealFits, willErrors, type TakeInputs, type WillState, type WillTerms } from './will.ts';
import { genesisRandom, nextRandom, type Commitment, type Turn, drawKey } from './random.ts';
import {
  canonicalString, verifyAgreement, concludedLate, planErrors, MAX_PAYOUTS, type PayoutOutcome, isAssetCode, issuerRoleOf, factSigningBytes, HASH_ID_RE, type AmountSource, type Offer, type Fact,
   planTotal, verifyFact, evalCond, groupRefs, postedRefs, type PostedFact, type GroupOutcomes, payoutAmount, forfeitedRoles, amountFieldErrors, namesAmount, cosignedSumsErrors, rolesOf, isDid, isAppealTimes, hashId,
  credentialSigningBytes, disclosureDigest, fromB64u, verifyBytes, sigRotations, rotationId, parseTime, type KeyTimeline, type Anchored, meetingErrors, linkedRoleKey, auditSealedErrors, auditTagErrors, type AuditTag, type AuditSealed, type KeySet,
  type Did, type HashId, type Json, type Agreement, type EscrowPlan, type ReceivedFact, type Cond, type EscrowChange, type Credential, type Disclosure,
} from 'accord-core';
import { txErrors, txId, rateMessage, type Tx } from './tx.ts';
import { memberTreeOf, keepMemberTree, savedMembers, MemberTree } from './members.ts';
import { taxKeyCm, taxSealCm } from './taxseal.ts';
import { councilError, DECISION_MS, defaultCouncil, MAX_OPEN_DECISIONS, sameDecision, votesOf, type CouncilRules, type CouncilType, type Decision } from './council.ts';
import { TAX_KINDS, TAX_KIND_RE, appendLeaf, merklePath, GROUP_N, assetField, fieldOf, hex, isFieldHex, unhex, escrowField, memberLeaf, ZEROS, DEPTH, EPOCH_MS, type PublicInputs, type LockInputs, type ClaimInputs, type RateInputs, type MoveInputs, type MoveOutInputs, moveLeaf, taxCommitment, TAX_ROWS, type TaxRow, voteScope, voteMessage, voteCommit, hiddenVoteMessage, proxyVoteMessage, type PersonInputs, PURSE_MERGE, PURSE_MOVE, purseOwner } from './zk.ts';
import { isNoteCipher, type NoteCipher } from './notes.ts';
import { purseAct, purseErrors, purseVoteBytes, MAX_PURSE_VOTES, MAX_OPEN_MOTIONS, type PurseMotion, type PurseMove, type PurseTerms, type PurseRule, type PurseState } from './purse.ts';
import { equivocationOf, type Equivocation } from './equivocation.ts';
import { trackState, checkpoint } from './merkle.ts';

export interface Limit { burst: number; per_min: number }

/**
 * Auditors of a jurisdiction (spec 11, ADR 0023): every shielded operation carries a copy that only k of
 * them can open together, and only by warrant. The auditors' keys are here too: the wallet encrypts shares to them without extra requests.
 */
/** An auditor; url is where a person gets the tag key (spec 11 §Search by person). */
/** tax — the tax authority: sets the rates of tax in a deal for the jurisdiction's currencies (ADR 0099). */
export interface AuditMember { did: Did; name: string; keyset: KeySet; url?: string; tax?: boolean; /** a court: its revocation of a document of this jurisdiction counts like a signer's (ADR 0160) */ court?: boolean }
/**
 * A ballot (ADR 0100): organizer, question, options, deadline. tally — votes by option (visible at once); nfs — tags
 * of the passports that have already voted (a tag does not reveal the person). closed — the deadline has passed, the result is final.
 */
export interface Ballot { organizer: Did; title: string; options: string[]; opened_at: number; close_at: number; tally: number[]; nfs: Record<string, true>; closed: boolean;
  /** Votes cast by those they were given to (ADR 0166): tag → the option or, in a hidden ballot, the commitment. The owner's own vote takes the place of such a one. */
  proxied?: Record<string, number | string>;
  /** Securities vote (ADR 0166): one unit — one vote. weights — how many votes a tag has. */
  asset?: string; weights?: Record<string, number>;
  /** Votes hidden until close_at (ADR 0161): then they are revealed for reveal_ms. reveal_until — set when the revealing has begun; sealed — tag → commitment not revealed yet, left — how many. */
  hidden?: { reveal_ms: number; reveal_until: number | null; sealed: Record<string, string>; left: number };
  /** Only these passports vote (ADR 0162): the root of the tree over their leaves and how many they are. The leaves themselves are in circles while the ballot is open. */
  circle?: { root: string; size: number };
  /** Everybody votes (ADR 0163): the roll of people as it was when the ballot was opened. n — its version: from it anybody can put the roll together again. */
  roll?: { root: string; size: number; n: number } }
/** The claim a passport tells a network with which person it is about: a reputation anchor of this sphere (ADR 0163). */
export const PERSON_CLAIM = 'anchor_network';
const PERSON_ANCHOR_RE = /^anchor:network:[0-9a-f]{128}$/;
/** How long a person's secret stays: after a change the new one counts only when this time since the former one is over. */
export const PERSON_CHANGE_MS = 30 * 86_400_000;
/** A circle of voters: fewer than 3 would show who voted how; more would make the opening too heavy for a block. */
export const MIN_CIRCLE = 3, MAX_CIRCLE = 5000;
/** The longest time to reveal hidden votes. */
const MAX_REVEAL_MS = 30 * 86_400_000;
/** Rates of tax in a deal (ADR 0099, 0135): currency, the kinds and their basis points, treasury (shielded address), who set them and when. */
export interface TaxRate extends TaxRow { treasury: Did; /** What taxes are sealed for (ADR 0134). */ key: string; /** Where sellers ask for tax back (ADR 0136). */ url?: string; by: Did; at: number }
/** A jurisdiction (spec 11 §Jurisdictions): its auditors, the threshold and the currencies whose issuers are under it. */
export interface Jurisdiction { code: string; members: AuditMember[]; k: number; currencies: string[] }
export interface AuditConfig { jurisdictions: Jurisdiction[] }
/** An operation's audit copy: what the operation is, for which deal, its open commitments (cm) and the sealed content. */
/** sealed and tag are by jurisdiction: each jurisdiction's copy can be opened only by its own auditors. */
export interface AuditCopy { tx: HashId; type: string; escrow: string | null; cms: string[]; sealed: Record<string, AuditSealed>; at: number; tag: Record<string, AuditTag> }

export interface Genesis {
  v: 0;
  chain: string;
  /** Auditors; if absent, the network does not require audit copies. */
  audit?: AuditConfig;
  /** The did by which agreements name this network in the payment plan (plan.ledger). */
  ledger: Did;
  time: number;
  /** Accreditors: the network trusts them, their operations are not limited. */
  accreditors: Did[];
  /** How they decide (spec 12 §Council); if absent — more than a half, a change of the council waits for 7 days. */
  council?: CouncilRules;
  /** Initial accreditations: the first nodes, issuers, verifiers. */
  accreditations: { subject: Did; roles: string[]; until: number }[];
  params: {
    tx_ttl_ms: number;
    /** How far the block time may be ahead of the node's clock. */
    max_drift_ms: number;
    /** Operation limit: without a passport, default for a person and for an organization. A passport may set its own (the ops claim). */
    limits: { none: Limit; person: Limit; organization: Limit };
  };
}

/**
 * The network's name is bound to its genesis (spec 12 §Genesis): name.hash. Operations, votes and subscriptions carry the name, so those of a
 * network with another genesis do not fit, and a client that knows the name can check a genesis taken from any node.
 */
export function bindGenesis(g: Genesis): Genesis { return { ...g, chain: `${g.chain}.${hashId(g as unknown as Json).slice(7, 39)}` }; }
export function genesisBound(g: Genesis): boolean {
  const m = /^(.+)\.[0-9a-f]{32}$/.exec(g?.chain ?? '');
  return !!m && bindGenesis({ ...g, chain: m[1]! }).chain === g.chain;
}

export const DEFAULT_PARAMS: Genesis['params'] = {
  tx_ttl_ms: 10 * 60_000,
  max_drift_ms: 2_000,
  limits: { none: { burst: 2, per_min: 2 }, person: { burst: 10, per_min: 10 }, organization: { burst: 120, per_min: 600 } },
};

export interface Escrow {
  id: HashId;
  agreement: Agreement;
  plan: EscrowPlan;
  payer: Did;
  locked: number;
  funded_at: number;
  facts: ReceivedFact[];
  paid: Record<string, { amount: number; at: number }>;
  cancelled: Record<string, number>;
  deposits: { role: string; party: Did; amount: number; at: number; returned: number | null }[];
  refunded: number;
  state: 'locked' | 'settled' | 'refunded';
  /** Closure certificate: roles and outcome without prices (section 07). It is confirmed by a network block. */
  closure: Json | null;
}

/** The open part of a shielded escrow's plan: conditions and roles, without amounts. The amounts are in the lines (hashes). */
export interface PlanPublic {
  payer: string;
  payouts: { to: string; release: Cond; cancel?: Cond; amount_from?: AmountSource | AmountSource[];
    /** The payout is subject to tax in the deal (ADR 0099): the recipient claims it with the claimtax circuit — the tax goes to the treasury.
     * The hash of what it is for (ADR 0135, taxTermsCm): the sides know the kinds, the network does not. */
    tax?: string;
    /** The payout is backed by this role's deposit (insurance premium — the shop, indemnity — the insurer). */
    from_deposit?: string;
    /** The payout is backed by any party's deposit (the arbiter's fee — whoever opened the dispute). */
    from_deposits?: boolean;
    /**
     * Line move (ADR 0094): after the fact `fact` by the role `by`, the line's payer MAY move it (in whole or in part) into
     * a deal from `data.moves` of that fact — `[{ escrow, terms }]`, where terms = hashId({ plan, keys }) of the destination deal.
     */
    move?: { fact: string; by: string;
      /**
       * Hidden move (ADR 0095): the fact names the destination only by a hash — `data.moves: [{ commit }]`,
       * commit = moveCommit(deal, terms, salt); the payout's lines leave the deal at once as leaves of the note tree, and the payer
       * moves them on within `within` ms without naming the source deal; if not moved, the payer takes them back.
       */
      hidden?: { within: number };
      /**
       * Spending by power of attorney (ADR 0097): the move is made not by the payer but by the line's recipient (`shield.escrow.spend`,
       * the spend circuit). The money stays the payer's: the destination lines and the remainder are theirs, a refund comes to them.
       */
      delegate?: boolean };
    /**
     * Pooled deal (ADR 0094): the payout is backed by lines moved from other deals by any payer (by a fact
     * of the source deal); on payout all its lines go to the recipient, on cancellation all go back to their own payers.
     */
    pool?: boolean }[];
  refund_all: Cond;
  /** The ruling field with the list of roles whose deposit goes towards the payout (the losing party pays the arbiter). */
  forfeit_from?: AmountSource;
  dispute_event?: string;
  settlement_event?: string;
  /**
   * A role filled by lot only when a dispute is raised (spec 12 §Drawing a role, ADR 0122): keys — the deal keys of the candidates. Until
   * then nobody holds the role; its key in `keys` is only a seat, known to all the parties, and signs nothing.
   */
  /** appeal — a ruling of the drawn one waits this long for an appeal (spec 12 §Appeal, ADR 0164). */
  draw?: { role: string; keys: Did[]; appeal?: { ms: number; judge_ms: number } };
}
export type LineState = 'locked' | 'released' | 'refundable' | 'claimed';
/** opening — the line's opening encrypted for the recipient (who is not named); it is carried by the lock or deposit operation. */
/** pay — the recipient's payout note when the line was claimed as a payout (mode 0): with it the recipient proves their turnover (spec 11 §Turnover report). */
/** copy — the line's opening for one more reader: the payer when the line was not created by them (ADR 0097), whoever arranged the deal when the money goes to somebody else (ADR 0147). */
/**
 * A note of the pool. seen — its amount under a mask, if somebody else has made it for its owner: out of a purse (nf — the notes spent), from
 * a deal's line (line — its hash, side 1 — the payout, 2 — the rest; escrow and payout — where the line was). With it the owner computes the note without the encrypted part.
 */
export interface PoolOutput { index: number; cm: string; note: NoteCipher | null; seen?: { v: string; nf: [string, string] } | { v: string; line: string; side: 1 | 2; escrow: string; payout: number }
  /** Tax withheld in a deal: the sealing for the treasury (ADR 0134). */ | { v: string; line: string; tax: string } }
export interface PLine { payout: number; funder: string; cm: string; state: LineState; src_cm: string; at: number | null; mode: 0 | 1 | null; opening: NoteCipher | null; pay: string | null; copy?: NoteCipher | null;
  /** The rate table a taxable payout was claimed by (ADR 0136). */ tax_cm?: string; /** The fee for the appeal (ADR 0164): for the second drawn one. */ appeal?: true }
/** Shielded escrow: the network sees the conditions, the roles' one-time keys, line hashes and facts; it does not see amounts or people. */
export interface PEscrow {
  id: string;
  plan: PlanPublic;
  /** The roles' one-time keys in this deal — not the participants' dids. */
  keys: Record<string, Did>;
  funded_at: number;
  facts: ReceivedFact[];
  /** The payer's lines and the deposits' lines. A line's remainder and refund go to whoever put it in. */
  lines: PLine[];
  /** Deposits: the role, the open lower bound of the amount and the hidden condition the deposit meets (for the deposited condition). */
  deposits: { role: string; amount: number; at: number; cond?: string; /** covers the fee of the drawn role: an appeal costs no less (ADR 0164) */ fee?: true }[];
  /** The hidden condition of the payer's lock (non-zero): it gives the deal its weight in a group by amount. */
  lock_cond?: string;
  /** How each payout of the plan ended. */
  done: Record<string, 'released' | 'cancelled' | 'refunded' | 'moved'>;
  state: 'locked' | 'closed';
  closure: Json | null;
  /** How many operations the role keys have already made in this deal. */
  ops: number;
  /** The role of plan.draw: asked for by a dispute, to be drawn in the next block; then the key it went to. */
  drawing?: true;
  drawn?: Did;
  /** A ruling waits for an appeal, or the appeal is being judged (ADR 0164): the deal stands still. at — the ruling, until — the end of the wait, by — who has appealed. */
  standing?: { at: number; until: number; by?: string };
  /** The ruling has been appealed: the key of the one who made it, the ruling itself, how it ended (null — not yet, `ruled` — another ruling took its place, `lapsed` — the first one stands). */
  appeal?: { key: Did; ruling: ReceivedFact; outcome: 'ruled' | 'lapsed' | null };
}
/** The key that acts for a role: of a role filled by lot — the drawn one, and nobody before that. */
export const roleKeyOf = (e: Pick<PEscrow, 'plan' | 'keys' | 'drawn'>, role: string): Did | undefined => e.plan.draw?.role === role ? e.drawn : Object.hasOwn(e.keys, role) ? e.keys[role] : undefined;
/** The keys that may act in the deal now: role → key. */
export const activeKeys = (e: Pick<PEscrow, 'plan' | 'keys' | 'drawn'>): Record<string, Did> =>
  Object.fromEntries(Object.keys(e.keys).flatMap(r => { const k = roleKeyOf(e, r); return k ? [[r, k]] : []; }));
export const MAX_CANDIDATES = 16;
const STANDS = 'the ruling can still be appealed or the appeal is being judged: the deal stands still';

/** The operation allowance of the one-time keys of one shielded deal: facts, deposits, claiming lines. */
export const PESCROW_OPS = 32;
const NO_LINE = 99;
/** Leaves in the note tree; an operation that does not fit is refused. */
export const POOL_MAX = 2 ** DEPTH;
const funderOf = (plan: PlanPublic, i: number): string => { const po = plan.payouts[i]!; return po.from_deposit ?? (po.from_deposits || po.pool ? '*' : plan.payer); };

export interface Stake { id: string; party: Did; beneficiary: Did; amount: number; currency: string; purpose: string; at: number; state: 'locked' | 'released' | 'slashed';
  /** Who decides about the stake and how (spec 12 §Judged stake, ADR 0165). Without it the beneficiary alone does. */ terms?: StakeTerms;
  /** The return has been asked for: it happens at this time, if there is no open accusation then. */ leaving?: number;
  /** The open accusation. */ accused?: Accusation;
  /** What has been taken in all, and how the last accusation ended. */ taken?: number; last?: { id: string; outcome: 'taken' | 'dismissed' | 'lapsed'; at: number };
  /** What the owner owes to many people under this stake (spec 12 §Reserve behind promises, ADR 0169): the root of the sum tree, the sum, when it was stated. */ promised?: { root: string; total: number; at: number } }
/** judges — whose votes take the stake; need — how many of them, more than a half; answer_ms — for the answer of the accused, decide_ms — then for the votes, hold_ms — from asking for the return to the return. */
export interface StakeTerms { judges: Did[]; need: number; answer_ms: number; decide_ms: number; hold_ms: number;
  /** The stake is a reserve behind promises: at least min_bp of their sum in basis points, a new statement at least every every_ms. */ backs?: { min_bp: number; every_ms: number } }
/** id — the operation of the accusation; to — who has suffered: the money goes there. */
export interface Accusation { id: string; by: Did; amount: number; to: Did; reason: string; at: number; answer_until: number; decide_until: number; answer?: string; votes: Record<Did, boolean> }
export const MAX_JUDGES = 16, MAX_STAKE_MS = 366 * 86_400_000, MAX_REASON = 2000;
/** What is wrong with the terms of a stake; null — nothing. */
export function stakeTermsError(x: unknown, party: Did, beneficiary: Did): string | null {
  const t = x as StakeTerms | null;
  if (!t || typeof t !== 'object' || Object.keys(t).filter(k => k !== 'backs').sort().join() !== 'answer_ms,decide_ms,hold_ms,judges,need') return 'terms: { judges, need, answer_ms, decide_ms, hold_ms, backs? }';
  if (!Array.isArray(t.judges) || !t.judges.length || t.judges.length > MAX_JUDGES || !t.judges.every(isDid) || new Set(t.judges).size !== t.judges.length) return `terms.judges: from 1 to ${MAX_JUDGES} different participants`;
  if (t.judges.includes(party) || t.judges.includes(beneficiary)) return 'terms.judges: neither the owner of the stake nor its beneficiary can judge';
  if (!Number.isSafeInteger(t.need) || t.need * 2 <= t.judges.length || t.need > t.judges.length) return 'terms.need: more than a half of the judges';
  if (![t.answer_ms, t.decide_ms, t.hold_ms].every(n => Number.isSafeInteger(n) && n > 0 && n <= MAX_STAKE_MS)) return 'terms: the times are from 1 ms to 366 days';
  if (t.backs !== undefined) {
    const k = t.backs as StakeTerms['backs'] | null;
    if (!k || typeof k !== 'object' || Object.keys(k).sort().join() !== 'every_ms,min_bp' || !Number.isSafeInteger(k.min_bp) || k.min_bp < 1 || k.min_bp > 10_000 || !Number.isSafeInteger(k.every_ms) || k.every_ms < 1 || k.every_ms > MAX_STAKE_MS) return 'terms.backs: { min_bp: from 1 to 10000, every_ms: up to 366 days }';
  }
  return null;
}

export interface State {
  chain: string;
  /** Participants' key rotations known to the network: did → each rotation in order: its id, the time of the block that recorded it, whether the previous secrets are stolen (spec 12 §Key rotation). */
  key_rotations?: Record<Did, Anchored[]>;
  /** The network's random number after the last block (spec 12 §Random number) and the validators' commitments it is made of. */
  random: HashId;
  turns?: Record<Did, Commitment>;
  audit?: AuditConfig | null;
  /** Audit copies of shielded operations: operation id → copy. */
  audits?: Record<string, AuditCopy>;
  ledger: Did;
  height: number;
  time: number;
  last: HashId | null;
  params: Genesis['params'];
  accreditors: Did[];
  council: CouncilRules;
  /** Decisions of the council that gather votes or wait to be in force (ADR 0177). */
  decisions?: Record<string, Decision>;
  /** by — the accreditors that decided it; null — from genesis. */
  accreditations: Record<string, { roles: string[]; until: number; by: Did[] | null }>;
  /** The passport bound to an account: the operation limit is counted by it. */
  passports: Record<string, { key: string; issuer: Did; kind: string; limit: Limit; expires: number }>;
  revoked: Record<string, true>;
  /** The operation allowance, in thousandths of an operation. The key is a passport, or an account without a passport. */
  buckets: Record<string, { milli: number; at: number }>;
  /** Accepted operations until their term ends: a repeat is rejected. */
  seen: Record<string, number>;
  balances: Record<string, Record<string, number>>;
  /** An issuer's position in a currency: issued minus redeemed at it (adjusted for clearing). */
  issuers: Record<string, Record<string, { position: number; issued: number; redeemed: number }>>;
  reserves: Record<string, Record<string, { amount: number; until: number; by: Did; at: number }>>;
  /** Redemption: from a shielded wallet the holder is not named — they present claim to the issuer outside the network. */
  redemptions: Record<string, { holder: Did | null; claim: string | null; issuer: Did; currency: string; amount: number; at: number; paid_at: number | null }>;
  escrows: Record<string, Escrow>;
  stakes: Record<string, Stake>;
  /** Proven equivocations of validators: "validator:height:round:step" → when and who proved it (spec 12 §Equivocation). */
  equivocations?: Record<string, { validator: Did; height: number; round: number; kind: string; at: number; by: Did; slashed: number }>;
  /** Shielded wallets: the note tree (only the frontier is stored), known roots, nullifiers. */
  pescrows: Record<string, PEscrow>;
  /**
   * Threshold groups (spec 12 §Groups, ADR 0088): the organizer (one-time key owner) opens a group and admits to it
   * shielded deals whose plan refers to it; at decide_at the network counts the deals admitted and not refunded:
   * at least min — reached, otherwise failed. The field appears with the first group.
   */
  groups?: Record<string, Group>;
  /** Joint purses (spec 12 §Joint purse, ADR 0127): id → members' keys, spending rules. The money is notes nobody but the purse can spend. */
  purses?: Record<string, PurseState>;
  /** Motions of the members' assemblies (ADR 0130). */
  motions?: Record<string, PurseMotion>;
  /** Wills (spec 12 §Will, ADR 0133): id → terms; the owner and the heirs are not named. will_notes: a note's nullifier → which heirs have taken their share, as bits. */
  wills?: Record<string, WillState>;
  will_notes?: Record<string, number>;
  /** Common facts (spec 12 §Common facts, ADR 0112): who posted → topic → values. Posted once, never changed. */
  posted?: Record<string, Record<string, PostedFact>>;
  /** The list of participants with a passport for the anonymous limit: a tree of leaves H(H(secret), quota). */
  /**
   * All leaves are stored: when a passport is revoked or expires, its leaf is zeroed, the root is recomputed,
   * and only the new root remains valid — old proofs no longer pass.
   */
  /** roots: valid roots → the minute when the root was last current (older than the previous minute — forgotten). */
  members: { leaves: string[]; root: string; roots: Record<string, number> };
  /**
   * Hidden review tickets (spec 07 §Hidden review, ADR 0064): each participant has its own tree of leaves H(H(secret), 0),
   * a leaf is added by a party to a closed deal with it. The fields appear with the first ticket.
   * ticket_trees: participant → { size, root }; ticket_leaves: participant → number → leaf;
   * ticket_roots: participant → root → time (all former roots: the tree only grows); ticketed: "deal role" → time.
   */
  ticket_trees?: Record<string, { size: number; root: string }>;
  ticket_leaves?: Record<string, Record<string, string>>;
  ticket_roots?: Record<string, Record<string, number>>;
  ticketed?: Record<string, number>;
  /**
   * Handover of an issuer's position to a successor (spec 12 §Issuers' money, ADR 0068): a decision by the network's accreditor,
   * carried out with the successor's consent. Id of the decision operation → decision.
   */
  successions?: Record<string, { issuer: Did; successor: Did; currency: string; amount: number; by: Did[]; at: number; done_at: number | null }>;
  /** Passports enrolled in the list (one passport — one leaf): the leaf number and the passport's expiry. */
  enrolled: Record<string, { index: number; expires: number; /** the person on the roll */ person?: string }>;
  /** The roll of people (ADR 0163): a tree of leaves H(H(secret), 0), one for a person however many passports they have. n grows with every change. */
  people?: { leaves: string[]; root: string; roots: Record<string, number>; n: number };
  /** The person's anchor → the passport they are on the roll by (null — it is no longer valid), the hash of the secret, since when it counts, the leaf (null — not on the roll now). */
  persons?: Record<string, { key: string | null; hash: string; since: number; index: number | null }>;
  /** Leaves that left the roll while a ballot for everybody was open: number → the leaf and the version of the roll without it. */
  roll_gone?: Record<string, { leaf: string; n: number }>;
  /** Operation tags by minute: a repeat means the limit is exceeded. */
  rate: Record<string, Record<string, true>>;
  /** Uses of holder documents (ADR 0014): tag → when and by whom it was used. The network knows neither the document nor the holder. */
  uses: Record<string, { at: number; by: Did }>;
  /** Transferable documents (ADR 0016): tag → current holder (one-time key), how many transfers there have been and are allowed. */
  holdings?: Record<string, { holder: Did; hops: number; max: number; issuer: Did; at: number }>;
  /** Document revocations (ADR 0039): status tag → who revoked it → when. Only a revocation by a signer of the document counts — whoever has the document checks that. */
  doc_revoked?: Record<string, Record<string, number>>;
  /** Tax in deal (ADR 0099): the jurisdictions' rates by currency — a table whose hash is a public input of the claimtax circuit. */
  tax?: { rates: TaxRate[] };
  /** Secret ballot (ADR 0100): ballots by id — options, deadline, result and the tags of passports that have voted. */
  ballots?: Record<string, Ballot>;
  /** Circles of voters of open ballots: ballot → the leaves of their passports, in the order of the circle's tree. */
  circles?: Record<string, string[]>;
  /** Hidden move (ADR 0095): line → the number of its leaf in the note tree, deadline, destination (commit). */
  hidden_lines?: Record<string, { commit: string; until: number; pool_index: number }>;
  pool: { size: number; frontier: string[]; root: string; roots: Record<string, true>; nullifiers: Record<string, true>;
    /** How much money is in shielded wallets by currency: entry and exit are open, so the amount is known (like a turnstile). */
    supply: Record<string, number> };
}

/** An event for subscribers: whom it concerns (to) and what happened. */
export type ChainEvent =
  | { kind: 'tx'; id: HashId; from: Did; type: string; ok: boolean; error: string | null; to: Did[]; all?: true }
  | { kind: 'member'; index: number; leaf: string; to: Did[]; all: true }
  | { kind: 'account'; to: Did[] }
  | { kind: 'escrow'; id: HashId; change: EscrowChange; to: Did[] }
  | { kind: 'redemption'; id: string; state: 'pending' | 'paid'; to: Did[] }
  /** A decision of the council — to everyone: who has voted, when it is in force (ADR 0177). */
  | { kind: 'council'; id: string; type: CouncilType; state: 'open' | 'waiting' | 'done' | 'rejected'; votes: Did[]; at: number | null; to: Did[]; all: true }
  | { kind: 'succession'; id: string; state: 'proposed' | 'done'; to: Did[] }
  | { kind: 'stake'; id: string; state: Stake['state']; to: Did[] }
  /** New notes and nullifiers — to all subscribers: a wallet recognizes its own notes. */
  /** Events of shielded deals — to all subscribers: they hold only one-time keys and hashes, no amounts or people. */
  | { kind: 'pescrow'; id: string; change: Record<string, Json>; to: Did[]; all: true }
  | { kind: 'pool'; outputs: PoolOutput[]; nullifiers: string[]; to: Did[]; all: true }
  /** The participant's key rotations as recorded by the network — to everyone: from now on its previous set is not accepted. */
  | { kind: 'keys'; did: Did; rotations: Anchored[]; to: Did[]; all: true }
  /** A document revocation — to all subscribers: the event holds only the tag (only someone who has the document recognizes it) and who revoked it. */
  | { kind: 'document'; tag: string; state: 'revoked'; by: Did; to: Did[]; all: true }
  /** To everyone: the result of a ballot (closed, ADR 0100) or that hidden votes are to be revealed now (reveal). unrevealed — votes whose choice is not known. */
  | { kind: 'ballot'; ballot: string; state: 'reveal' | 'closed'; title: string; options: string[]; tally: number[]; unrevealed: number; to: Did[]; all: true }
  /** A joint purse was opened, changed or spent from: by whose votes, under which rule, into which deal. The members recognize it. */
  | { kind: 'motion'; motion: string; purse: string; state: PurseMotion['state']; yes: number; no: number; to: Did[]; all: true }
  | { kind: 'purse'; purse: string; change: 'opened' | 'changed' | 'spent'; by: Did[]; rule: number | null; escrow: string | null; cms: string[]; to: Did[]; all: true }
  /** A will was set, is about to open, is open, or its letters may be read — to everyone: the heirs recognize themselves (ADR 0133). */
  | { kind: 'will'; will: string; state: WillState['state'] | 'handed'; at: number | null; to: Did[]; all: true }
  /** A common fact — to everyone (ADR 0112). */
  | { kind: 'posted'; by: Did; topic: string; values: Record<string, number>; to: Did[]; all: true };

export class TxError extends Error { constructor(readonly code: string, msg: string) { super(msg); } }
const fail = (code: string, msg: string): never => { throw new TxError(code, msg); };

export function genesisState(g: Genesis): State {
  const council = g.council ?? defaultCouncil(g.accreditors.length), wrong = councilError({ accreditors: g.accreditors, ...council });
  if (wrong) throw new Error(`genesis: ${wrong}`);
  const accreditations: State['accreditations'] = {};
  for (const a of g.accreditations) accreditations[a.subject] = { roles: [...a.roles].sort(), until: a.until, by: null };
  return { chain: g.chain, audit: g.audit ?? null, audits: {}, ledger: g.ledger, height: 0, time: g.time, last: null, random: genesisRandom(g.chain), params: g.params, accreditors: [...g.accreditors], council: { k: council.k, wait_ms: council.wait_ms },
    accreditations, passports: {}, revoked: {}, buckets: {}, seen: {}, balances: {}, issuers: {}, reserves: {}, redemptions: {}, escrows: {}, stakes: {}, equivocations: {}, pescrows: {},
    members: { leaves: [], root: hex(ZEROS[DEPTH]!), roots: { [hex(ZEROS[DEPTH]!)]: 0 } }, enrolled: {}, rate: {}, uses: {},
    pool: { size: 0, frontier: ZEROS.slice(0, DEPTH).map(hex), root: hex(ZEROS[DEPTH]!), roots: { [hex(ZEROS[DEPTH]!)]: true }, nullifiers: {}, supply: {} } };
}

/** The state root (spec 12 §State root): a sparse Merkle tree over the state leaves. */
export { stateRoot as stateHash } from './merkle.ts';

/**
 * A participant's key rotations as the network state has them: which rotation, the time of the block that recorded it, whether the
 * previous secrets were declared stolen. All checks inside the machine take the history from here, so all nodes decide alike.
 */
export function keyHistoryOf(s: Pick<State, 'key_rotations'>, did: Did): KeyTimeline {
  const t = s.key_rotations?.[did] ?? [];
  return { ids: t.map(r => r.id), supersededAt: n => t[n]?.time ?? null, leaked: n => t[n]?.leaked ?? false };
}

/** The leaves of the roll of people, now or in a former version while a ballot with it is open. */
export function rollAt(s: Pick<State, 'people' | 'roll_gone'>, was?: { size: number; n: number }): string[] {
  const now = s.people?.leaves ?? [];
  return was ? now.slice(0, was.size).map((x, i) => { const g = s.roll_gone?.[String(i)]; return g && g.n > was.n ? g.leaf : x; }) : [...now];
}

export const hasRole = (s: State, did: string, role: string, at = s.time): boolean => {
  const a = s.accreditations[did];
  return !!a && a.until > at && a.roles.includes(role);
};

/** The nodes that confirm blocks: those accredited with the validator role, sorted by did. */
export const validatorsOf = (s: State): Did[] => Object.keys(s.accreditations).filter(d => hasRole(s, d, 'validator')).sort() as Did[];

const posInt = (n: unknown, what: string): number => (Number.isSafeInteger(n) && (n as number) > 0 ? n as number : fail('bad_request', `${what}: integer > 0`));
/** Asset code: an ISO 4217 currency or the ISIN of a security (spec 12 §Securities, ADR 0091). */
const cur = (c: unknown): string => (isAssetCode(c) ? c : fail('bad_request', 'currency: an ISO 4217 code or an ISIN'));
/** Whether did issues asset c: money — an accredited issuer, securities — an accredited depository. */
const issuesAsset = (s: State, did: string, c: string, at: number) => hasRole(s, did, issuerRoleOf(c), at);

/**
 * State transitions. The object lives while one block is applied: it collects events for subscribers.
 * A failed operation changes nothing except the limit spent: its writes are rolled back.
 */
/** Key rotations of one participant the network keeps: each signature carries them all. */
export const MAX_ROTATIONS = 64;
/** How long tags made with an auditor's former key set are accepted after its rotation (spec 11 §Search by person). */
export const TAG_GRACE_MS = 10 * 60_000;
/** The result of an anonymous operation and of operations of shielded deals (signed by one-time keys) goes to everyone. */
export const resultForAll = (tx: Tx): boolean => !!(tx.body as { rl?: unknown } | null)?.rl || (tx.type === 'keys.rotate' && !!(tx.body as { escrow?: unknown } | null)?.escrow)
  || (typeof tx.type === 'string' && (tx.type.startsWith('shield.escrow.') || tx.type === 'shield.move.out' || tx.type === 'review.ticket' || tx.type.startsWith('group.') || tx.type.startsWith('will.') || tx.type === 'vote.cast' || tx.type === 'vote.reveal'));

export class Machine {
  readonly events: ChainEvent[] = [];
  /**
   * proofOk — whether the operation's proof has been checked (the check is asynchronous, the node does it in advance,
   * before executing the block). Without a checker, shielded operations are rejected.
   */
  /** The state with writes tracked: the root is then recomputed only over the touched leaves (spec 12 §State root). */
  readonly s: State;
  constructor(private readonly raw: State, readonly time: number, private proofOk: (id: HashId) => boolean = () => false) { this.s = trackState(raw); }
  /** Write a leaf of the anonymous limit list: only its branch is recomputed (members.ts). */
  private setMember(index: number, leaf: string) {
    const m = this.s.members;
    const t = memberTreeOf(this.raw, m).set(index, unhex(leaf));
    if (index === m.leaves.length) m.leaves.push(leaf); else m.leaves[index] = leaf;
    m.root = hex(t.root);
    keepMemberTree(this.raw, t);
  }
  /** Write a leaf of the roll of people. Former roots stay valid for this minute and the next one unless somebody has left. */
  private setPerson(index: number, leaf: string) {
    this.s.people ??= { leaves: [], root: hex(ZEROS[DEPTH]!), roots: {}, n: 0 };
    const p = this.s.people, ep = Math.floor(this.time / EPOCH_MS), left = leaf === hex(0n);
    p.n++;
    if (left && Object.values(this.s.ballots ?? {}).some(b => b.roll && !b.closed)) (this.s.roll_gone ??= {})[String(index)] = { leaf: p.leaves[index]!, n: p.n };
    const t = memberTreeOf(this.raw, p, 'people').set(index, unhex(leaf)), was = p.root;
    if (index === p.leaves.length) p.leaves.push(leaf); else p.leaves[index] = leaf;
    p.root = hex(t.root);
    if (left) p.roots = { [p.root]: ep }; else { p.roots[was] = ep; p.roots[p.root] = ep; }
    keepMemberTree(this.raw, t, 'people');
  }
  /** Put a person on the roll when their secret counts; a passport that is no longer valid does not. */
  private seatPerson(anchor: string) {
    const p = this.s.persons![anchor]!;
    if (p.index !== null || p.key === null || p.since > this.time || !hasRole(this.s, p.key.slice(0, p.key.indexOf('#')), 'people', this.time)) return;
    p.index = this.s.people?.leaves.length ?? 0;
    this.setPerson(p.index, hex(memberLeaf(unhex(p.hash), 0)));
  }

  private emit(e: ChainEvent) { this.events.push(e); }
  /** Key histories for every check of a signature here: never the memory of the process. */
  private readonly hist = { historyOf: (did: Did): KeyTimeline => keyHistoryOf(this.s, did) };

  // ---------- money ----------
  bal(did: string, c: string) { return this.s.balances[did]?.[c] ?? 0; }
  private move(from: string | null, to: string | null, amount: number, c: string) {
    if (!Number.isSafeInteger(amount) || amount < 0) fail('bad_request', 'amount: integer ≥ 0');
    if (amount === 0) return;
    if (from) {
      const have = this.bal(from, c);
      if (have < amount) fail('insufficient_funds', `insufficient funds: have ${have}, need ${amount} ${c}`);
      const b = (this.s.balances[from] ??= {}); b[c] = have - amount;
      if (b[c] === 0) delete b[c];
    }
    if (to) { const b = (this.s.balances[to] ??= {}); b[c] = (b[c] ?? 0) + amount; }
    const who = [from, to].filter((x): x is string => !!x) as Did[];
    if (who.length) this.emit({ kind: 'account', to: who });
  }

  // ---------- operation limit ----------
  limitOf(did: Did): { key: string; limit: Limit } | null {
    if (this.s.accreditors.includes(did)) return null;                 // an accreditor has no limit
    const p = this.s.passports[did];
    // a passport gives a limit while its verifier is accredited: once the accreditation is removed, its passports no longer count
    if (p && p.expires > this.time && !this.s.revoked[p.key] && hasRole(this.s, p.issuer, 'verifier', this.time)) return { key: p.key, limit: p.limit };
    // an accredited organization (node, issuer, verifier) has been checked by an accreditor — the organization limit
    const a = this.s.accreditations[did];
    if (a && a.until > this.time) return { key: did, limit: this.s.params.limits.organization };
    // a jurisdiction's auditor from genesis (court, tax authority) — the organization limit
    if (this.s.audit?.jurisdictions.some(j => j.members.some(m => m.did === did))) return { key: did, limit: this.s.params.limits.organization };
    return { key: did, limit: this.s.params.limits.none };
  }
  /** Spend one operation from the allowance. The allowance refills evenly; it is counted at the moment of the operation. */
  charge(did: Did, dry = false): boolean {
    const l = this.limitOf(did);
    if (!l) return true;
    const cap = l.limit.burst * 1000;
    const b = this.s.buckets[l.key] ?? { milli: cap, at: this.time };
    const refill = Math.floor(Math.max(0, this.time - b.at) * l.limit.per_min * 1000 / 60_000);
    const milli = Math.min(cap, b.milli + refill);
    if (milli < 1000) return false;
    if (!dry) this.s.buckets[l.key] = { milli: milli - 1000, at: this.time };
    return true;
  }

  /**
   * A role key of a shielded deal spends that deal's allowance, not the key's limit: one-time keys have no
   * passport, and a deal needs several facts and claims. true — the operation is paid for by the deal's allowance.
   */
  private chargeDeal(tx: Tx, id: HashId, dry: boolean): boolean {
    // admitting a deal to a group and proving the amount (the organizer, with their own key): from the allowance of the deal being admitted
    // (for a proof — the first of its deals)
    if (tx.type === 'group.join' || tx.type === 'group.sum') {
      const raw = tx.body as { group?: unknown; escrow?: unknown; members?: unknown } | null;
      const b = { group: raw?.group, escrow: tx.type === 'group.sum' ? (Array.isArray(raw?.members) ? raw!.members[0] : undefined) : raw?.escrow };
      const g = typeof b?.group === 'string' ? this.s.groups?.[b.group] : undefined;
      const e = typeof b?.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
      if (!g || !e || g.owner !== tx.from || !planGroups(e.plan).includes(b!.group as string) || e.ops >= PESCROW_OPS) return false;
      if (!dry) e.ops++;
      return true;
    }
    // a line move is an operation of the source deal (its payer proves the right with the move circuit)
    if (tx.type === 'shield.escrow.move') {
      const b = tx.body as { from?: { escrow?: unknown }; inputs?: MoveInputs } | null, src = b?.from?.escrow;
      const e = typeof src === 'string' ? this.s.pescrows[src] : undefined;
      // only whoever has proven the right to a line of this very deal spends its allowance
      if (!e || e.ops >= PESCROW_OPS || !isFieldHex(b?.inputs?.src_escrow) || unhex(b!.inputs!.src_escrow) !== escrowField(e.id) || !this.proofOk(id)) return false;
      if (!dry) e.ops++;
      return true;
    }
    // a hidden move is an operation of the destination deal, if it is already open (the network does not know the source)
    if (tx.type === 'shield.move.out') {
      const b = tx.body as { escrow?: unknown; inputs?: MoveOutInputs } | null, d = b?.escrow, p = b?.inputs;
      const e = typeof d === 'string' ? this.s.pescrows[d] : undefined;
      // only a proven move into this very deal, not made before
      if (!e || e.ops >= PESCROW_OPS || !isFieldHex(p?.escrow) || unhex(p!.escrow) !== escrowField(e.id) || !isFieldHex(p?.terms)
        || unhex(p!.terms) !== escrowField(hashId({ plan: e.plan, keys: e.keys } as unknown as Json)) || !isFieldHex(p?.nf) || this.s.pool.nullifiers[p!.nf] || !this.proofOk(id)) return false;
      if (!dry) e.ops++;
      return true;
    }
    // a role key is replaced (a staff member was removed): only the owner of the next secret can do it, so it goes even when the allowance has been used up
    if (tx.type === 'keys.rotate') {
      const d = (tx.body as { escrow?: unknown } | null)?.escrow, e = typeof d === 'string' ? this.s.pescrows[d] : undefined;
      return !!e && Object.values(activeKeys(e)).includes(tx.from) && (sigRotations(fromB64u(tx.sig)) ?? []).length > (this.s.key_rotations?.[tx.from] ?? []).length;
    }
    if (tx.type !== 'shield.escrow.fact' && tx.type !== 'shield.escrow.claim' && tx.type !== 'shield.escrow.deposit' && tx.type !== 'review.ticket') return false;
    const b = tx.body as { escrow?: unknown; fact?: { agreement?: unknown } } | null;
    const deal = tx.type === 'shield.escrow.fact' ? b?.fact?.agreement : b?.escrow;
    const e = typeof deal === 'string' ? this.s.pescrows[deal] : undefined;
    if (!e || !(Object.values(activeKeys(e)).includes(tx.from) || (e.appeal?.key === tx.from && tx.type === 'shield.escrow.claim')) || e.ops >= PESCROW_OPS) return false;
    if (!dry) e.ops++;
    return true;
  }

  /**
   * Anonymous limit: a proof that "my passport is in the list, this is my k-th operation in this minute, k < limit".
   * A repeated tag means the limit is used up. null — the operation is paid for.
   */
  private chargeAnon(tx: Tx, id: HashId, dry: boolean): string | null {
    const rl = (tx.body as { rl?: { proof?: unknown; inputs?: RateInputs } }).rl!;
    const p = rl.inputs as RateInputs;
    if (typeof rl.proof !== 'string' || !p || !isFieldHex(p.root) || !isFieldHex(p.nf) || !isFieldHex(p.msg) || !Number.isSafeInteger(p.epoch)) return 'rl: { proof, inputs }';
    const epoch = Math.floor(this.time / EPOCH_MS);
    if (p.epoch !== epoch && p.epoch !== epoch - 1) return 'rl: the proof is not for this minute';
    if (!Object.hasOwn(this.s.members.roots, p.root)) return 'rl: unknown list of participants';
    if (unhex(p.msg) !== fieldOf(rateMessage(tx))) return 'rl: the proof is for another operation';
    if (!this.proofOk(id)) return 'rl: the proof does not verify';
    if (this.s.rate[String(p.epoch)]?.[p.nf]) return 'rate_limited';
    if (!dry) (this.s.rate[String(p.epoch)] ??= {})[p.nf] = true;
    return null;
  }

  /** Remove a passport from the anonymous list: the leaf is zero, the root is recomputed, the former roots are invalid. */
  private dropMember(key: string) {
    const en = this.s.enrolled[key];
    const m = this.s.members;
    if (!en || m.leaves[en.index] === hex(0n)) return;
    const p = en.person === undefined ? undefined : this.s.persons?.[en.person];
    if (p && p.key === key) { if (p.index !== null) this.setPerson(p.index, hex(0n)); p.index = null; p.key = null; }
    this.setMember(en.index, hex(0n));
    m.roots = { [m.root]: Math.floor(this.time / EPOCH_MS) };
    this.emit({ kind: 'member', index: en.index, leaf: hex(0n), to: [], all: true });
  }

  /** Check the holder's passport: signature, the verifier's accreditation, expiry, revocation; the limit from the ops claim. */
  private passportOf(from: Did, b: Record<string, unknown>): { key: string; issuer: Did; kind: string; limit: Limit; expires: number } {
    const c = b.credential as Credential, ds = (b.disclosures ?? []) as Disclosure[];
    if (!c || typeof c !== 'object' || !Array.isArray(ds)) fail('bad_request', '{ credential, disclosures }');
    let sig: Uint8Array = new Uint8Array();
    try { sig = fromB64u(c.sig); } catch { fail('bad_request', 'passport: sig'); }
    // the signature is by the verifier's key set in force at the time of issue (spec 01 §Signatures by a former set)
    if (typeof c.issued_at !== 'string' || !verifyBytes(c.issuer, sig, credentialSigningBytes(c), { at: c.issued_at, history: keyHistoryOf(this.s, c.issuer) })) fail('bad_request', 'passport: the signature does not match');
    if (c.subject !== from) fail('forbidden', 'a passport can be presented only by its holder');
    if (!hasRole(this.s, c.issuer, 'verifier', this.time)) fail('forbidden', 'the passport was issued by a verifier that is not accredited');
    const exp = parseTime(c.expires_at) ?? 0;
    if (!(exp > this.time)) fail('bad_request', 'the passport has expired');
    const key = `${c.issuer}#${c.id}`;
    if (this.s.revoked[key]) fail('forbidden', 'the passport has been revoked');
    let limit = c.kind === 'organization' || c.kind === 'vehicle' ? this.s.params.limits.organization : this.s.params.limits.person;
    for (const d of ds) {
      if (!c.digests.includes(disclosureDigest(d))) fail('bad_request', `the claim ${d.name} is not from the passport`);
      if (d.name === 'ops') {
        const o = d.value as Record<string, unknown> | null;
        limit = { burst: posInt(o?.burst, 'ops.burst'), per_min: posInt(o?.per_min, 'ops.per_min') };
      }
    }
    return { key, issuer: c.issuer, kind: c.kind, limit, expires: exp };
  }

  // ---------- block ----------
  /** The proposer's turn in the random number: its secret is mixed in, its next commitment is recorded. */
  turn(t: Turn, height: number) {
    this.s.random = nextRandom(this.s.random, height, t.reveal);
    (this.s.turns ??= {})[t.proposer] = { n: (this.s.turns[t.proposer]?.n ?? 0) + 1, commit: t.next };
  }
  /** Beginning of a block: forget expired operations, apply escrow deadlines by the block time. */
  begin() {
    for (const [id, exp] of Object.entries(this.s.seen)) if (exp <= this.time) delete this.s.seen[id];
    const epoch = Math.floor(this.time / EPOCH_MS);
    for (const k of Object.keys(this.s.rate)) if (Number(k) < epoch - 1) delete this.s.rate[k];
    // list roots that stopped being current before the previous minute are forgotten: proofs are accepted only for this minute and the previous one
    const mm = this.s.members;
    for (const l of [mm, this.s.people]) if (l) for (const [r, e] of Object.entries(l.roots)) if (r !== l.root && e < epoch - 1) delete l.roots[r];
    // expired passports leave the anonymous list by the block time
    // and so do passports of a verifier that is no longer accredited (the key is "verifier#id")
    for (const [key, en] of Object.entries(this.s.enrolled)) if (en.expires <= this.time || !hasRole(this.s, key.slice(0, key.indexOf('#')), 'verifier', this.time)) this.dropMember(key);
    for (const [a, p] of Object.entries(this.s.persons ?? {})) {
      if (p.index !== null && p.key !== null && !hasRole(this.s, p.key.slice(0, p.key.indexOf('#')), 'people', this.time)) { this.setPerson(p.index, hex(0n)); p.index = null; }
      this.seatPerson(a);
    }
    for (const e of Object.values(this.s.escrows)) if (e.state === 'locked') this.evaluate(e);
    this.decideGroups();
    this.councilDeadlines();
    // a motion that has not gathered enough by its deadline is rejected
    for (const [id, m] of Object.entries(this.s.motions ?? {})) if (m.state === 'open' && m.close_at <= this.time) { m.state = 'rejected'; this.tellMotion(id, m); }
    // nobody has objected to the record of the death in time
    for (const [id, w] of Object.entries(this.s.wills ?? {})) if (w.state === 'due' && w.at! <= this.time) { w.state = 'open'; w.at = null; this.tellWill(id, w); }
    // ballots: at the deadline the result is final — to everyone
    for (const [id, bl] of Object.entries(this.s.ballots ?? {})) if (!bl.closed && bl.close_at <= this.time) {
      const h = bl.hidden;
      // the time to reveal is counted from the block that announces it: whatever delayed the block takes nothing from the voters
      if (h && h.reveal_until === null && h.left) { h.reveal_until = this.time + h.reveal_ms; this.tellBallot(id, bl, 'reveal'); }
      else if (!h?.left || h.reveal_until! <= this.time) this.closeBallot(id, bl);
    }
    for (const st of Object.values(this.s.stakes)) if (st.state === 'locked' && st.terms) { if (st.accused && st.accused.decide_until <= this.time) this.endAccusation(st, 'lapsed'); this.returnStake(st); }
    for (const e of Object.values(this.s.pescrows)) if (e.state === 'locked') { this.drawP(e); this.standP(e); this.evaluateP(e); }
  }

  /**
   * Whether an operation may be in a block at all (spec 12 §Admission): the form and signature, not a repeat, the validity period, a key
   * history that does not contradict the known one, the limit. A refused operation leaves no trace: it is not written to
   * a block, and a block that holds one is invalid. dry — only check, change nothing.
   */
  admit(tx: Tx, id: HashId, dry = false): { code: string; error: string } | null {
    const no = (code: string, error: string) => ({ code, error });
    const errs = txErrors(tx, this.s.chain, keyHistoryOf(this.s, tx?.from));
    if (errs.length) return no('bad_request', errs.join('; '));
    if (this.s.seen[id] !== undefined) return no('duplicate', 'the operation has already been accepted');
    // the term is strict: at the moment at + ttl the entry of the accepted operation is already forgotten (begin), so the operation itself is no longer valid
    if (tx.at > this.time + this.s.params.max_drift_ms || this.time - tx.at >= this.s.params.tx_ttl_ms) return no('expired', 'the operation is outside its validity period');
    const rotations = sigRotations(fromB64u(tx.sig)) ?? [], known = this.s.key_rotations?.[tx.from] ?? [];
    if (rotations.length > MAX_ROTATIONS) return no('bad_request', `at most ${MAX_ROTATIONS} key rotations`);
    if ((tx.body as { rl?: unknown } | null)?.rl) {
      const err = this.chargeAnon(tx, id, dry);
      if (err) return err === 'rate_limited' ? no('rate_limited', 'the passport\'s operation limit is exceeded') : no('bad_request', err);
    } else if (tx.type === 'vote.reveal') {
      // the same: one vote is revealed once, and only the right opening gets into a block
      const err = this.revealErrors(tx);
      if (err) return no(err.code, err.message);
    } else if (tx.type === 'vote.cast') {
      // a vote is signed by a one-time key: it is limited by the passport's tag (one vote), so only a vote that counts gets into a block
      const err = this.voteErrors(tx, id);
      if (err) return no(err.code, err.message);
    } else if (!this.chargeDeal(tx, id, dry) && !this.charge(tx.from, dry)) return no('rate_limited', 'the passport\'s operation limit is exceeded');
    if (dry) return null;
    // a signature by a new set tells the network of a key rotation: its time for everyone is the time of this block
    if (rotations.length > known.length) {
      const added = rotations.slice(known.length).map(r => ({ id: rotationId(r), time: this.time, leaked: r.leaked }));
      (this.s.key_rotations ??= {})[tx.from] = [...known, ...added];
      this.emit({ kind: 'keys', did: tx.from, rotations: [...known, ...added], to: [], all: true });
    }
    this.s.seen[id] = tx.at + this.s.params.tx_ttl_ms;
    return null;
  }

  /** Apply an operation. refused — it was not admitted (admit): there was nothing to execute. A failed execution changes nothing. */
  apply(tx: Tx): { ok: boolean; error: string | null; code: string | null; refused?: true } {
    const id = txId(tx);
    const no = this.admit(tx, id);
    if (no) return { ok: false, ...no, refused: true };
    const broadcast = resultForAll(tx);
    const done = (ok: boolean, code: string | null, error: string | null) => {
      // the result of an anonymous operation — to everyone: the sender is not named, and this is the only way they can learn it
      this.emit({ kind: 'tx', id, from: tx.from, type: tx.type, ok, error, to: [tx.from], ...(broadcast ? { all: true as const } : {}) });
      return { ok, error, code };
    };
    const undo = checkpoint(this.s), events = this.events.length, members = savedMembers(this.raw);
    try {
      this.handle(tx, id);
      return done(true, null, null);
    } catch (e) {
      undo.rollback(); this.events.length = events; members();
      if (e instanceof TxError) return done(false, e.code, e.message);
      return done(false, 'internal', (e as Error).message);
    } finally { undo.close(); }
  }

  /** Why a vote does not count; null — it does. */
  private voteErrors(tx: Tx, id: HashId): TxError | null {
    const b = (tx.body ?? {}) as { ballot?: unknown; choice?: unknown; commit?: unknown; proof?: unknown; inputs?: PersonInputs; proxy?: unknown; deal?: unknown; min?: unknown; salt?: unknown };
    const bl = typeof b.ballot === 'string' ? this.s.ballots?.[b.ballot] : undefined;
    if (!bl) return new TxError('not_found', 'no such ballot');
    if (bl.closed || bl.close_at <= this.time) return new TxError('conflict', 'the ballot is closed');
    if (bl.hidden) { if (!isFieldHex(b.commit) || b.choice !== undefined) return new TxError('bad_request', 'the votes are hidden until the deadline: { commit } instead of choice'); }
    else if (b.commit !== undefined || !Number.isInteger(b.choice) || (b.choice as number) < 0 || (b.choice as number) >= bl.options.length) return new TxError('bad_request', 'choice: option number');
    // a vote is counted once; the owner may still take the place of whoever was given it
    const again = (nf: string) => bl.nfs[nf] && (b.proxy !== undefined || bl.proxied?.[nf] === undefined);
    if (bl.asset !== undefined) {
      const e = typeof b.deal === 'string' ? this.s.pescrows[b.deal] : undefined, wrong = shareVoteError(e, bl, b);
      if (wrong) return new TxError('forbidden', wrong);
      const holder = activeKeys(e!)[HOLDER_ROLE]!;
      if (b.proxy === undefined ? tx.from !== holder : !shareProxyOk(holder, b.ballot as string, tx.from, b.proxy, keyHistoryOf(this.s, holder))) return new TxError('forbidden', 'only the holder of the securities or whoever they gave the vote to');
      return again(shareTag(e!.id)) ? new TxError('conflict', 'these securities have already voted') : null;
    }
    if (b.proxy !== undefined && b.proxy !== true) return new TxError('bad_request', 'proxy: true');
    const p = b.inputs;
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !isFieldHex(p.nf) || !isFieldHex(p.msg)) return new TxError('bad_request', '{ proof, inputs: { root, scope, nf, msg } }');
    if (p.scope !== voteScope(b.ballot as string) || p.msg !== (b.proxy ? proxyVoteMessage(b.ballot as string, tx.from) : bl.hidden ? hiddenVoteMessage(b.ballot as string, b.commit as string) : voteMessage(b.ballot as string, b.choice as number))) return new TxError('bad_request', 'the tag is not for this ballot or not for this choice');
    if (bl.circle) { if (p.root !== bl.circle.root) return new TxError('forbidden', 'only the circle of this ballot votes in it'); }
    else if (p.root !== bl.roll!.root) return new TxError('forbidden', 'only the people who were on the network\'s roll when the ballot was opened vote in it');
    if (again(p.nf)) return new TxError('conflict', 'this person has already voted');
    return this.proofOk(id) ? null : new TxError('bad_proof', 'the proof does not verify');
  }

  /** Why a hidden vote is not revealed by this; null — it is. Whoever knows the opening may reveal it: the choice is fixed by the commitment. */
  private revealErrors(tx: Tx): TxError | null {
    const b = (tx.body ?? {}) as { ballot?: unknown; nf?: unknown; choice?: unknown; salt?: unknown };
    const bl = typeof b.ballot === 'string' ? this.s.ballots?.[b.ballot] : undefined, h = bl?.hidden;
    if (!bl) return new TxError('not_found', 'no such ballot');
    if (!h) return new TxError('conflict', 'the votes of this ballot are not hidden');
    if (bl.closed) return new TxError('conflict', 'the ballot is closed');
    if (h.reveal_until === null) return new TxError('conflict', 'it is too early to reveal: the ballot is still open');
    if (!isFieldHex(b.nf) || !isFieldHex(b.salt) || !Number.isInteger(b.choice) || (b.choice as number) < 0 || (b.choice as number) >= bl.options.length) return new TxError('bad_request', '{ ballot, nf, choice, salt }');
    if (h.sealed[b.nf] === undefined) return new TxError('conflict', 'there is no such vote or it is revealed already');
    return h.sealed[b.nf] === voteCommit(b.ballot as string, b.choice as number, b.salt) ? null : new TxError('forbidden', 'the vote was for something else');
  }
  private tellBallot(id: string, bl: Ballot, state: 'reveal' | 'closed') {
    this.emit({ kind: 'ballot', ballot: id, state, title: bl.title, options: [...bl.options], tally: [...bl.tally], unrevealed: bl.hidden?.left ?? 0, to: [bl.organizer], all: true });
  }
  private closeBallot(id: string, bl: Ballot) {
    bl.closed = true;
    if (bl.hidden) bl.hidden.sealed = {};       // left stays: how many votes were never revealed
    if (this.s.circles?.[id]) delete this.s.circles[id];
    // what left the roll is kept only for the ballots opened before that
    if (this.s.roll_gone) {
      const open = Object.values(this.s.ballots ?? {}).filter(b => b.roll && !b.closed).map(b => b.roll!.n), first = Math.min(...open);
      for (const [i, g] of Object.entries(this.s.roll_gone)) if (g.n <= first || !open.length) delete this.s.roll_gone[i];
    }
    this.tellBallot(id, bl, 'closed');
  }

  // ---------- the council of accreditors (spec 12 §Council, ADR 0177) ----------
  /** The first vote opens a decision, the same decision from another accreditor is a vote for it. */
  private propose(tx: Tx, type: CouncilType, id: HashId) {
    const from = tx.from, all = (this.s.decisions ?? {});
    if (!this.s.accreditors.includes(from)) fail('forbidden', 'only the network\'s accreditors decide this');
    const open = Object.entries(all).find(([, d]) => sameDecision(d, type, tx.body));
    if (open) return this.addVote(open[0], from);
    this.execute(type, tx.body, [from], id, true);
    if (Object.values(all).filter(d => d.votes[0] === from).length >= MAX_OPEN_DECISIONS) fail('conflict', 'too many open decisions of this accreditor');
    (this.s.decisions ??= {})[id] = { type, body: tx.body, votes: [], opened_at: this.time, until: this.time + DECISION_MS, at: null };
    this.addVote(id, from);
  }
  private voteDecision(tx: Tx) {
    const id = (tx.body as { decision?: unknown } | null)?.decision, d = typeof id === 'string' ? this.s.decisions?.[id] : undefined;
    if (!this.s.accreditors.includes(tx.from)) fail('forbidden', 'only the network\'s accreditors vote');
    if (!d) fail('not_found', 'no such open decision');
    if (tx.type === 'council.vote') return this.addVote(id as string, tx.from);
    if (!d!.votes.includes(tx.from)) fail('conflict', 'this accreditor has not voted for it');
    d!.votes = d!.votes.filter(v => v !== tx.from);
    // whoever has got their stolen key back stops what was decided with it
    if (!d!.votes.length || (d!.at !== null && votesOf(d!, this.s.accreditors) < this.s.council.k)) this.endDecision(id as string, 'rejected');
    else this.tellDecision(id as string, d!, d!.at === null ? 'open' : 'waiting');
  }
  private addVote(id: string, from: Did) {
    const d = this.s.decisions![id]!;
    if (d.votes.includes(from)) fail('conflict', 'this accreditor has already voted for it');
    d.votes = [...d.votes, from];
    if (d.at !== null) return this.tellDecision(id, d, 'waiting');
    if (votesOf(d, this.s.accreditors) < this.s.council.k) return this.tellDecision(id, d, 'open');
    if (d.type === 'council.change') { d.at = this.time + this.s.council.wait_ms; if (d.at > this.time) return this.tellDecision(id, d, 'waiting'); }
    this.enforce(id, d);
  }
  private enforce(id: string, d: Decision) {
    this.execute(d.type, d.body, d.votes.filter(v => this.s.accreditors.includes(v)).sort(), id as HashId);
    this.endDecision(id, 'done');
  }
  private endDecision(id: string, state: 'done' | 'rejected') {
    const d = this.s.decisions![id]!;
    delete this.s.decisions![id];
    this.tellDecision(id, d, state);
  }
  private tellDecision(id: string, d: Decision, state: 'open' | 'waiting' | 'done' | 'rejected') {
    this.emit({ kind: 'council', id, type: d.type, state, votes: [...d.votes], at: d.at, to: [...this.s.accreditors], all: true });
  }
  /** Beginning of a block: a change of the council whose wait is over is in force if it still has the votes; what has not gathered them in time is dropped. */
  private councilDeadlines() {
    // in the order of their time: two changes of the council may be due in one block
    const due = Object.entries(this.s.decisions ?? {}).filter(([, d]) => (d.at ?? d.until) <= this.time).sort(([i, a], [j, b]) => (a.at ?? a.until) - (b.at ?? b.until) || (i < j ? -1 : 1));
    for (const [id, d] of due) {
      if (d.at !== null && votesOf(d, this.s.accreditors) >= this.s.council.k) this.enforce(id, d); else this.endDecision(id, 'rejected');
    }
  }
  /** What the council has decided. dry — only check that it is possible. */
  private execute(type: CouncilType, body: Json, by: Did[], id: HashId, dry = false) {
    const b = (body ?? {}) as Record<string, unknown>;
    switch (type) {
      case 'accredit': {
        if (!isDid(b.subject) || !Array.isArray(b.roles) || !b.roles.every(r => typeof r === 'string') || !Number.isSafeInteger(b.until)) fail('bad_request', '{ subject, roles, until }');
        if (!dry) this.s.accreditations[b.subject as string] = { roles: [...new Set(b.roles as string[])].sort(), until: b.until as number, by };
        return;
      }
      case 'unaccredit': {
        if (!isDid(b.subject) || !this.s.accreditations[b.subject as string]) fail('not_found', 'no such accreditation');
        if (!dry) delete this.s.accreditations[b.subject as string];
        return;
      }
      case 'council.change': {
        const wrong = Object.keys(b).some(k => !['accreditors', 'k', 'wait_ms'].includes(k)) ? '{ accreditors, k, wait_ms }' : councilError(b);
        if (wrong) fail('bad_request', wrong);
        if (!dry) { this.s.accreditors = [...b.accreditors as Did[]]; this.s.council = { k: b.k as number, wait_ms: b.wait_ms as number }; }
        return;
      }
      case 'issuer.succession': {
        // The council decides: an issuer's obligations (part of its position) pass to a successor together with the reserve.
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!isDid(b.issuer) || !isDid(b.successor) || b.issuer === b.successor) fail('bad_request', '{ issuer, successor, currency, amount }: two different issuers');
        if (!issuesAsset(this.s, b.successor as string, c, this.time)) fail('bad_request', 'successor: an accredited issuer of this asset');
        const p = this.s.issuers[c]?.[b.issuer as string];
        if (!p || p.position < amount) fail('conflict', 'the issuer has no such position');
        if (dry) return;
        (this.s.successions ??= {})[id] = { issuer: b.issuer as Did, successor: b.successor as Did, currency: c, amount, by, at: this.time, done_at: null };
        this.emit({ kind: 'succession', id, state: 'proposed', to: [b.issuer as Did, b.successor as Did] });
        return;
      }
    }
  }

  private handle(tx: Tx, id: HashId) {
    const b = (tx.body ?? {}) as Record<string, unknown>;
    const from = tx.from;
    switch (tx.type) {
      // announce a key rotation to the network (spec 12 §Key rotation): the network learned of the rotation itself from this operation's signature
      case 'keys.rotate': return;
      // ----- accreditation -----
      case 'accredit': case 'unaccredit': case 'issuer.succession': case 'council.change': return this.propose(tx, tx.type, id);
      case 'council.vote': case 'council.withdraw': return this.voteDecision(tx);
      // ----- use of a holder document (ADR 0014) -----
      case 'document.use': {
        // the tag of the n-th use; after — the previous one's tag and the interval: use in order and not before the time
        const tag = b.tag, after = b.after as { tag?: unknown; ms?: unknown } | undefined;
        if (typeof tag !== 'string' || !HASH_ID_RE.test(tag)) fail('bad_request', '{ tag, after?: { tag, ms } }');
        if (after !== undefined && (typeof after?.tag !== 'string' || !HASH_ID_RE.test(after.tag) || !Number.isSafeInteger(after.ms) || (after.ms as number) < 0)) fail('bad_request', 'after: { tag, ms }');
        this.s.uses ??= {};
        if (this.s.uses[tag as string]) fail('conflict', 'already used');
        if (after) {
          const prev = this.s.uses[after.tag as string];
          if (!prev) fail('conflict', 'the previous use was not found: use in order');
          if (this.time - prev!.at < (after.ms as number)) fail('too_early', 'too early: the interval between uses has not passed');
        }
        this.s.uses[tag as string] = { at: this.time, by: from };
        return;
      }
      // ----- transferable document (ADR 0016) -----
      case 'document.register': {
        // the issuing party registers the document right at issue: the first entry for a tag wins, a repeat is refused
        const { tag, holder, transfers } = b as { tag?: unknown; holder?: unknown; transfers?: unknown };
        if (typeof tag !== 'string' || !HASH_ID_RE.test(tag) || !isDid(holder) || !Number.isSafeInteger(transfers) || (transfers as number) < 1) fail('bad_request', '{ tag, holder, transfers ≥ 1 }');
        this.s.holdings ??= {};
        // the key is the issuing party and the tag: someone else's entry with the same tag does not take the issuing party's place (a reader looks at the signer's one)
        const key = `${from}#${tag as string}`;
        if (this.s.holdings[key]) fail('conflict', 'the document is already registered');
        this.s.holdings[key] = { holder: holder as Did, hops: 0, max: transfers as number, issuer: from, at: this.time };
        return;
      }
      case 'document.transfer': {
        // it can be transferred only by whoever holds the document now, and no more than the allowed number of times
        const { tag, issuer, to } = b as { tag?: unknown; issuer?: unknown; to?: unknown };
        if (typeof tag !== 'string' || !HASH_ID_RE.test(tag) || !isDid(issuer) || !isDid(to)) fail('bad_request', '{ tag, issuer, to }');
        const key = `${issuer as string}#${tag as string}`;
        const h = this.s.holdings?.[key];
        if (!h) fail('not_found', 'the document is not registered');
        if (h!.holder !== from) fail('forbidden', 'only the current holder can transfer it');
        if (h!.hops >= h!.max) fail('forbidden', 'it cannot be transferred any further');
        if (to === from) fail('bad_request', 'transfer to oneself');
        this.s.holdings![key] = { ...h!, holder: to as Did, hops: h!.hops + 1, at: this.time };
        return;
      }
      // ----- document revocation (ADR 0039) -----
      // ----- secret ballot (ADR 0100) -----
      case 'vote.open': {
        const b = tx.body as { ballot?: unknown; title?: unknown; options?: unknown; close_at?: unknown; hidden?: { reveal_ms?: unknown }; voters?: unknown; asset?: unknown };
        if (typeof b.ballot !== 'string' || !HASH_ID_RE.test(b.ballot)) fail('bad_request', 'ballot: id');
        if (this.s.ballots?.[b.ballot as string]) fail('conflict', 'such a ballot already exists');
        if (typeof b.title !== 'string' || !b.title || b.title.length > 300) fail('bad_request', 'title: a string of up to 300');
        if (!Array.isArray(b.options) || b.options.length < 2 || b.options.length > 20 || !b.options.every(o => typeof o === 'string' && o && o.length <= 200) || new Set(b.options).size !== b.options.length) fail('bad_request', 'options: 2…20 different strings');
        if (!Number.isSafeInteger(b.close_at) || (b.close_at as number) <= this.time) fail('bad_request', 'close_at: a time after the current one');
        const rms = b.hidden?.reveal_ms;
        if (b.hidden !== undefined && (!Number.isSafeInteger(rms) || (rms as number) <= 0 || (rms as number) > MAX_REVEAL_MS)) fail('bad_request', 'hidden: { reveal_ms } — up to 30 days');
        const asset = b.asset === undefined ? undefined : cur(b.asset);
        if (asset !== undefined && b.voters !== undefined) fail('bad_request', 'either people or securities vote');
        let circle: Ballot['circle'];
        if (b.voters !== undefined) {
          const vs = b.voters as string[];
          if (!Array.isArray(vs) || vs.length < MIN_CIRCLE || vs.length > MAX_CIRCLE || new Set(vs).size !== vs.length || !vs.every(isFieldHex)) fail('bad_request', `voters: ${MIN_CIRCLE}…${MAX_CIRCLE} different leaves of the network's roll of people`);
          // a leaf that is not in the list would be a vote without a passport
          const known = new Set(this.raw.people?.leaves);
          if (!vs.every(x => x !== hex(0n) && known.has(x))) fail('forbidden', 'voters: a leaf is not on the network\'s roll of people');
          circle = { root: hex(MemberTree.of(vs.map(unhex)).root), size: vs.length };
          (this.s.circles ??= {})[b.ballot as string] = [...vs];
        }
        (this.s.ballots ??= {})[b.ballot as string] = { organizer: tx.from, title: b.title as string, options: b.options as string[], opened_at: this.time, close_at: b.close_at as number, tally: (b.options as string[]).map(() => 0), nfs: {}, closed: false,
          ...(b.hidden ? { hidden: { reveal_ms: rms as number, reveal_until: null, sealed: {}, left: 0 } } : {}), ...(asset !== undefined ? { asset } : circle ? { circle } : { roll: { root: this.s.people?.root ?? hex(ZEROS[DEPTH]!), size: this.s.people?.leaves.length ?? 0, n: this.s.people?.n ?? 0 } }) };
        return;
      }
      case 'vote.cast': {
        // a vote comes from a one-time key; the right to vote is the person's tag (the person circuit): one person — one vote
        const err = this.voteErrors(tx, id);
        if (err) throw err;
        const b = tx.body as unknown as { ballot: string; choice: number; commit: string; inputs: PersonInputs; proxy?: unknown; deal: string; min: number }, bl = this.s.ballots![b.ballot]!;
        const nf = bl.asset === undefined ? b.inputs.nf : shareTag(b.deal), n = bl.asset === undefined ? 1 : b.min, was = bl.nfs[nf] ? bl.proxied![nf]! : null;
        if (bl.asset !== undefined && was === null) {
          // the sums stay exact whatever is locked
          if (!Number.isSafeInteger(Object.values(bl.weights ?? {}).reduce((x, y) => x + y, n))) fail('bad_request', 'too many votes');
          (bl.weights ??= {})[nf] = n;
        }
        bl.nfs[nf] = true;
        if (bl.hidden) { bl.hidden.sealed[nf] = b.commit; if (was === null) bl.hidden.left++; }
        else { if (was !== null) bl.tally[was as number]! -= n; bl.tally[b.choice]! += n; }
        if (b.proxy !== undefined) (bl.proxied ??= {})[nf] = bl.hidden ? b.commit : b.choice; else if (was !== null) delete bl.proxied![nf];
        return;
      }
      case 'vote.reveal': {
        const err = this.revealErrors(tx);
        if (err) throw err;
        const b = tx.body as unknown as { ballot: string; nf: string; choice: number }, bl = this.s.ballots![b.ballot]!, h = bl.hidden!;
        delete h.sealed[b.nf]; h.left--; bl.tally[b.choice]! += bl.weights?.[b.nf] ?? 1;
        if (!h.left) this.closeBallot(b.ballot, bl);         // everybody has revealed: there is nothing more to wait for
        return;
      }
      // ----- tax in deal (ADR 0099) -----
      case 'tax.rate': {
        const b = tx.body as { currency?: unknown; rates?: unknown; treasury?: { did?: unknown; owner?: unknown; key?: unknown; url?: unknown } };
        const jur = this.s.audit?.jurisdictions.find(j => j.currencies.includes(b.currency as string));
        if (typeof b.currency !== 'string' || !jur) fail('bad_request', 'currency: a currency of a jurisdiction with auditors');
        if (!jur!.members.some(m => m.tax && m.did === tx.from)) fail('forbidden', `the rate is set by the tax authority of the jurisdiction ${jur!.code}`);
        const list = b.rates as { kind?: unknown; bp?: unknown }[];
        if (!Array.isArray(list) || !list.length || list.length > TAX_KINDS || !list.every(r => r && typeof r.kind === 'string' && TAX_KIND_RE.test(r.kind) && Number.isInteger(r.bp) && (r.bp as number) >= 0 && (r.bp as number) <= 10_000)
          || new Set(list.map(r => r.kind)).size !== list.length) fail('bad_request', `rates: 1–${TAX_KINDS} different { kind, bp }, bp: 0…10000 (basis points); the first one is the ordinary`);
        if (!b.treasury || !isDid(b.treasury.did) || !isFieldHex(b.treasury.owner)) fail('bad_request', 'treasury: { did, owner, key } — the treasury\'s shielded address and its key for taxes');
        const url = b.treasury!.url;
        if (url !== undefined && (typeof url !== 'string' || url.length > 256 || !/^https?:\/\//.test(url))) fail('bad_request', 'treasury.url: an address up to 256 characters');
        let key_cm = '';
        try { key_cm = taxKeyCm(b.treasury!.key as string); } catch { fail('bad_request', 'treasury.key: an ML-KEM-1024 key and a point of the curve'); }
        const rates = (this.s.tax ??= { rates: [] }).rates;
        const i = rates.findIndex(r => r.currency === b.currency);
        const r: TaxRate = { currency: b.currency as string, rates: list.map(r => ({ kind: r.kind as string, bp: r.bp as number })), owner: b.treasury!.owner as string, key_cm, key: b.treasury!.key as string, treasury: b.treasury!.did as Did, ...(url !== undefined ? { url: url as string } : {}), by: tx.from, at: this.time };
        if (i >= 0) rates[i] = r; else if (rates.length >= TAX_ROWS) fail('conflict', `rates in the network: at most ${TAX_ROWS}`); else rates.push(r);
        return;
      }
      case 'document.revoke': {
        // the network does not know the document: it remembers who revoked it by tag. Someone else's revocation means nothing — the verifying
        // party counts only a revocation by one of the document's signers. A repeat by the same one is refused.
        const tag = b.tag;
        if (typeof tag !== 'string' || !HASH_ID_RE.test(tag)) fail('bad_request', '{ tag }');
        this.s.doc_revoked ??= {};
        const m = (this.s.doc_revoked[tag as string] ??= {});
        if (m[from] !== undefined) fail('conflict', 'already revoked');
        m[from] = this.time;
        this.emit({ kind: 'document', tag: tag as string, state: 'revoked', by: from, to: [], all: true });
        return;
      }
      // ----- passport and limit -----
      case 'passport.bind': {
        this.s.passports[from] = this.passportOf(from, b);
        return;
      }
      case 'review.ticket': {
        // a hidden review ticket (spec 07 §Hidden review, ADR 0064): a party to a closed deal adds a leaf to the tree of the one
        // the review is about; which party it was can be seen only by the role's one-time key
        const e = typeof b.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
        if (!e) fail('not_found', 'no such shielded escrow');
        if (e!.state !== 'closed') fail('conflict', 'the deal is not closed yet');
        const role = b.role, srole = b.subject_role, subject = b.subject;
        if (typeof role !== 'string' || roleKeyOf(e!, role) !== from) fail('forbidden', 'the ticket is not signed with this role\'s key');
        if (typeof srole !== 'string' || srole === role || !roleKeyOf(e!, srole)) fail('bad_request', 'subject_role: another role of this deal');
        if (!isDid(subject) || linkedRoleKey(b.link, subject, srole as string, e!.id, this.hist) !== roleKeyOf(e!, srole as string)) fail('forbidden', 'the subject of the review is not linked to this role\'s key');
        if (!isFieldHex(b.secret_hash)) fail('bad_request', 'secret_hash: a field element');
        const tk = `${e!.id} ${role}`;
        if (this.s.ticketed?.[tk] !== undefined) fail('conflict', 'this role already has a ticket for the deal');
        (this.s.ticketed ??= {})[tk] = this.time;
        const s = subject as string, leaves = ((this.s.ticket_leaves ??= {})[s] ??= {});
        const size = this.s.ticket_trees?.[s]?.size ?? 0, leaf = hex(memberLeaf(unhex(b.secret_hash as string), 0));
        leaves[String(size)] = leaf;
        const root = hex(MemberTree.of(Array.from({ length: size + 1 }, (_, i) => unhex(leaves[String(i)]!))).root);
        (this.s.ticket_trees ??= {})[s] = { size: size + 1, root };
        ((this.s.ticket_roots ??= {})[s] ??= {})[root] = this.time;
        return;
      }
      case 'passport.enroll': {
        // enroll a passport in the list for anonymous operations: the leaf H(secret_hash, limit per minute)
        const p = this.passportOf(from, b);
        if (!isFieldHex(b.secret_hash)) fail('bad_request', 'secret_hash: a field element');
        if (this.s.enrolled[p.key]) fail('conflict', 'this passport is already in the list');
        this.s.passports[from] = p;
        // a verifier needs a right of its own for that: it says that these two passports are one person
        const said = p.kind === 'person' && hasRole(this.s, p.issuer, 'people', this.time) ? (b.disclosures as Disclosure[] | undefined)?.find(d => d.name === PERSON_CLAIM)?.value : undefined;
        if (said !== undefined && (typeof said !== 'string' || !PERSON_ANCHOR_RE.test(said))) fail('bad_request', `${PERSON_CLAIM}: the person's anchor`);
        const person = said as string | undefined, was = person === undefined ? undefined : this.s.persons?.[person];
        // one person is in the list once: their former passport gives way to this one
        if (was && was.key !== null) this.dropMember(was.key);
        const m = this.s.members, leaf = hex(memberLeaf(unhex(b.secret_hash as string), p.limit.per_min));
        this.s.enrolled[p.key] = { index: m.leaves.length, expires: p.expires, ...(person !== undefined ? { person } : {}) };
        this.emit({ kind: 'member', index: m.leaves.length, leaf, to: [], all: true });
        const ep = Math.floor(this.time / EPOCH_MS);
        m.roots[m.root] = ep;                // the former root was current until this minute
        this.setMember(m.leaves.length, leaf); m.roots[m.root] = ep;
        if (person !== undefined) {
          // the same secret — the same tags, so nothing is counted twice; another one counts only after a time, or a person would vote again by changing it
          const hash = b.secret_hash as string, since = !was ? this.time : was.hash === hash ? was.since : Math.max(this.time, was.since + PERSON_CHANGE_MS);
          (this.s.persons ??= {})[person] = { key: p.key, hash, since, index: null };
          this.seatPerson(person);
        }
        return;
      }
      case 'passport.revoke': {
        if (typeof b.id !== 'string') fail('bad_request', '{ id }');
        if (!hasRole(this.s, from, 'verifier', this.time)) fail('forbidden', 'only a verifier can revoke');
        const key = `${from}#${b.id as string}`;
        this.s.revoked[key] = true;
        this.dropMember(key);
        return;
      }
      // ----- issuers -----
      case 'reserve.attest': {
        // a separate role: the right to issue passports does not give the right to vouch for issuers' money
        if (!hasRole(this.s, from, 'reserve', this.time)) fail('forbidden', 'a reserve is attested by whoever is accredited with the reserve role');
        const c = cur(b.currency);
        if (!isDid(b.issuer) || !issuesAsset(this.s, b.issuer as string, c, this.time)) fail('bad_request', 'issuer: an accredited issuer of this asset');
        if (!Number.isSafeInteger(b.amount) || (b.amount as number) < 0 || !Number.isSafeInteger(b.until) || (b.until as number) <= this.time) fail('bad_request', '{ issuer, currency, amount, until }');
        (this.s.reserves[c] ??= {})[b.issuer as string] = { amount: b.amount as number, until: b.until as number, by: from, at: this.time };
        return;
      }
      case 'issue': {
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!issuesAsset(this.s, from, c, this.time)) fail('forbidden', 'only an accredited issuer of this asset can issue it');
        if (!isDid(b.to)) fail('bad_request', 'to: did');
        const r = this.s.reserves[c]?.[from];
        if (!r || r.until <= this.time) fail('no_reserve', 'no valid reserve attestation');
        const p = this.s.issuers[c]?.[from] ?? { position: 0, issued: 0, redeemed: 0 };
        if (p.position + amount > r!.amount) fail('over_reserve', `issuance beyond the reserve: position ${p.position}, reserve ${r!.amount}`);
        (this.s.issuers[c] ??= {})[from] = { position: p.position + amount, issued: p.issued + amount, redeemed: p.redeemed };
        this.move(null, b.to as string, amount, c);
        return;
      }
      case 'redeem': {
        // redemption is possible at any issuer of the currency — not only the one that issued it
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!isDid(b.issuer) || !issuesAsset(this.s, b.issuer as string, c, this.time)) fail('bad_request', 'issuer: an accredited issuer of this asset');
        if (!this.issuesCurrency(b.issuer as string, c)) fail('bad_request', 'issuer: not an issuer of this currency');
        this.move(from, null, amount, c);
        const p = this.s.issuers[c]?.[b.issuer as string] ?? { position: 0, issued: 0, redeemed: 0 };
        (this.s.issuers[c] ??= {})[b.issuer as string] = { position: p.position - amount, issued: p.issued, redeemed: p.redeemed + amount };
        this.s.redemptions[id] = { holder: from, claim: null, issuer: b.issuer as Did, currency: c, amount, at: this.time, paid_at: null };
        this.emit({ kind: 'redemption', id, state: 'pending', to: [from, b.issuer as Did] });
        return;
      }
      case 'redeem.paid': {
        const r = typeof b.id === 'string' ? this.s.redemptions[b.id] : undefined;
        if (!r) fail('not_found', 'no such redemption');
        if (r!.issuer !== from) fail('forbidden', 'the payment is confirmed by the issuer');
        if (r!.paid_at !== null) fail('conflict', 'already paid out');
        r!.paid_at = this.time;
        this.emit({ kind: 'redemption', id: b.id as string, state: 'paid', to: r!.holder ? [r!.holder, from] : [from] });
        return;
      }
      case 'clearing.settle': {
        // The receiver confirms: the issuer from_issuer has transferred the national currency to it from its own reserve.
        // The claim is then settled: the payer's position decreases, the receiver's grows.
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!issuesAsset(this.s, from, c, this.time)) fail('forbidden', 'clearing is confirmed by the receiving issuer');
        if (!isDid(b.payer) || b.payer === from) fail('bad_request', 'payer: another issuer');
        const me = this.s.issuers[c]?.[from], other = this.s.issuers[c]?.[b.payer as string];
        if (!me || me.position + amount > 0) fail('conflict', 'the receiver has no such claim');
        if (!other || other.position - amount < 0) fail('conflict', 'the payer has no such position');
        me!.position += amount; other!.position -= amount;
        return;
      }
      case 'issuer.assume': {
        // The successor has received the reserve outside the network and confirms: the position passes to it if its reserve covers it.
        const x = typeof b.id === 'string' ? this.s.successions?.[b.id] : undefined;
        if (!x) fail('not_found', 'no such successor decision');
        if (x!.successor !== from) fail('forbidden', 'only the appointed successor can assume it');
        if (x!.done_at !== null) fail('conflict', 'already assumed');
        if (!issuesAsset(this.s, from, x!.currency, this.time)) fail('forbidden', 'the successor must be an accredited issuer of this asset');
        const c = x!.currency, old = this.s.issuers[c]?.[x!.issuer], r = this.s.reserves[c]?.[from];
        if (!old || old.position < x!.amount) fail('conflict', 'the issuer no longer has such a position');
        const me = this.s.issuers[c]?.[from] ?? { position: 0, issued: 0, redeemed: 0 };
        if (!r || r.until <= this.time) fail('no_reserve', 'no valid reserve attestation');
        if (me.position + x!.amount > r!.amount) fail('over_reserve', `the reserve does not cover the position: position ${me.position} + ${x!.amount}, reserve ${r!.amount}`);
        old!.position -= x!.amount;
        (this.s.issuers[c] ??= {})[from] = { ...me, position: me.position + x!.amount };
        x!.done_at = this.time;
        this.emit({ kind: 'succession', id: b.id as string, state: 'done', to: [x!.issuer, from] });
        return;
      }
      // ----- transfers -----
      case 'transfer': {
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!isDid(b.to)) fail('bad_request', 'to: did');
        this.move(from, b.to as string, amount, c);
        return;
      }
      // ----- escrow -----
      case 'escrow.open': return this.openEscrow(from, b.agreement);
      case 'escrow.fact': return this.addFact(from, b.fact);
      case 'escrow.deposit': return this.deposit(from, b.agreement, b.amount, b.role);
      // ----- stakes -----
      case 'stake.lock': {
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!isDid(b.beneficiary)) fail('bad_request', 'beneficiary: did');
        if (b.purpose !== undefined && (typeof b.purpose !== 'string' || b.purpose.length > 64)) fail('bad_request', 'purpose: a string of up to 64 characters');
        // a validator's stake is in favor of the network's accreditor: otherwise seizure would return the money to the validator itself
        if (b.purpose === 'validator' && !this.s.accreditors.includes(b.beneficiary as Did)) fail('bad_request', 'a validator\'s stake must be in favor of the network\'s accreditor');
        if (b.terms !== undefined) {
          const wrong = b.purpose === 'validator' ? 'a validator\'s stake is taken by the proof of equivocation, without terms' : stakeTermsError(b.terms, from, b.beneficiary as Did);
          if (wrong) fail('bad_request', wrong);
        }
        this.move(from, null, amount, c);
        this.s.stakes[id] = { id, party: from, beneficiary: b.beneficiary as Did, amount, currency: c, purpose: String(b.purpose ?? ''), at: this.time, state: 'locked', ...(b.terms !== undefined ? { terms: b.terms as StakeTerms } : {}) };
        this.tellStake(this.s.stakes[id]!);
        return;
      }
      case 'stake.resolve': {
        const st = typeof b.id === 'string' ? this.s.stakes[b.id] : undefined;
        if (!st) fail('not_found', 'no such stake');
        if (st!.beneficiary !== from && !(st!.terms && st!.party === from)) fail('forbidden', 'only the beneficiary can resolve the stake');
        if (st!.state !== 'locked') fail('conflict', 'the stake has already been resolved');
        if (b.action !== 'release' && b.action !== 'slash') fail('bad_request', 'action: release | slash');
        // under judges nobody takes the stake alone, and nobody lets it go before those who have suffered can speak
        if (st!.terms) {
          if (b.action === 'slash') fail('forbidden', 'the stake is taken only by its judges: stake.accuse');
          if (st!.leaving !== undefined) fail('conflict', 'the return has already been asked for');
          if (st!.promised?.total) fail('conflict', 'there are promises behind this stake');
          st!.leaving = this.time + st!.terms.hold_ms;
          this.tellStake(st!);
          return;
        }
        st!.state = b.action === 'release' ? 'released' : 'slashed';
        this.move(null, b.action === 'release' ? st!.party : st!.beneficiary, st!.amount, st!.currency);
        this.tellStake(st!);
        return;
      }
      case 'stake.add': case 'stake.promise': {
        const st = typeof b.id === 'string' ? this.s.stakes[b.id] : undefined, backs = st?.terms?.backs;
        if (!st) fail('not_found', 'no such stake');
        if (st!.party !== from) fail('forbidden', 'only the owner of the stake');
        if (!backs) fail('conflict', 'the stake is not a reserve behind promises');
        if (st!.state !== 'locked' || st!.leaving !== undefined) fail('conflict', 'the stake has been resolved or is being returned');
        if (tx.type === 'stake.add') {
          const amount = posInt(b.amount, 'amount');
          if (!Number.isSafeInteger(st!.amount + amount)) fail('bad_request', 'amount');
          this.move(from, null, amount, st!.currency);
          st!.amount += amount;
        } else {
          if (typeof b.root !== 'string' || !HASH_ID_RE.test(b.root)) fail('bad_request', 'root: the root of the sum tree');
          if (!Number.isSafeInteger(b.total) || (b.total as number) < 0) fail('bad_request', 'total: a whole number ≥ 0');
          // the network does not see the promises, but it does not let anybody state more of them than the stake can bear
          if (BigInt(st!.amount) * 10_000n < BigInt(b.total as number) * BigInt(backs!.min_bp)) fail('conflict', 'the stake is too small for these promises');
          st!.promised = { root: b.root as string, total: b.total as number, at: this.time };
        }
        this.tellStake(st!);
        return;
      }
      case 'stake.accuse': case 'stake.answer': case 'stake.vote': {
        const st = typeof b.id === 'string' ? this.s.stakes[b.id] : undefined, t = st?.terms;
        if (!st) fail('not_found', 'no such stake');
        if (!t) fail('conflict', 'the stake has no judges');
        if (st!.state !== 'locked') fail('conflict', 'the stake has already been resolved');
        if (tx.type === 'stake.accuse') {
          const amount = posInt(b.amount, 'amount');
          if (st!.beneficiary !== from && !t!.judges.includes(from)) fail('forbidden', 'only the beneficiary or a judge can accuse');
          if (st!.accused) fail('conflict', 'another accusation is being judged');
          if (!isDid(b.to) || b.to === st!.party) fail('bad_request', 'to: did of whoever has suffered');
          if (typeof b.reason !== 'string' || !b.reason.trim() || b.reason.length > MAX_REASON) fail('bad_request', `reason: a string of up to ${MAX_REASON} characters`);
          const answer_until = this.time + t!.answer_ms;
          st!.accused = { id, by: from, amount: Math.min(amount, st!.amount), to: b.to as Did, reason: b.reason as string, at: this.time, answer_until, decide_until: answer_until + t!.decide_ms, votes: {} };
          this.tellStake(st!);
          return;
        }
        const a = st!.accused;
        if (!a || a.id !== b.accusation) fail('conflict', 'no such open accusation');
        if (tx.type === 'stake.answer') {
          if (st!.party !== from) fail('forbidden', 'only the accused answers');
          if (a!.answer !== undefined || a!.answer_until <= this.time) fail('conflict', 'already answered, or the time for the answer is over');
          if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > MAX_REASON) fail('bad_request', `text: a string of up to ${MAX_REASON} characters`);
          a!.answer = b.text as string;
          this.tellStake(st!);
          return;
        }
        if (!t!.judges.includes(from)) fail('forbidden', 'only a judge of the stake votes');
        if (typeof b.guilty !== 'boolean') fail('bad_request', 'guilty: boolean');
        if (a!.answer === undefined && a!.answer_until > this.time) fail('conflict', 'the accused may still answer');
        if (a!.votes[from] !== undefined) fail('conflict', 'this judge has already voted');
        a!.votes[from] = b.guilty as boolean;
        const all = Object.values(a!.votes), guilty = all.filter(Boolean).length;
        if (guilty >= t!.need) this.endAccusation(st!, 'taken');
        else if (all.length - guilty > t!.judges.length - t!.need) this.endAccusation(st!, 'dismissed');
        else this.tellStake(st!);
        return;
      }
      // ----- validator equivocation -----
      case 'validator.equivocation': {
        const r = equivocationOf(b.votes, this.s.chain, this.hist.historyOf);
        if (!r.ok) fail('bad_request', r.error);
        const e = (r as { e: Equivocation }).e, v = e.validator as Did;
        const book = this.s.equivocations ??= {};
        if (book[e.key]) fail('conflict', 'this equivocation has already been proven');
        let slashed = 0, role = false;
        const acc = this.s.accreditations[v];
        if (acc?.roles.includes('validator')) {
          role = true;
          acc.roles = acc.roles.filter(x => x !== 'validator');
          if (!acc.roles.length) delete this.s.accreditations[v];
        }
        for (const st of Object.values(this.s.stakes)) {
          if (st.party !== v || st.purpose !== 'validator' || st.state !== 'locked') continue;
          st.state = 'slashed'; slashed += st.amount;
          this.move(null, st.beneficiary, st.amount, st.currency);
          this.tellStake(st);
        }
        if (!role && !slashed) fail('not_found', 'not a validator and no validator stake');
        book[e.key] = { validator: v, height: e.height, round: e.round, kind: e.kind, at: this.time, by: from, slashed };
        return;
      }
      case 'shield.escrow.open': return this.audited(tx, id, () => this.openP(tx, id));
      case 'fact.post': return this.postFact(tx);
      case 'will.open': case 'will.change': return this.setWill(tx);
      case 'will.alive': case 'will.due': case 'will.hand': return this.moveWill(tx);
      case 'will.take': return this.audited(tx, id, () => this.takeUnderWill(tx));
      case 'purse.open': return this.openPurse(tx, id);
      case 'purse.change': return this.changePurse(tx);
      case 'purse.motion': return this.openMotion(tx, id);
      case 'purse.vote': return this.voteMotion(tx);
      case 'group.open': return this.openGroup(tx);
      case 'group.join': return this.joinGroup(tx);
      case 'group.sum': return this.sumGroup(tx, id);
      case 'shield.escrow.fact': return this.factP(tx);
      case 'shield.escrow.deposit': return this.audited(tx, id, () => this.depositP(tx, id));
      case 'shield.escrow.claim': return this.audited(tx, id, () => this.claimP(tx, id));
      case 'shield.escrow.move': case 'shield.escrow.spend': return this.audited(tx, id, () => this.moveP(tx, id));
      case 'shield.move.out': return this.audited(tx, id, () => this.moveOutP(tx, id));
      case 'shield.mint': case 'shield.deposit': case 'shield.transfer': case 'shield.withdraw': case 'shield.redeem':
        return this.audited(tx, id, () => this.shielded(tx, id));
      default: fail('bad_request', `unknown operation ${String(tx.type)}`);
    }
  }

  // ---------- audit copies (spec 11, ADR 0023) ----------
  /**
   * A shielded operation in a jurisdiction with auditors MUST carry a copy: its structure is checked before the operation, the copy
   * is stored after it. The network does not see the content; whether it matches the operation the auditors check against cm when they open it.
   */
  private audited(tx: Tx, id: HashId, fn: () => void) {
    const a = this.s.audit;
    const b = tx.body as { audit?: unknown; audit_tag?: unknown; escrow?: unknown; inputs?: Record<string, unknown> } | null;
    const sealed = (b?.audit ?? null) as Record<string, unknown> | null, tags = (b?.audit_tag ?? null) as Record<string, unknown> | null;
    if (a) {
      if (!sealed || typeof sealed !== 'object' || !tags || typeof tags !== 'object') fail('bad_request', 'an audit copy is needed: { jurisdiction: copy } and tags');
      const codes = Object.keys(sealed!).sort();
      if (!codes.length) fail('bad_request', 'an audit copy is needed for at least one jurisdiction');
      if (codes.join() !== Object.keys(tags!).sort().join()) fail('bad_request', 'the operation tags must be for the same jurisdictions as the copies');
      for (const c of codes) {
        const j = a.jurisdictions.find(x => x.code === c);
        if (!j) fail('bad_request', `an audit copy is needed: unknown jurisdiction ${c}`);
        const e = auditSealedErrors(sealed![c], j!.members.map(m => m.did), j!.k);
        if (e.length) fail('bad_request', `an audit copy is needed (${c}): ${e.join('; ')}`);
        const t = auditTagErrors(tags![c], j!.members.length, j!.k);
        if (t.length) fail('bad_request', `an operation tag is needed (${c}): ${t.join('; ')}`);
        // the tag keys are of the auditors' current key sets; the former ones pass for a short time, for operations already on the way
        for (const [i, m] of j!.members.entries()) {
          const g = (tags![c] as AuditTag).g[i]!, turns = this.s.key_rotations?.[m.did] ?? [];
          if (g > turns.length || (g < turns.length && turns[g]!.time + TAG_GRACE_MS <= this.time)) fail('stale_tag', `the auditor ${m.name} has changed its keys: a new tag key is needed`);
        }
      }
      // wallet operations have an open currency (asset): a copy for that currency's jurisdiction is required
      const asset = (b?.inputs as { asset?: unknown } | undefined)?.asset;
      if (tx.type.startsWith('shield.') && !tx.type.startsWith('shield.escrow.') && isFieldHex(asset)) {
        const home = a.jurisdictions.find(j => j.currencies.some(cur => assetField(cur) === unhex(asset as string)));
        if (home && !codes.includes(home.code)) fail('bad_request', `an audit copy is needed for the currency's jurisdiction: ${home.code}`);
      }
    }
    fn();
    if (!a) return;
    const p = b?.inputs ?? {};
    const cms = tx.type === 'shield.escrow.claim' ? [p.cm_pay, p.cm_rest, ...(p.cm_tax !== undefined ? [p.cm_tax, ...(p.mode === 0 ? [p.tax_terms] : [])] : [])]
      : tx.type === 'shield.escrow.move' || tx.type === 'shield.escrow.spend' || tx.type === 'shield.move.out' ? [p.rem_cm, ...((p.line_cm as unknown[]) ?? []).filter((_, k) => (p.line_index as number[] | undefined)?.[k] !== NO_LINE)]
      // for a lock — the change and only the real lines (the proof's empty slots are not part of the copy)
      : tx.type.startsWith('shield.escrow.') ? [p.cm_change, ...((p.line_cm as unknown[]) ?? []).filter((_, k) => (p.line_index as number[] | undefined)?.[k] !== NO_LINE)] : ((p.cm as unknown[]) ?? []);
    (this.s.audits ??= {})[id] = { tx: id, type: tx.type, escrow: typeof b?.escrow === 'string' ? b.escrow : null, cms: cms.map(String), sealed: sealed as Record<string, AuditSealed>, at: tx.at, tag: tags as Record<string, AuditTag> };
  }

  // ---------- shielded wallets (ADR 0009 item 18) ----------
  private shielded(tx: Tx, id: HashId) {
    const b = tx.body as { proof?: unknown; inputs?: PublicInputs; notes?: unknown[]; currency?: unknown; amount?: unknown; to?: unknown; issuer?: unknown; claim?: unknown };
    const p = b.inputs as PublicInputs;
    if ((b as { purse?: unknown }).purse !== undefined && tx.type !== 'shield.transfer') fail('bad_request', 'purse: a payment or a lock');
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !Array.isArray(p.nf) || p.nf.length !== 2 || !p.nf.every(isFieldHex) || !Array.isArray(p.cm) || p.cm.length !== 2 || !p.cm.every(isFieldHex)
      || !Number.isSafeInteger(p.pub_in) || !Number.isSafeInteger(p.pub_out) || p.pub_in < 0 || p.pub_out < 0 || !isFieldHex(p.asset)
      || !Array.isArray(b.notes) || b.notes.length !== 2 || !b.notes.every(isNoteCipher)) fail('bad_request', '{ proof, inputs, notes[2] }');
    const pool = this.s.pool;
    if (!pool.roots[p.root]) fail('bad_request', 'unknown note tree root');
    if (p.nf[0] === p.nf[1]) fail('double_spend', 'the same note twice');
    for (const nf of p.nf) if (pool.nullifiers[nf]) fail('double_spend', 'the note is already spent');
    const amountOf = () => posInt(b.amount, 'amount');
    const assetIs = (c: string) => { if (unhex(p.asset) !== assetField(c)) fail('bad_request', 'the proof is for a different currency'); };
    switch (tx.type) {
      case 'shield.transfer':
        if (p.pub_in !== 0 || p.pub_out !== 0) fail('bad_request', 'a transfer does not bring money in or out');
        // out of a joint purse: only by the votes of its rule, and one approved note is paid once
        if ((b as { purse?: unknown }).purse !== undefined) this.votedPurse((b as { purse?: unknown }).purse, merge => purseAct.pay(p.cm[0], merge), null, [p.cm[0]]);
        break;
      case 'shield.mint': {
        // issuance is open (the amount and currency are visible — the reserve is checked against them), the recipient is not
        const c = cur(b.currency), amount = amountOf();
        if (!issuesAsset(this.s, tx.from, c, this.time)) fail('forbidden', 'only an accredited issuer of this asset can issue it');
        if (p.pub_in !== amount || p.pub_out !== 0) fail('bad_request', 'the issuance amount does not match the proof');
        assetIs(c);
        const r = this.s.reserves[c]?.[tx.from];
        if (!r || r.until <= this.time) fail('no_reserve', 'no valid reserve attestation');
        const pos = this.s.issuers[c]?.[tx.from] ?? { position: 0, issued: 0, redeemed: 0 };
        if (pos.position + amount > r!.amount) fail('over_reserve', `issuance beyond the reserve: position ${pos.position}, reserve ${r!.amount}`);
        if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
        (this.s.issuers[c] ??= {})[tx.from] = { position: pos.position + amount, issued: pos.issued + amount, redeemed: pos.redeemed };
        break;
      }
      case 'shield.deposit': {
        const c = cur(b.currency), amount = amountOf();
        if (p.pub_in !== amount || p.pub_out !== 0) fail('bad_request', 'the amount does not match the proof');
        assetIs(c);
        if (this.bal(tx.from, c) < amount) fail('insufficient_funds', 'insufficient funds in the open account');
        if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
        this.move(tx.from, null, amount, c);
        break;
      }
      case 'shield.withdraw': {
        const c = cur(b.currency), amount = amountOf();
        if (!isDid(b.to)) fail('bad_request', 'to: did');
        if (p.pub_out !== amount || p.pub_in !== 0) fail('bad_request', 'the amount does not match the proof');
        assetIs(c);
        if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
        this.move(null, b.to as string, amount, c);
        break;
      }
      case 'shield.redeem': {
        // redemption is open (amount, currency, issuer), the holder is not: they present the preimage of claim to the issuer
        const c = cur(b.currency), amount = amountOf();
        if (!isDid(b.issuer) || !issuesAsset(this.s, b.issuer as string, c, this.time)) fail('bad_request', 'issuer: an accredited issuer of this asset');
        if (typeof b.claim !== 'string' || !/^[0-9a-f]{64}$/.test(b.claim)) fail('bad_request', 'claim: sha256 hex');
        if (p.pub_out !== amount || p.pub_in !== 0) fail('bad_request', 'the amount does not match the proof');
        assetIs(c);
        if (!this.issuesCurrency(b.issuer as string, c)) fail('bad_request', 'issuer: not an issuer of this currency');
        if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
        if ((pool.supply[c] ?? 0) - amount < 0) fail('internal', 'the pool would go below zero');   // before writing: a failure changes nothing
        const pos = this.s.issuers[c]?.[b.issuer as string] ?? { position: 0, issued: 0, redeemed: 0 };
        (this.s.issuers[c] ??= {})[b.issuer as string] = { position: pos.position - amount, issued: pos.issued, redeemed: pos.redeemed + amount };
        this.s.redemptions[id] = { holder: null, claim: b.claim as string, issuer: b.issuer as Did, currency: c, amount, at: this.time, paid_at: null };
        this.emit({ kind: 'redemption', id, state: 'pending', to: [b.issuer as Did] });
        break;
      }
    }
    if (tx.type === 'shield.transfer' && !this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
    // accept: nullifiers, new notes into the tree, accounting of the money in the pool
    if (tx.type !== 'shield.transfer') {
      const c = b.currency as string;
      const next = (pool.supply[c] ?? 0) + p.pub_in - p.pub_out;
      if (next < 0) fail('internal', 'the pool would go below zero');
      pool.supply[c] = next;
    }
    if (pool.size + p.cm.length > POOL_MAX) fail('full', 'the note tree is full');
    for (const nf of p.nf) pool.nullifiers[nf] = true;
    const pu = (b as { purse?: { rule: unknown; seen: string } }).purse, kept = pu ? { at: pu.rule === 'merge' || pu.rule === 'move' ? 0 : 1, v: pu.seen } : null;
    const frontier = pool.frontier.map(unhex);
    const outputs: PoolOutput[] = [];
    p.cm.forEach((cm, i) => {
      const root = appendLeaf(frontier, pool.size, unhex(cm));
      outputs.push({ index: pool.size, cm, note: b.notes![i] as NoteCipher, ...(kept?.at === i ? { seen: { v: kept.v, nf: p.nf } } : {}) });
      pool.size++; pool.root = hex(root); pool.roots[pool.root] = true;
    });
    pool.frontier = frontier.map(hex);
    this.emit({ kind: 'pool', outputs, nullifiers: [...p.nf], to: [], all: true });
  }

  // ---------- shielded escrow (ADR 0009 item 21, spec 05 "Escrow in shielded wallets") ----------
  private poolSpend(nfs: string[], root: string) {
    const pool = this.s.pool;
    if (!pool.roots[root]) fail('bad_request', 'unknown note tree root');
    if (new Set(nfs).size !== nfs.length) fail('double_spend', 'the same note twice');
    for (const nf of nfs) if (pool.nullifiers[nf]) fail('double_spend', 'the note is already spent');
  }
  private poolAppend(nfs: string[], cms: string[], notes: (NoteCipher | null)[], seen: PoolOutput['seen'][] = []) {
    const pool = this.s.pool;
    if (pool.size + cms.length > POOL_MAX) fail('full', 'the note tree is full');   // beyond the capacity the root would lose all notes
    for (const nf of nfs) pool.nullifiers[nf] = true;
    const frontier = pool.frontier.map(unhex);
    const outputs: PoolOutput[] = [];
    cms.forEach((cm, i) => {
      const root = appendLeaf(frontier, pool.size, unhex(cm));
      outputs.push({ index: pool.size, cm, note: notes[i]!, ...(seen[i] ? { seen: seen[i] } : {}) });
      pool.size++; pool.root = hex(root); pool.roots[pool.root] = true;
    });
    pool.frontier = frontier.map(hex);
    this.emit({ kind: 'pool', outputs, nullifiers: [...nfs], to: [], all: true });
  }
  private changeP(e: PEscrow, change: Record<string, unknown>) {
    this.emit({ kind: 'pescrow', id: e.id, change: change as Record<string, Json>, to: [...new Set(Object.values(activeKeys(e)))], all: true });
  }

  /** Check the proof that lines are locked and accept them. The common part of opening and deposit. */
  private lockLines(tx: Tx, id: HashId, e: { id: string; plan: PlanPublic }, funder: string, already: PLine[], check?: (used: number[]) => void, any = false): { lines: PLine[]; min: number; cond: string } {
    const b = tx.body as { proof?: unknown; inputs?: LockInputs; notes?: unknown[]; openings?: unknown[]; copies?: unknown[] };
    const p = b.inputs as LockInputs;
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !Array.isArray(p.nf) || p.nf.length !== 2 || !p.nf.every(isFieldHex) || !isFieldHex(p.cm_change)
      || !Array.isArray(p.line_cm) || p.line_cm.length !== 4 || !p.line_cm.every(isFieldHex) || !isFieldHex(p.escrow)
      || !Array.isArray(p.line_index) || p.line_index.length !== 4 || !p.line_index.every(x => Number.isSafeInteger(x)) || !Number.isSafeInteger(p.total_min) || p.total_min < 0 || !isFieldHex(p.cond)) fail('bad_request', '{ proof, inputs }');
    if (!Array.isArray(b.notes) || b.notes.length !== 1 || !isNoteCipher(b.notes[0])) fail('bad_request', 'notes: [change]');
    if (unhex(p.escrow) !== escrowField(e.id)) fail('bad_request', 'the proof is for another deal');
    const used = p.line_index.filter(x => x !== NO_LINE);
    if (new Set(used).size !== used.length) fail('bad_request', 'the same payout twice');
    const openings = b.openings ?? [];
    if (!Array.isArray(openings) || openings.length > used.length || !openings.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'openings: one per line');
    const copies = b.copies ?? [];
    if (!Array.isArray(copies) || copies.length > used.length || !copies.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'copies: one per line');
    for (const i of used) {
      const f = e.plan.payouts[i] ? funderOf(e.plan, i) : null;
      if (f === null) fail('bad_request', `no payout ${i}`);
      if (!any && f !== funder && f !== '*') fail('forbidden', `payout ${i} is backed by another role`);
      if (already.some(l => l.payout === i && l.funder === funder)) fail('conflict', `payout ${i} is already backed by this role`);
    }
    // the caller's checks come before spending: a failed operation changes nothing (spec 12 §Operation)
    check?.(used);
    const pb = b as { purse?: unknown; plan?: unknown; keys?: unknown; role?: unknown };
    if (pb.purse !== undefined) this.votedPurse(pb.purse, () => purseAct.lock({ escrow: e.id, ...(tx.type === 'shield.escrow.open' ? { plan: pb.plan, keys: pb.keys } : { role: pb.role }), line_cm: p.line_cm, line_index: p.line_index } as never), e.id, p.line_cm.filter((_, k) => p.line_index[k] !== NO_LINE));
    this.poolSpend(p.nf, p.root);
    if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
    this.poolAppend(p.nf, [p.cm_change], b.notes as NoteCipher[], pb.purse !== undefined ? [{ v: (pb.purse as { seen: string }).seen, nf: p.nf }] : []);
    const zero = hex(0n);
    let n = 0;
    const lines = p.line_index.flatMap((i, k) => {
      if (i === NO_LINE) return [];
      const j = n++;
      return [{ payout: i, funder, cm: p.line_cm[k]!, state: 'locked' as LineState, src_cm: zero, at: null, mode: null, opening: (openings[j] as NoteCipher | null | undefined) ?? null, pay: null, ...(copies[j] ? { copy: copies[j] as NoteCipher } : {}) }];
    });
    return { lines, min: p.total_min, cond: p.cond };
  }

  /** The plan of a new deal: structure, roles, groups; signed by the payer's key. Returns the payouts the payer locks. */
  private checkPlan(tx: Tx, plan: PlanPublic, keys: Record<string, Did>, o: { anyOpener?: boolean } = {}): number[] {
    if (!plan || !Array.isArray(plan.payouts) || plan.payouts.length < 1 || plan.payouts.length > MAX_PAYOUTS) fail('bad_request', `plan: from 1 to ${MAX_PAYOUTS} payouts`);
    const pe = planErrors({ mode: 'escrow', ledger: this.s.ledger, payer: plan.payer, currency: 'XXX', payouts: plan.payouts.map(x => ({ ...x, cap: 0 })), refund_all: plan.refund_all,
      ...(plan.forfeit_from ? { forfeit_from: plan.forfeit_from } : {}) } as EscrowPlan, { roles: keys } as unknown as Offer);
    if (pe.length) fail('bad_request', `plan: ${pe.join('; ')}`);
    for (const po of plan.payouts) if (po.move !== undefined && (typeof po.move?.fact !== 'string' || typeof po.move.by !== 'string' || !keys[po.move.by])) fail('bad_request', 'move: { fact, by } — a fact by a role of this deal');
    for (const po of plan.payouts) if (po.move?.hidden !== undefined && (!Number.isSafeInteger(po.move.hidden?.within) || po.move.hidden.within <= 0)) fail('bad_request', 'move.hidden: { within: ms > 0 }');
    for (const po of plan.payouts) if (po.tax !== undefined && !isFieldHex(po.tax)) fail('bad_request', 'tax: the hash of the terms of tax');
    for (const po of plan.payouts) if (po.move?.delegate !== undefined && (po.move.delegate !== true || po.move.hidden)) fail('bad_request', 'move.delegate: true — not together with a hidden move');
    // a pooled deal (all payouts are from anyone's deposits) is opened by a move: the right comes from the source deal's fact (ADR 0094)
    const pooled = plan.payouts.every(p => p.pool);
    for (const p of plan.payouts) if (p.pool !== undefined && (p.pool !== true || p.from_deposit || p.from_deposits || p.amount_from)) fail('bad_request', 'pool: true — without deposits or amounts from a fact');
    if (!(o.anyOpener && pooled) && tx.from !== keys[plan.payer]) fail('forbidden', 'only the deal payer\'s key can lock');
    // the group the plan refers to exists and is not decided yet (the organizer admits to it, group.join)
    const refs = planGroups(plan);
    if (refs.length > 1) fail('bad_request', 'the plan refers to more than one group');
    for (const g of refs) { const x = this.s.groups?.[g]; if (!x) fail('not_found', 'no such group'); if (x!.outcome !== null || x!.decide_at <= this.time) fail('conflict', 'the group is already decided'); }
    if (plan.draw !== undefined) {
      const d = plan.draw, mine = Object.values(keys);
      if (!d || typeof d.role !== 'string' || !Object.hasOwn(keys, d.role) || d.role === plan.payer || !Array.isArray(d.keys) || d.keys.length < 1 || d.keys.length > MAX_CANDIDATES
        || !d.keys.every(isDid) || new Set(d.keys).size !== d.keys.length || d.keys.some(k => mine.includes(k))) fail('bad_request', `draw: { role, keys } — a role of this deal other than the payer, from 1 to ${MAX_CANDIDATES} different keys of the candidates`);
      if (typeof plan.dispute_event !== 'string') fail('bad_request', 'draw: the plan needs dispute_event');
      if (d.appeal !== undefined && (!isAppealTimes(d.appeal) || d.keys.length < 2 || plan.payouts.filter(p => p.to === d.role).length !== 1)) fail('bad_request', 'draw.appeal: { ms, judge_ms }, at least two candidates and one payout to the role');
      if (plan.payouts.some(p => (p.to === d.role && p.move) || p.from_deposit === d.role)) fail('bad_request', 'draw: a payout to the drawn role cannot be moved, and the role backs nothing');
    }
    // on opening, the payer locks their own payouts; payouts from deposits (including the payer's own deposit) are put in later as a deposit
    return plan.payouts.map((_, i) => i).filter(i => !plan.payouts[i]!.from_deposit && !plan.payouts[i]!.from_deposits && !plan.payouts[i]!.pool);
  }

  /**
   * Line move (ADR 0094): the payer of a line of the source deal moves it (or part of it) into the destination deal
   * named by the source deal's fact (the payout's `move`) together with the hash of its plan and keys. The move opens the destination deal
   * (plan, keys — signed by the destination's payer) or makes a role's deposit in one already open. The remainder is a line in the source deal.
   * The money does not leave escrow: whoever has committed cannot take it and fail to settle.
   */
  private moveP(tx: Tx, id: HashId) {
    const b = tx.body as { from?: { escrow?: unknown; line?: unknown }; escrow?: unknown; plan?: PlanPublic; keys?: Record<string, unknown>; role?: unknown;
      proof?: unknown; inputs?: MoveInputs; openings?: unknown[]; rem_opening?: unknown; copies?: unknown[]; rem_copy?: unknown };
    const p = b.inputs as MoveInputs;
    const spend = tx.type === 'shield.escrow.spend';
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.src_escrow) || !Number.isSafeInteger(p.src_index) || !isFieldHex(p.src_line_cm) || !isFieldHex(p.rem_cm) || !isFieldHex(p.escrow)
      || !Array.isArray(p.line_cm) || p.line_cm.length !== 4 || !p.line_cm.every(isFieldHex) || !Array.isArray(p.line_index) || p.line_index.length !== 4 || !p.line_index.every(x => Number.isSafeInteger(x))
      || !Number.isSafeInteger(p.total_min) || p.total_min < 0 || !isFieldHex(p.cond)) fail('bad_request', '{ from, escrow, proof, inputs }');
    if (b.rem_opening !== null && b.rem_opening !== undefined && !isNoteCipher(b.rem_opening)) fail('bad_request', 'rem_opening: the encrypted opening of the remainder');
    if (b.rem_copy !== null && b.rem_copy !== undefined && !isNoteCipher(b.rem_copy)) fail('bad_request', 'rem_copy: the encrypted opening of the remainder for one more reader');
    // source deal: the line is locked, its payout allows a move, the fact has named the destination deal
    const src = typeof b.from?.escrow === 'string' ? this.s.pescrows[b.from.escrow] : undefined;
    if (!src) fail('not_found', 'no such source deal');
    if (src!.state !== 'locked') fail('conflict', 'the source deal is closed');
    if (src!.standing) fail('conflict', STANDS);
    const line = Number.isSafeInteger(b.from?.line) ? src!.lines[b.from!.line as number] : undefined;
    if (!line) fail('bad_request', 'no such line');
    if (line!.state !== 'locked' || src!.done[line!.payout]) fail('conflict', 'the line is no longer locked');
    const po = src!.plan.payouts[line!.payout]!;
    if (!po.move) fail('forbidden', 'the payout does not allow a move');
    if (po.move!.hidden) fail('forbidden', 'this payout can only be moved by a hidden move (shield.move.out)');
    if (spend && !po.move!.delegate) fail('forbidden', 'the payout does not allow spending by the line\'s recipient');
    const f = src!.facts.filter(x => x.fact.event === po.move!.fact && x.fact.role === po.move!.by).at(-1);
    if (!f) fail('conflict', `a move is possible only after the fact ${po.move!.fact}`);
    const moves = (f!.fact.data as { moves?: unknown } | null)?.moves;
    const m = Array.isArray(moves) ? (moves as { escrow?: unknown; terms?: unknown }[]).find(x => x?.escrow === b.escrow) : undefined;
    if (!m || typeof m.terms !== 'string') fail('forbidden', 'the destination deal is not in the source deal\'s fact');
    if (unhex(p.src_escrow) !== escrowField(src!.id) || p.src_index !== line!.payout || p.src_line_cm !== line!.cm) fail('bad_request', 'the proof is for another line');
    const into = this.destOf(tx, b, p, t => t === m!.terms);
    const openings = b.openings ?? [], copies = b.copies ?? [];
    if (!Array.isArray(openings) || openings.length > into.used.length || !openings.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'openings: one per line');
    if (!Array.isArray(copies) || copies.length > into.used.length || !copies.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'copies: one per line');
    if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
    // source: the line is moved, the remainder is a new line of the same payout
    line!.state = 'claimed'; line!.at = this.time;
    src!.lines.push({ payout: line!.payout, funder: line!.funder, cm: p.rem_cm, state: 'locked', src_cm: hex(0n), at: null, mode: null, opening: (b.rem_opening as NoteCipher | null | undefined) ?? null, pay: null,
      ...(b.rem_copy ? { copy: b.rem_copy as NoteCipher } : {}) });
    this.changeP(src!, { kind: 'moved', index: b.from!.line as number, to: b.escrow as string, lines: this.linesView(src!, src!.lines.length - 1) });
    this.intoDest(into, b.escrow as string, b, p, openings, copies);
    this.evaluateP(src!);
  }

  /**
   * The destination deal of a move: open it with the plan named by the fact (termsOk — the hash of the plan and keys is the right one), or a role's deposit
   * (without a role — into a pooled deal) in one already open. The checks come before the state changes.
   */
  private destOf(tx: Tx, b: { escrow?: unknown; plan?: PlanPublic; keys?: Record<string, unknown>; role?: unknown }, p: { escrow: string; line_index: number[] }, termsOk: (terms: string) => boolean) {
    // destination deal: open it with the plan named by the fact, or a role's deposit in one already open with that plan
    if (typeof b.escrow !== 'string' || !HASH_ID_RE.test(b.escrow)) fail('bad_request', 'escrow: the id of the destination deal');
    if (unhex(p.escrow) !== escrowField(b.escrow as string)) fail('bad_request', 'the proof is for another destination deal');
    const dst = this.s.pescrows[b.escrow as string];
    const opening = !dst;
    let funder: string, mine: number[] | null = null;
    if (opening) {
      if (this.s.escrows[b.escrow as string]) fail('conflict', 'an escrow for this deal already exists');
      if (!b.keys || typeof b.keys !== 'object' || !Object.values(b.keys).every(isDid)) fail('bad_request', 'keys: { role: did }');
      if (!termsOk(hashId({ plan: b.plan, keys: b.keys } as unknown as Json))) fail('forbidden', 'the plan and keys of the destination deal are not the ones named by the fact');
      const pp = b.plan as PlanPublic;
      mine = this.checkPlan(tx, pp, b.keys as Record<string, Did>, { anyOpener: true });
      // pooled deal: the lines go into payouts from anyone's deposits, there is no payer
      if (pp.payouts.every(p => p.pool)) { mine = null; funder = '*'; } else funder = pp.payer;
    } else {
      if (dst!.state !== 'locked') fail('conflict', 'the destination deal is closed');
      if (dst!.standing) fail('conflict', STANDS);
      if (!termsOk(hashId({ plan: dst!.plan, keys: dst!.keys } as unknown as Json))) fail('forbidden', 'the destination deal is not the one named by the fact');
      // without a role — a deposit into payouts from anyone's deposits (a pooled deal): the right comes from the source deal's fact
      if (b.role === undefined) funder = '*';
      else { if (typeof b.role !== 'string' || roleKeyOf(dst!, b.role) !== tx.from) fail('forbidden', 'a deposit is made by the key of its role'); funder = b.role as string; }
    }
    const plan = opening ? b.plan as PlanPublic : dst!.plan;
    const used = p.line_index.filter(x => x !== NO_LINE);
    if (!used.length || new Set(used).size !== used.length) fail('bad_request', 'destination lines: at least one, payouts must not repeat');
    for (const i of used) {
      const fd = plan.payouts[i] ? funderOf(plan, i) : null;
      if (fd === null) fail('bad_request', `no payout ${i}`);
      if (fd !== funder && fd !== '*') fail('forbidden', `payout ${i} is backed by another role`);
      if (funder !== '*' && !opening && dst!.lines.some(l => l.payout === i && l.funder === funder)) fail('conflict', `payout ${i} is already backed by this role`);
    }
    if (mine && (used.length !== mine.length || !mine.every(i => used.includes(i)))) fail('bad_request', 'the payer locks exactly their own payouts');
    return { opening, funder: funder!, used, plan, dst };
  }
  private intoDest(into: ReturnType<Machine['destOf']>, escrow: string, b: { keys?: Record<string, unknown> }, p: { line_cm: string[]; line_index: number[]; total_min: number; cond: string }, openings: unknown[], copies: unknown[] = []) {
    const { opening, funder, plan } = into;
    let dst = into.dst;
    let n = 0;
    const lines: PLine[] = p.line_index.flatMap((i, k) => {
      if (i === NO_LINE) return [];
      const j = n++;
      return [{ payout: i, funder, cm: p.line_cm[k]!, state: 'locked' as LineState, src_cm: hex(0n), at: null, mode: null, opening: (openings[j] as NoteCipher | null | undefined) ?? null, pay: null,
        ...(copies[j] ? { copy: copies[j] as NoteCipher } : {}) }];
    });
    const hidden = unhex(p.cond) !== 0n;
    if (opening) {
      dst = { id: escrow, plan, keys: b.keys as Record<string, Did>, funded_at: this.time, facts: [], lines, deposits: [], done: {}, state: 'locked', closure: null, ops: 0,
        ...(hidden ? { lock_cond: p.cond } : {}) };
      this.s.pescrows[dst.id] = dst;
      this.changeP(dst, { kind: 'opened', plan, keys: dst.keys, funded_at: dst.funded_at, lines: this.linesView(dst, 0) });
    } else {
      const from = dst!.lines.length;
      dst!.lines.push(...lines);
      dst!.deposits.push({ role: funder, amount: p.total_min, at: this.time, ...(hidden ? { cond: p.cond } : {}) });
      this.changeP(dst!, { kind: 'deposit', role: funder, min: p.total_min, ...(hidden ? { cond: p.cond } : {}), lines: this.linesView(dst!, from) });
    }
    this.evaluateP(dst!);
  }

  private openP(tx: Tx, id: HashId) {
    const b = tx.body as { escrow?: unknown; plan?: PlanPublic; keys?: Record<string, unknown> };
    if (typeof b.escrow !== 'string' || !HASH_ID_RE.test(b.escrow)) fail('bad_request', 'escrow: the agreement id');
    if (this.s.pescrows[b.escrow as string] || this.s.escrows[b.escrow as string]) fail('conflict', 'an escrow for this deal already exists');
    if (!b.keys || typeof b.keys !== 'object' || !Object.values(b.keys).every(isDid)) fail('bad_request', 'keys: { role: did }');
    const keys = b.keys as Record<string, Did>;
    const plan = b.plan as PlanPublic;
    const mine = this.checkPlan(tx, plan, keys);
    const { lines, cond } = this.lockLines(tx, id, { id: b.escrow as string, plan }, plan.payer, [], used => {
      if (used.length !== mine.length || !mine.every(i => used.includes(i))) fail('bad_request', 'the payer locks exactly their own payouts');
    });
    const e: PEscrow = { id: b.escrow as string, plan, keys, funded_at: this.time, facts: [], lines, deposits: [], done: {}, state: 'locked', closure: null, ops: 0,
      ...(unhex(cond) !== 0n ? { lock_cond: cond } : {}) };
    this.s.pescrows[e.id] = e;
    this.changeP(e, { kind: 'opened', plan, keys, funded_at: e.funded_at, lines: this.linesView(e, 0) });
    this.evaluateP(e);
  }

  /** A party's deposit: its lines for the payouts it backs (arbiter's fee, premium, cover). */
  private depositP(tx: Tx, id: HashId) {
    const b = tx.body as { escrow?: unknown; role?: unknown };
    const e = typeof b.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
    if (!e) fail('not_found', 'no such shielded escrow');
    if (e!.state !== 'locked') fail('conflict', 'the deal is closed');
    if (typeof b.role !== 'string' || roleKeyOf(e!, b.role) !== tx.from) fail('forbidden', 'a deposit is made by the key of its role');
    if ((b as { appeal?: unknown }).appeal !== undefined) return this.appealP(tx, id, e!, b.role as string);
    if (e!.standing) fail('conflict', STANDS);
    let fee = false;
    const { lines, min, cond } = this.lockLines(tx, id, e!, b.role as string, e!.lines, used => {
      if (!used.length) fail('bad_request', 'a deposit without lines');
      fee = !!e!.plan.draw?.appeal && used.some(i => e!.plan.payouts[i]?.to === e!.plan.draw!.role);
    });
    const from = e!.lines.length;
    e!.lines.push(...lines);
    const hidden = unhex(cond) !== 0n;
    e!.deposits.push({ role: b.role as string, amount: min, at: this.time, ...(hidden ? { cond } : {}), ...(fee ? { fee: true as const } : {}) });
    // the proven lower bound of the deposit is visible to the parties: they check the deposited condition against it before acting (ADR 0083);
    // the hidden condition is a hash that the deposit provably meets (ADR 0087)
    this.changeP(e!, { kind: 'deposit', role: b.role as string, min, ...(hidden ? { cond } : {}), lines: this.linesView(e!, from) });
    this.evaluateP(e!);
  }

  private factP(tx: Tx) {
    const fb = tx.body as { fact?: Fact; openings?: unknown } | null;
    const f = fb?.fact;
    const e = typeof f?.agreement === 'string' ? this.s.pescrows[f.agreement] : undefined;
    // openings of the fact's hidden amounts — for those who need them; they are not part of the signed fact
    const op = fb?.openings ?? {};
    if (typeof op !== 'object' || op === null || Array.isArray(op) || !Object.values(op).every(v => Array.isArray(v) && v.length <= 16 && v.every(isNoteCipher))) fail('bad_request', 'openings: { field: [ciphertext] }');
    if (!e || !f) fail('not_found', 'no such shielded escrow');
    if (e!.state !== 'locked') fail('conflict', 'the deal is closed');
    if (typeof f!.role !== 'string' || roleKeyOf(e!, f!.role) !== f!.party) fail('forbidden', 'the fact is not signed with this role\'s key');
    let sig: Uint8Array = new Uint8Array();
    try { sig = fromB64u(f!.sig); } catch { fail('bad_request', 'sig'); }
    if (!verifyBytes(f!.party, sig, factSigningBytes(f!), { live: true, history: keyHistoryOf(this.s, f!.party) })) fail('bad_request', 'the fact\'s signature does not match');
    if (e!.facts.some(x => x.fact.sig === f!.sig)) return;
    const draw = e!.plan.draw, ruling = f!.event === 'ruling' && f!.role === draw?.role, second = ruling && e!.standing?.by !== undefined;
    if (e!.standing && !second) fail('conflict', STANDS);
    if (second) e!.facts = e!.facts.filter(x => x.fact.sig !== e!.appeal!.ruling.fact.sig);       // the second ruling takes the place of the first one; it stays in appeal
    if (f!.event === 'ruling' && e!.facts.some(x => x.fact.event === 'ruling' && x.fact.role === f!.role)) fail('conflict', 'the case has already been ruled on: a second ruling is not allowed');
    if (namesAmount(e!.plan as unknown as EscrowPlan, f!) && e!.facts.some(x => x.fact.event === f!.event && x.fact.role === f!.role)) fail('conflict', 'the amount is already named by this fact: it cannot be named twice');
    const amt = amountFieldErrors(e!.plan as unknown as EscrowPlan, f!, isFieldHex);
    if (amt.length) fail('bad_request', amt.join('; '));
    // the meeting proof in the fact (ADR 0012): another role's signature with its key in this deal, fresh by the network clock
    const cosign = (f!.data as { cosign?: { role?: unknown } } | null)?.cosign;
    if (cosign !== undefined) {
      const role = typeof cosign?.role === 'string' ? cosign.role : '';
      if (role === f!.role) fail('bad_request', 'a meeting is confirmed by the other party');
      const sums = cosignedSumsErrors(e!.plan as unknown as EscrowPlan, f!);
      if (sums.length) fail('bad_request', sums.join('; '));
      const errs = meetingErrors(cosign, { key: roleKeyOf(e!, role), escrow: e!.id, now: this.time, since: e!.funded_at, about: (f!.data as { about?: unknown } | null)?.about, peer: f!.party, ...this.hist });
      if (errs.length) fail('bad_request', errs.join('; '));
    }
    const hide = this.hiddenMoves(e!, f!);
    e!.facts.push({ fact: f!, received_at: this.time });
    this.changeP(e!, { kind: 'fact', fact: f, openings: op });
    if (hide) this.hideLines(e!, hide.payouts, hide.commit, hide.until);
    if (second) { e!.appeal!.outcome = 'ruled'; return this.stands(e!); }
    if (ruling && draw?.appeal && !e!.appeal) {
      e!.standing = { at: this.time, until: this.time + draw.appeal.ms };
      this.changeP(e!, { kind: 'standing', until: e!.standing.until });
      return;
    }
    // the lot is drawn in the next block: whoever made this one already knows its random number
    if (e!.plan.draw && !e!.drawn && f!.event === e!.plan.dispute_event) e!.drawing = true;
    this.evaluateP(e!);
  }

  /** Fill the role of plan.draw by lot with the random number of this block, if the previous one asked for it (spec 12 §Drawing a role). */
  /**
   * An appeal (spec 12 §Appeal, ADR 0164): whoever appeals puts in the fee of one more arbiter in the same operation; the network draws it among the others.
   * The fee is theirs to lose whatever the outcome: a delay is not free.
   */
  private appealP(tx: Tx, id: HashId, e: PEscrow, role: string) {
    const d = e.plan.draw, st = e.standing;
    if ((tx.body as { appeal?: unknown }).appeal !== true) fail('bad_request', 'appeal: true');
    if (!d?.appeal || role === d.role) fail('forbidden', 'a ruling in this deal cannot be appealed');
    if (!st || st.by !== undefined || st.until <= this.time) fail('conflict', 'there is no ruling that can be appealed now');
    const at = e.plan.payouts.findIndex(p => p.to === d!.role), from = e.lines.length;
    const { lines, min } = this.lockLines(tx, id, e, role, [], used => { if (used.length !== 1 || used[0] !== at) fail('bad_request', 'an appeal: one line, the fee of the arbiter'); }, true);
    const paid = e.deposits.filter(x => x.fee).map(x => x.amount);
    if (min < Math.max(1, paid.length ? Math.min(...paid) : 1)) fail('bad_request', 'an appeal costs no less than the first case');
    e.lines.push(...lines.map(l => ({ ...l, appeal: true as const })));
    e.appeal = { key: e.drawn!, ruling: e.facts.filter(x => x.fact.event === 'ruling' && x.fact.role === d!.role).at(-1)!, outcome: null };
    delete e.drawn;
    e.drawing = true;
    e.standing = { at: st!.at, until: this.time + d!.appeal!.judge_ms, by: role };
    this.changeP(e, { kind: 'appealed', role, key: e.appeal.key, until: e.standing.until, min, lines: this.linesView(e, from) });
  }
  /** The wait for an appeal, or for the ruling on it, is over: the ruling stands. The conditions are as at the moment of the first ruling: the wait changes nothing in the deal. */
  private standP(e: PEscrow) {
    const st = e.standing;
    if (!st || st.until > this.time) return;
    if (st.by !== undefined) { e.drawn = e.appeal!.key; e.appeal!.outcome = 'lapsed'; delete e.drawing; }
    this.stands(e);
  }
  private stands(e: PEscrow) {
    const at = e.standing!.at;
    delete e.standing;
    this.changeP(e, { kind: 'stands', outcome: e.appeal?.outcome ?? null, key: e.drawn! });
    this.evaluateP(e, at);
    this.evaluateP(e);
  }
  private drawP(e: PEscrow) {
    if (!e.drawing) return;
    delete e.drawing;
    const { role, keys } = e.plan.draw!;
    e.drawn = drawKey(keys.filter(k => k !== e.appeal?.key), this.s.random, e.id);
    this.changeP(e, { kind: 'drawn', role, key: e.drawn });
  }

  /** The fact of a hidden move (ADR 0095): which payouts it takes out of the deal and where to (commit). An error comes before the fact is accepted. */
  private hiddenMoves(e: PEscrow, f: Fact): { payouts: number[]; commit: string; until: number } | null {
    const payouts = e.plan.payouts.map((po, i) => ({ po, i })).filter(x => x.po.move?.hidden && x.po.move.fact === f.event && x.po.move.by === f.role && !e.done[x.i]).map(x => x.i);
    if (!payouts.length) return null;
    const moves = (f.data as { moves?: unknown } | null)?.moves;
    const commit = Array.isArray(moves) && moves.length === 1 ? (moves[0] as { commit?: unknown } | null)?.commit : undefined;
    if (!isFieldHex(commit)) fail('bad_request', 'hidden move: data.moves = [{ commit }]');
    return { payouts, commit: commit as string, until: this.time + Math.max(...payouts.map(i => e.plan.payouts[i]!.move!.hidden!.within)) };
  }
  /** The payouts' lines leave the deal: each as a leaf of the note tree (line, destination, deadline); the payout is "moved". */
  private hideLines(e: PEscrow, payouts: number[], commit: string, until: number) {
    const lines = e.lines.map((l, index) => ({ l, index })).filter(x => payouts.includes(x.l.payout) && x.l.state === 'locked');
    const leaves = lines.map(x => hex(moveLeaf(unhex(x.l.cm), unhex(commit), until)));
    for (const x of lines) { x.l.state = 'claimed'; x.l.at = this.time; }
    // line → leaf, deadline, destination: a payer who missed the event (was switched off) finds their leaf by the line
    const at0 = this.s.pool.size;
    lines.forEach((x, k) => { (this.s.hidden_lines ??= {})[x.l.cm] = { commit, until, pool_index: at0 + k }; });
    for (const i of payouts) e.done[i] = 'moved';
    const at = this.s.pool.size;
    this.poolAppend([], leaves, leaves.map(() => null));
    this.changeP(e, { kind: 'hidden', commit, until, lines: lines.map((x, k) => ({ index: x.index, cm: x.l.cm, leaf: leaves[k], pool_index: at + k })) });
  }

  /**
   * Hidden move (ADR 0095): the payer spends a leaf of the note tree (the moveout circuit) without naming either the leaf or
   * the source deal. Before the deadline — lines into the destination deal (its terms are those in the leaf), the remainder is a note to oneself;
   * after the deadline (back) — everything is a note to oneself.
   */
  private moveOutP(tx: Tx, id: HashId) {
    const b = tx.body as { escrow?: unknown; plan?: PlanPublic; keys?: Record<string, unknown>; role?: unknown; proof?: unknown; inputs?: MoveOutInputs; openings?: unknown[]; rem_note?: unknown };
    const p = b.inputs as MoveOutInputs;
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !isFieldHex(p.nf) || !isFieldHex(p.escrow) || !isFieldHex(p.terms) || !Number.isSafeInteger(p.until) || (p.back !== 0 && p.back !== 1)
      || !Array.isArray(p.line_cm) || p.line_cm.length !== 4 || !p.line_cm.every(isFieldHex) || !Array.isArray(p.line_index) || p.line_index.length !== 4 || !p.line_index.every(x => Number.isSafeInteger(x))
      || !Number.isSafeInteger(p.total_min) || p.total_min < 0 || !isFieldHex(p.cond) || !isFieldHex(p.rem_cm) || !isNoteCipher(b.rem_note)) fail('bad_request', '{ escrow, proof, inputs, rem_note }');
    this.poolSpend([p.nf], p.root);
    if (p.back === 1) {
      if (unhex(p.escrow) !== 0n || unhex(p.terms) !== 0n || b.escrow !== undefined) fail('bad_request', 'back: without a destination deal');
      if (this.time < p.until) fail('conflict', 'it can be taken back only after the deadline of the move');
      if (p.line_index.some(x => x !== NO_LINE)) fail('bad_request', 'back: without destination lines');
      if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
      this.poolAppend([p.nf], [p.rem_cm], [b.rem_note as NoteCipher]);
      return;
    }
    if (typeof b.escrow !== 'string' || !HASH_ID_RE.test(b.escrow) || unhex(p.escrow) !== escrowField(b.escrow)) fail('bad_request', 'escrow: the id of the destination deal, as in the proof');
    if (this.time >= p.until) fail('conflict', 'the move deadline has passed: take it back (back)');
    const into = this.destOf(tx, b, p, t => escrowField(t) === unhex(p.terms));
    const openings = b.openings ?? [];
    if (!Array.isArray(openings) || openings.length > into.used.length || !openings.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'openings: one per line');
    if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
    this.poolAppend([p.nf], [p.rem_cm], [b.rem_note as NoteCipher]);
    this.intoDest(into, b.escrow as string, b, p, openings);
  }

  private claimP(tx: Tx, id: HashId) {
    const b = tx.body as { escrow?: unknown; line?: unknown; proof?: unknown; inputs?: ClaimInputs; notes?: unknown[]; sealed?: unknown };
    const p = b.inputs as ClaimInputs;
    const e = typeof b.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
    if (!e) fail('not_found', 'no such shielded escrow');
    if (typeof b.proof !== 'string' || !p || !Number.isSafeInteger(p.index) || !isFieldHex(p.line_cm) || (p.mode !== 0 && p.mode !== 1) || !isFieldHex(p.src_cm)
      || !isFieldHex(p.cm_pay) || !isFieldHex(p.cm_rest) || !isFieldHex(p.escrow) || !Number.isSafeInteger(b.line)) fail('bad_request', '{ line, proof, inputs }');
    const line = e!.lines[b.line as number];
    if (!line) fail('bad_request', 'no such line');
    // a taxable payout: the rate table is the network's current one, the third note is the tax to the treasury (ADR 0099)
    const taxed = !!e!.plan.payouts[line!.payout]?.tax, t = p as ClaimInputs & { tax_cm?: unknown; tax_terms?: unknown; cm_tax?: unknown; tax_ct?: unknown; tax_seen?: unknown };
    if (taxed) {
      if (t.tax_cm !== hex(taxCommitment(this.s.tax?.rates ?? []))) fail('bad_request', 'the payout is taxable: the network\'s current rate table is needed (/tax)');
      if (t.tax_terms !== e!.plan.payouts[line!.payout]!.tax) fail('bad_request', 'tax_terms: not those of the plan');
      if (!isFieldHex(t.cm_tax) || !isFieldHex(t.tax_seen)) fail('bad_request', 'cm_tax, tax_seen');
      let ct = '';
      try { ct = taxSealCm(b.sealed as string); } catch { fail('bad_request', 'sealed: the tax note sealed for the treasury'); }
      if (t.tax_ct !== ct) fail('bad_request', 'tax_ct: not the hash of sealed');
    } else if (t.tax_cm !== undefined || t.tax_terms !== undefined || t.cm_tax !== undefined || t.tax_ct !== undefined || t.tax_seen !== undefined || b.sealed !== undefined) fail('bad_request', 'the payout is not taxable');
    if (!Array.isArray(b.notes) || b.notes.length !== 2 || !b.notes.every(isNoteCipher)) fail('bad_request', 'notes[2]');
    if (unhex(p.escrow) !== escrowField(e!.id) || p.line_cm !== line!.cm || p.index !== line!.payout) fail('bad_request', 'the proof is for another line');
    if (line!.state === 'released') { if (p.mode !== 0 || p.src_cm !== line!.src_cm) fail('bad_request', 'the payout is not according to the conditions'); }
    else if (line!.state === 'refundable') { if (p.mode !== 1) fail('bad_request', 'the line is refunded to whoever put it in'); }
    else fail('conflict', line!.state === 'claimed' ? 'the line is already claimed' : 'the line\'s conditions are not met yet');
    // the recipient of a payout to the drawn role is the seat, whose secret all the parties know: only the drawn one may take it
    const drawn = p.mode === 0 && e!.plan.draw?.role === e!.plan.payouts[line!.payout]!.to;
    if (p.drawn !== (drawn ? 1 : 0) || !isFieldHex(p.pay_seen) || !isFieldHex(p.rest_seen)) fail('bad_request', 'drawn, pay_seen, rest_seen');
    if (drawn && tx.from !== (line!.appeal ? e!.drawn : e!.appeal?.key ?? e!.drawn)) fail('forbidden', 'the payout of a role filled by lot is claimed with the drawn key');
    if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
    this.poolAppend([], taxed ? [p.cm_pay, p.cm_rest, t.cm_tax as string] : [p.cm_pay, p.cm_rest], [...b.notes as NoteCipher[], ...(taxed ? [null] : [])], [drawn ? undefined : { v: p.pay_seen, line: line!.cm, side: 1, escrow: p.escrow, payout: p.index }, { v: p.rest_seen, line: line!.cm, side: 2, escrow: p.escrow, payout: p.index },
      ...(taxed ? [{ v: t.tax_seen as string, line: line!.cm, tax: b.sealed as string }] : [])]);
    line!.state = 'claimed'; line!.at = this.time; line!.pay = p.mode === 0 ? p.cm_pay : null;
    if (taxed && p.mode === 0) line!.tax_cm = t.tax_cm as string;
    this.changeP(e!, { kind: 'claimed', index: b.line as number, cm: line!.cm, pay: line!.pay });
    this.closeIfDone(e!);
  }

  /** A change of a stake — to everybody it concerns. */
  private tellStake(st: Stake) { this.emit({ kind: 'stake', id: st.id, state: st.state, to: [...new Set([st.party, st.beneficiary, ...(st.terms?.judges ?? []), ...(st.accused ? [st.accused.to] : [])])] }); }
  private endAccusation(st: Stake, outcome: 'taken' | 'dismissed' | 'lapsed') {
    const a = st.accused!;
    delete st.accused;
    st.last = { id: a.id, outcome, at: this.time };
    if (outcome === 'taken') {
      const amount = Math.min(a.amount, st.amount);
      this.move(null, a.to, amount, st.currency);
      st.amount -= amount; st.taken = (st.taken ?? 0) + amount;
      if (!st.amount) st.state = 'slashed';
    }
    this.tellStake(st);
    this.returnStake(st);
  }
  /** The time from asking for the return is over and nobody is accusing: the rest goes back. */
  private returnStake(st: Stake) {
    if (st.state !== 'locked' || st.accused || st.leaving === undefined || st.leaving > this.time) return;
    st.state = 'released';
    this.move(null, st.party, st.amount, st.currency);
    this.tellStake(st);
  }
  private closeIfDone(e: PEscrow) {
    if (e.state !== 'locked' || !e.lines.every(l => l.state === 'claimed') || e.plan.payouts.some((_, i) => !e.done[i])) return;
    e.state = 'closed';
    const has = (ev?: string) => !!ev && e.facts.some(f => f.fact.event === ev);
    const ruling = e.facts.filter(f => f.fact.event === 'ruling' && f.fact.role === 'arbiter').at(-1);
    const { forfeit, unpaid } = (ruling?.fact.data ?? {}) as { forfeit?: unknown; unpaid?: unknown };
    const settlers = new Set(e.facts.filter(f => f.fact.event === e.plan.settlement_event).map(f => f.fact.role));
    // the closure certificate (spec 07): the roles are one-time keys, there are no amounts; validators sign it
    e.closure = { v: 1, chain: this.s.ledger, agreement: e.id, keys: activeKeys(e), refunded: Object.values(e.done).every(x => x === 'refunded'),
      disputed: has(e.plan.dispute_event), ruled: !!ruling, settled_by_agreement: !!e.plan.settlement_event && settlers.size >= 2,
      forfeit: Array.isArray(forfeit) ? forfeit.filter((x): x is string => typeof x === 'string') : [],
      ...(Array.isArray(unpaid) && unpaid.length ? { unpaid: unpaid.filter((x): x is string => typeof x === 'string') } : {}), ...(e.appeal?.outcome === 'ruled' ? { appealed: e.appeal.key } : {}), closed_at: this.time } as unknown as Json;
    this.changeP(e, { kind: 'closed', closure: e.closure });
  }

  private linesView(e: PEscrow, from: number) {
    return e.lines.slice(from).map((l, k) => ({ index: from + k, payout: l.payout, funder: l.funder, cm: l.cm, opening: l.opening, ...(l.copy ? { copy: l.copy } : {}), ...(l.appeal ? { appeal: true } : {}) }));
  }

  private mark(e: PEscrow, l: PLine, mode: 0 | 1, src = hex(0n)) {
    l.state = mode === 0 ? 'released' : 'refundable'; l.mode = mode; l.at = this.time; if (mode === 0) l.src_cm = src;
    if (mode === 0 && !e.drawn && e.plan.draw?.role === e.plan.payouts[l.payout]!.to) e.drawing = true;   // a payout with nobody to take it: fill the role
    this.changeP(e, { kind: mode === 0 ? 'released' : 'refundable', index: e.lines.indexOf(l), cm: l.cm, src_cm: l.src_cm });
  }

  /**
   * The conditions of a shielded escrow: the network only marks which line can be claimed. The parties claim the money.
   * A payout from deposits is made by one line: the deposit of the role from forfeit_from (the losing one), otherwise the first one made;
   * the payout's other lines are refunded to those who put them in.
   */
  // ---------- common facts (spec 12 §Common facts, ADR 0112) ----------
  /** Posted once: a correction would change what has already been paid by it. Every deal that refers to it is settled in the same block. */
  private postFact(tx: Tx) {
    const b = tx.body as { topic?: unknown; values?: unknown };
    if (typeof b.topic !== 'string' || !HASH_ID_RE.test(b.topic)) fail('bad_request', 'topic: id');
    const topic = b.topic as string, es = b.values && typeof b.values === 'object' && !Array.isArray(b.values) ? Object.entries(b.values) : null;
    if (!es || es.length > 8 || es.some(([k, v]) => !/^[a-z][a-z0-9_]{0,31}$/.test(k) || !Number.isSafeInteger(v) || (v as number) < 0)) fail('bad_request', 'values: up to 8 whole numbers ≥ 0 by name');
    const mine = (this.s.posted ??= {})[tx.from] ??= {};
    if (mine[topic]) fail('conflict', 'this fact is already posted');
    const values = Object.fromEntries(es!) as Record<string, number>;
    mine[topic] = { values, at: this.time };
    this.emit({ kind: 'posted', by: tx.from, topic, values, to: [], all: true });
    const refers = (p: { refund_all: unknown; payouts: { release: unknown; cancel?: unknown }[] }) => [p.refund_all, ...p.payouts.flatMap(x => [x.release, x.cancel])].some(c => postedRefs(c as Cond | undefined).some(r => r.by === tx.from && r.topic === topic));
    for (const e of Object.values(this.s.escrows)) if (e.state === 'locked' && refers(e.plan)) this.evaluate(e);
    for (const e of Object.values(this.s.pescrows)) if (e.state === 'locked' && refers(e.plan)) { this.changeP(e, { kind: 'posted', by: tx.from, topic, values }); this.evaluateP(e); }
  }
  private posted = (by: Did, topic: string): PostedFact | null => this.s.posted?.[by]?.[topic] ?? null;

  // ---------- joint purse (spec 12 §Joint purse, ADR 0127) ----------
  private purseTerms(b: Record<string, unknown>) {
    const e = purseErrors(b);
    if (e.length) fail('bad_request', `purse: ${e.join('; ')}`);
    return { members: b.members as Did[], rules: b.rules as PurseRule[], change: b.change as PurseState['change'] };
  }
  private openPurse(tx: Tx, id: HashId) {
    const terms = this.purseTerms(tx.body as Record<string, unknown>);
    (this.s.purses ??= {})[id] = { ...terms, n: 0, used: {}, paid: {}, spent: 0 };
    this.emit({ kind: 'purse', purse: id, change: 'opened', by: [], rule: null, escrow: null, cms: [], to: terms.members, all: true });
  }
  /** The votes under this act: different members of the list, at least min, each signature by the member's present key. */
  private countVotes(id: string, p: PurseState, act: Json, votes: unknown, who: { of: Did[]; min: number }): Did[] {
    if (!Array.isArray(votes) || votes.length > MAX_PURSE_VOTES) fail('bad_request', 'votes: a list');
    const bytes = purseVoteBytes(this.s.chain, id, p.n, act), by = new Set<Did>();
    for (const v of votes as { by?: unknown; sig?: unknown }[]) {
      if (!isDid(v?.by) || typeof v.sig !== 'string' || !who.of.includes(v.by as Did) || by.has(v.by as Did)) fail('forbidden', 'a vote is not from a member this rule names, or is counted twice');
      let ok = false;
      try { ok = verifyBytes(v.by as Did, fromB64u(v.sig as string), bytes, { live: true, history: keyHistoryOf(this.s, v.by as Did) }); } catch { ok = false; }
      if (!ok) fail('forbidden', 'a vote is for something else');
      by.add(v.by as Did);
    }
    if (by.size < who.min) fail('forbidden', `the purse needs ${who.min} votes, there are ${by.size}`);
    return [...by];
  }
  private changePurse(tx: Tx) {
    const b = tx.body as Record<string, unknown>, id = b.purse as string, p = typeof id === 'string' ? this.s.purses?.[id] : undefined;
    if (!p) fail('not_found', 'no such purse');
    if ('weights' in p!.change) fail('forbidden', 'the members of this purse decide by a motion');
    if (p!.moved) fail('conflict', 'the purse has been replaced');
    const terms = this.purseTerms(b), by = this.countVotes(id, p!, purseAct.change(terms), b.votes, p!.change as { of: Did[]; min: number });
    this.setTerms(id, p!, terms, by);
  }
  /**
   * How often the new rules have already been used: a rule with the same hidden limit is the same right, whoever may use it now; without a
   * limit — the one that stays as it was. So a right for once does not come back with a change elsewhere.
   */
  private usedBy(p: PurseState, rules: PurseRule[]): Record<string, number[]> {
    const used: Record<string, number[]> = {}, key = (r: PurseRule) => r.limit ?? canonicalString(r as unknown as Json), before = new Map<string, number[]>();
    p.rules.forEach((r, i) => { const u = p.used[String(i)]; if (u) before.set(key(r), [...(before.get(key(r)) ?? []), ...u].sort((a, b) => a - b)); });
    rules.forEach((r, i) => { const u = before.get(key(r)); if (u) used[String(i)] = [...u]; });
    return used;
  }
  private setTerms(id: string, p: PurseState, terms: PurseTerms, by: Did[]) {
    const was = p.members;
    const used = this.usedBy(p, terms.rules);
    // votes given before the change are for the former rules: they no longer count
    this.s.purses![id] = { ...terms, n: p.n + 1, used, paid: p.paid, spent: p.spent };
    this.termsChanged(id, was, terms.members, by);
  }
  private termsChanged(id: string, was: Did[], now: Did[], by: Did[]) {
    for (const [mid, m] of Object.entries(this.s.motions ?? {})) if (m.purse === id && m.state === 'open') { m.state = 'void'; this.tellMotion(mid, m); }
    this.emit({ kind: 'purse', purse: id, change: 'changed', by, rule: null, escrow: null, cms: [], to: [...new Set([...was, ...now])], all: true });
  }
  /** The purse that replaces this one: opened already, nobody has changed its terms, some of the members are the same. */
  private heir(id: string, move: PurseMove): PurseState | null {
    const q = this.s.purses?.[move.purse], p = this.s.purses![id]!;
    return q && move.purse !== id && q.n === 0 && !q.moved && !q.spent && q.members.some(d => p.members.includes(d)) ? q : null;
  }
  /** The money of the purse goes to the heir and nowhere else; those who are not in the heir have no vote here any more. */
  private replace(id: string, move: PurseMove): boolean {
    const p = this.s.purses![id]!, q = this.heir(id, move);
    if (!q) return false;
    const members = p.members.filter(d => q.members.includes(d));
    q.used = this.usedBy(p, q.rules);
    this.s.purses![id] = { members, rules: [], change: { of: members, min: 1 }, n: p.n + 1, used: {}, paid: p.paid, spent: p.spent, moved: { purse: move.purse, to: hex(purseOwner(unhex(move.base), move.purse)) } };
    this.termsChanged(id, p.members, members, []);
    return true;
  }
  // ---------- the members' assembly (spec 12 §Assembly, ADR 0130) ----------
  // ---------- will (spec 12 §Will, ADR 0133) ----------
  private tellWill(id: string, w: WillState, state: WillState['state'] | 'handed' = w.state) { this.emit({ kind: 'will', will: id, state, at: w.at, to: [w.key, w.registry], all: true }); }
  /** Set a will or change it: by its one-time key. Changing it means the owner is alive: whatever was going on stops. */
  private setWill(tx: Tx) {
    const b = tx.body as Record<string, unknown>, id = b.will, old = isFieldHex(id) ? this.s.wills?.[id] : undefined;
    if (!isFieldHex(id) || unhex(id) === 0n) fail('bad_request', 'will: a field element, not zero');
    if (tx.type === 'will.open' ? old : !old) fail(old ? 'conflict' : 'not_found', old ? 'there is already such a will' : 'no such will');
    if (old && old.key !== tx.from) fail('forbidden', 'a will is changed by its own key');
    const e = willErrors(b);
    if (e.length) fail('bad_request', e.join('; '));
    const t = b as unknown as WillTerms;
    const w: WillState = { key: tx.from, registry: t.registry, terms: t.terms, wait: t.wait, seal: t.seal, letters: [...t.letters], keys: t.keys.map(k => ({ ...k })), state: 'set', at: null, handed: null };
    (this.s.wills ??= {})[id as string] = w;
    this.tellWill(id as string, w);
  }
  private moveWill(tx: Tx) {
    const b = tx.body as Record<string, unknown>, id = b.will as string, w = typeof id === 'string' ? this.s.wills?.[id] : undefined;
    if (!w) fail('not_found', 'no such will');
    if (tx.type === 'will.alive') {
      // the owner objects, or the registry corrects its mistake
      if (tx.from !== w!.key && tx.from !== w!.registry) fail('forbidden', 'only the owner or the registry named in the will');
      if (w!.state === 'set') fail('conflict', 'the will is not being opened');
      w!.state = 'set'; w!.at = null;
      return this.tellWill(id, w!);
    }
    if (tx.type === 'will.due') {
      if (tx.from !== w!.registry) fail('forbidden', 'only the registry named in the will');
      if (w!.state !== 'set') fail('conflict', `the will is already ${w!.state}`);
      if (w!.terms === null) fail('conflict', 'the will is withdrawn');
      w!.state = 'due'; w!.at = this.time + w!.wait;
      return this.tellWill(id, w!);
    }
    if (w!.state !== 'open') fail('conflict', 'the will is not open');
    if (w!.handed !== null) fail('conflict', 'the letters have already been handed over');
    if (!sealFits(w!.seal, b.key)) fail('bad_request', 'key: not the one the letters are sealed with');
    w!.handed = b.key as string;
    this.tellWill(id, w!, 'handed');
  }
  /** An heir takes a share of notes left under an open will. From the first share on the notes are spent for everybody but the other heirs. */
  private takeUnderWill(tx: Tx) {
    const b = tx.body as { proof?: unknown; inputs?: TakeInputs; notes?: unknown[] }, p = b.inputs as TakeInputs, pool = this.s.pool;
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !Array.isArray(p.nf) || p.nf.length !== 4 || !p.nf.every(isFieldHex) || !isFieldHex(p.will) || !isFieldHex(p.terms)
      || !Number.isSafeInteger(p.heir) || p.heir < 0 || p.heir >= MAX_HEIRS || !Array.isArray(p.cm) || p.cm.length !== 1 || !isFieldHex(p.cm[0]) || !Array.isArray(b.notes) || b.notes.length !== 1 || !isNoteCipher(b.notes[0])) fail('bad_request', '{ proof, inputs, notes[1] }');
    const w = this.s.wills?.[p.will];
    if (!w) fail('not_found', 'no such will');
    if (w!.state !== 'open') fail('forbidden', 'the will is not open');
    if (w!.terms !== p.terms) fail('bad_request', 'the shares are not those of the will');
    if (!pool.roots[p.root]) fail('bad_request', 'unknown note tree root');
    if (new Set(p.nf).size !== 4) fail('double_spend', 'the same note twice');
    const bit = 1 << p.heir, taken = (this.s.will_notes ??= {});
    for (const nf of p.nf) {
      if (pool.nullifiers[nf] && taken[nf] === undefined) fail('double_spend', 'the note is already spent');
      if ((taken[nf] ?? 0) & bit) fail('double_spend', 'this share is already taken');
    }
    const fresh = p.nf.filter(nf => taken[nf] === undefined);
    for (const nf of p.nf) taken[nf] = (taken[nf] ?? 0) | bit;
    this.poolAppend(fresh, [...p.cm], b.notes as NoteCipher[]);
  }

  private tellMotion(id: string, m: PurseMotion) { this.emit({ kind: 'motion', motion: id, purse: m.purse, state: m.state, yes: m.yes, no: m.no, to: this.s.purses![m.purse]!.members, all: true }); }
  private openMotion(tx: Tx, id: HashId) {
    const b = tx.body as Record<string, unknown>, purse = b.purse as string, p = typeof purse === 'string' ? this.s.purses?.[purse] : undefined;
    if (!p) fail('not_found', 'no such purse');
    if (p!.moved) fail('conflict', 'the purse has been replaced');
    if (!('weights' in p!.change)) fail('bad_request', 'this purse has no assembly');
    if (typeof b.note !== 'string' || !HASH_ID_RE.test(b.note)) fail('bad_request', 'note: the hash of the text');
    if (!Number.isSafeInteger(b.close_at) || (b.close_at as number) <= this.time) fail('bad_request', 'close_at: after now');
    const move = b.move as PurseMove | undefined;
    if (move !== undefined && (b.terms !== null || typeof move?.purse !== 'string' || !isFieldHex(move.base) || Object.keys(move).length !== 2 || !this.heir(purse, move))) fail('bad_request', 'move: { purse, base } of an untouched purse with some of the same members, terms: null');
    const terms = b.terms === null ? null : this.purseTerms((b.terms ?? {}) as Record<string, unknown>), act = { terms, ...(move ? { move } : {}), note: b.note as string, close_at: b.close_at as number };
    const [by] = this.countVotes(purse, p!, purseAct.motion(act), [b.vote], { of: p!.members, min: 1 });
    if (Object.values(this.s.motions ?? {}).filter(m => m.purse === purse && m.state === 'open').length >= MAX_OPEN_MOTIONS) fail('conflict', 'too many open motions');
    const m: PurseMotion = { purse, n: p!.n, ...act, by: by!, opened_at: this.time, voted: {}, yes: 0, no: 0, state: 'open' };
    (this.s.motions ??= {})[id] = m;
    this.castMotion(id, m, by!, true);                                       // whoever proposes is for it
  }
  private voteMotion(tx: Tx) {
    const b = tx.body as Record<string, unknown>, id = b.motion as string, m = typeof id === 'string' ? this.s.motions?.[id] : undefined;
    if (!m) fail('not_found', 'no such motion');
    if (typeof b.yes !== 'boolean') fail('bad_request', 'yes: true or false');
    if (m!.state !== 'open') fail('conflict', `the motion is ${m!.state}`);
    const p = this.s.purses![m!.purse]!, [by] = this.countVotes(m!.purse, p, purseAct.vote(id, b.yes as boolean), [b.vote], { of: p.members, min: 1 });
    if (m!.voted[by!] !== undefined) fail('conflict', 'this member has already voted');
    this.castMotion(id, m!, by!, b.yes as boolean);
  }
  /** Decided as soon as the rest of the votes cannot change it. */
  private castMotion(id: string, m: PurseMotion, by: Did, yes: boolean) {
    const p = this.s.purses![m.purse]!, { weights, bp } = p.change as { weights: number[]; bp: number }, all = weights.reduce((s, x) => s + x, 0), w = weights[p.members.indexOf(by)]!;
    m.voted[by] = yes;
    if (yes) m.yes += w; else m.no += w;
    if (m.yes * 10_000 > all * bp) m.state = 'adopted';
    else if ((all - m.no) * 10_000 <= all * bp) m.state = 'rejected';
    if (m.state === 'adopted' && m.move && !this.replace(m.purse, m.move)) m.state = 'void';     // the heir is not what it was when proposed
    this.tellMotion(id, m);
    if (m.state === 'adopted' && m.terms) this.setTerms(m.purse, p, m.terms, []);
  }

  /** Money leaves a purse: the rule, its limit and pace, the votes for exactly these outputs. merge — the purse's own notes put together. */
  private votedPurse(raw: unknown, act: (merge: boolean) => Json, escrow: string | null, cms: string[]) {
    const b = (raw ?? {}) as { id?: unknown; rule?: unknown; limit?: unknown; votes?: unknown; to?: unknown; seen?: unknown };
    const id = b.id as string, p = typeof id === 'string' ? this.s.purses?.[id] : undefined;
    if (!p) fail('not_found', 'no such purse');
    if (!isFieldHex(b.seen)) fail('bad_request', 'seen: the amount that stays with the members, masked');
    if (p!.moved) {
      if (b.rule !== 'move' || escrow !== null || b.limit !== hex(PURSE_MOVE) || b.to !== p!.moved.to) fail('forbidden', 'the purse has been replaced: its money only moves to the new one');
      this.countVotes(id, p!, purseAct.move(cms[0]!), b.votes, { of: p!.members, min: 1 });
      return;
    }
    if (b.to !== undefined) fail('bad_request', 'to: only for a purse that has been replaced');
    if (b.rule === 'merge' && escrow === null) {
      if (b.limit !== hex(PURSE_MERGE)) fail('bad_request', 'limit: a merge');
      this.countVotes(id, p!, act(true), b.votes, { of: p!.members, min: 1 });
      return;
    }
    const rule = Number.isSafeInteger(b.rule) ? p!.rules[b.rule as number] : undefined;
    if (!rule) fail('bad_request', 'no such rule of the purse');
    if (b.limit !== (rule!.limit ?? hex(0n))) fail('bad_request', 'limit: not the one of the rule');
    const by = this.countVotes(id, p!, act(false), b.votes, rule!);
    if (escrow === null) {
      if (p!.paid[cms[0]!]) fail('conflict', 'this payment has already been made');
      p!.paid[cms[0]!] = true;
    }
    p!.spent++;
    if (rule!.per) {
      const from = this.time - rule!.per.ms, recent = (p!.used[String(b.rule)] ?? []).filter(t => t > from);
      if (recent.length >= rule!.per.count) fail('conflict', 'the rule has been used as many times as it allows for now');
      p!.used[String(b.rule)] = [...recent, this.time];
    }
    this.emit({ kind: 'purse', purse: id, change: 'spent', by, rule: b.rule as number, escrow, cms, to: p!.members, all: true });
  }

  // ---------- threshold groups (spec 12 §Groups, ADR 0088) ----------
  private openGroup(tx: Tx) {
    const b = tx.body as { group?: unknown; min?: unknown; max?: unknown; decide_at?: unknown; target?: unknown; currency?: unknown };
    if (typeof b.group !== 'string' || !HASH_ID_RE.test(b.group)) fail('bad_request', 'group: id');
    if (this.s.groups?.[b.group as string]) fail('conflict', 'such a group already exists');
    if (!Number.isSafeInteger(b.min) || !Number.isSafeInteger(b.max) || (b.min as number) < 1 || (b.max as number) < (b.min as number) || (b.max as number) > 10_000) fail('bad_request', '{ min, max }: 1 ≤ min ≤ max ≤ 10000');
    if (b.target !== undefined && (!Number.isSafeInteger(b.target) || (b.target as number) < 1 || !isAssetCode(b.currency))) fail('bad_request', '{ target, currency }: an amount ≥ 1 and an asset code');
    if (!Number.isSafeInteger(b.decide_at) || (b.decide_at as number) <= this.time) fail('bad_request', 'decide_at: later than the network time');
    (this.s.groups ??= {})[b.group as string] = { owner: tx.from, min: b.min as number, max: b.max as number, decide_at: b.decide_at as number, members: [], outcome: null, count: null, at: this.time,
      ...(b.target !== undefined ? { target: b.target as number, currency: b.currency as string, proofs: {} } : {}) };
  }
  /** Whether the deal counts towards the group right now (not refunded, nothing paid back). */
  private active(id: string) { const e = this.s.pescrows[id]; return !!e && !Object.values(e.done).includes('refunded'); }
  private joinGroup(tx: Tx) {
    const b = tx.body as { group?: unknown; escrow?: unknown };
    const g = typeof b.group === 'string' ? this.s.groups?.[b.group] : undefined;
    if (!g) fail('not_found', 'no such group');
    if (tx.from !== g!.owner) fail('forbidden', 'only the group\'s organizer can admit to it');
    if (g!.outcome !== null || g!.decide_at <= this.time) fail('conflict', 'the group is already decided');
    const e = typeof b.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
    if (!e) fail('not_found', 'no such shielded escrow');
    if (!planGroups(e!.plan).includes(b.group as string)) fail('bad_request', 'the deal\'s plan does not refer to this group');
    if (g!.members.includes(e!.id)) fail('conflict', 'the deal is already in the group');
    if (e!.state !== 'locked' || !this.active(e!.id)) fail('conflict', 'the deal is already refunded');
    const count = g!.members.filter(m => this.active(m)).length;
    if (count >= g!.max) fail('conflict', 'the group is full');
    // a group by amount: only a deal with a hidden lock condition counts — its amount will be proven by group.sum
    if (g!.target !== undefined && !e!.lock_cond) fail('bad_request', 'a group by amount admits only a lock with a hidden condition');
    g!.members.push(e!.id);
    this.changeP(e!, { kind: 'joined', group: b.group as string, count: count + 1 });
  }
  /**
   * A proof of the amount of a group's batch: the listed deals of the group have hidden lock conditions in the group's currency, and
   * the sum of their minimum amounts is not below the batch threshold floor (the groupsum circuit). There can be any number of batches, deals do not
   * repeat across them; the target is met if the sum of the thresholds of valid batches is not below the target. The network learns neither the contributions' amounts nor
   * the batches' amounts — only the thresholds. A new proof of a batch replaces the previous one and removes batches with the same deals;
   * a refund of a deal invalidates its batch.
   */
  private sumGroup(tx: Tx, id: HashId) {
    const b = tx.body as { group?: unknown; batch?: unknown; members?: unknown; inputs?: { cond?: unknown; asset?: unknown; floor?: unknown } };
    const g = typeof b.group === 'string' ? this.s.groups?.[b.group] : undefined;
    if (!g) fail('not_found', 'no such group');
    if (tx.from !== g!.owner) fail('forbidden', 'the amount is proven by the group\'s organizer');
    if (g!.target === undefined) fail('bad_request', 'the group is not by amount');
    if (g!.outcome !== null || g!.decide_at <= this.time) fail('conflict', 'the group is already decided');
    const m = b.members;
    if (!Array.isArray(m) || m.length < 1 || m.length > GROUP_N || new Set(m).size !== m.length) fail('bad_request', `members: from 1 to ${GROUP_N} different deals`);
    const ms = m as string[];
    if (!Number.isSafeInteger(b.batch) || (b.batch as number) < 0 || (b.batch as number) >= 1000) fail('bad_request', 'batch: batch number 0…999');
    const batch = String(b.batch);
    for (const x of ms) if (typeof x !== 'string' || !g!.members.includes(x) || !this.active(x)) fail('conflict', 'the deal does not count towards the group');
    const cond = b.inputs?.cond;
    if (!Array.isArray(cond) || cond.length !== GROUP_N || !ms.every((x, i) => cond[i] === this.s.pescrows[x]!.lock_cond) || cond.slice(ms.length).some(c => c !== hex(0n))) fail('bad_request', 'inputs.cond: the deals\' conditions in order, the rest zero');
    if (b.inputs?.asset !== hex(assetField(g!.currency!))) fail('bad_request', 'inputs.asset: the group\'s currency');
    if (!Number.isSafeInteger(b.inputs?.floor) || (b.inputs!.floor as number) < 1 || (b.inputs!.floor as number) > g!.target!) fail('bad_request', 'inputs.floor: the batch threshold, from 1 to the target');
    if (!this.proofOk(id)) fail('bad_proof', 'the proof does not verify');
    // previous batches with the same deals are removed: a deal is in at most one batch (the organizer rearranges the batches)
    for (const [k, x] of Object.entries(g!.proofs ?? {})) if (k !== batch && x.members.some(y => ms.includes(y))) delete g!.proofs![k];
    (g!.proofs ??= {})[batch] = { members: ms, floor: b.inputs!.floor as number };
  }

  /** At the moment of decision: how many admitted deals count towards the group — the outcome is fixed and reported to each. */
  private decideGroups() {
    for (const [id, g] of Object.entries(this.s.groups ?? {})) {
      if (g.outcome !== null || g.decide_at > this.time) continue;
      const count = g.members.filter(m => this.active(m)).length;
      // by amount: the thresholds of batches whose deals all still count add up to no less than the target
      const summed = g.target === undefined || Object.values(g.proofs ?? {}).filter(p => p.members.every(m => this.active(m))).reduce((s, p) => s + p.floor, 0) >= g.target;
      g.outcome = count >= g.min && summed ? 'reached' : 'failed'; g.count = count;
      for (const m of g.members) { const e = this.s.pescrows[m]; if (e) this.changeP(e, { kind: 'group', group: id, outcome: g.outcome, count }); }
    }
  }
  /** The group outcomes for this deal: reached only if it is admitted and counted; decided without it — failed. */
  private groupsFor(e: PEscrow): GroupOutcomes {
    const out: GroupOutcomes = {};
    for (const id of planGroups(e.plan)) {
      const g = this.s.groups?.[id];
      out[id] = !g || g.outcome === null ? null : g.outcome === 'reached' && g.members.includes(e.id) ? 'reached' : 'failed';
    }
    return out;
  }

  evaluateP(e: PEscrow, now = this.time) {
    if (e.state !== 'locked' || e.standing) return;
    const deps = e.deposits.map(d => ({ role: d.role, amount: d.amount, ...(d.cond ? { cond: d.cond } : {}) })), groups = this.groupsFor(e);
    const decided = (n: number): PayoutOutcome | null => { const d = e.done[n]; return d === 'released' || d === 'cancelled' ? d : null; };
    if (!Object.values(e.done).includes('released') && evalCond(e.plan.refund_all, e.facts, e.funded_at, now, deps, groups, this.posted)) {
      e.plan.payouts.forEach((_, i) => { if (!e.done[i]) e.done[i] = 'refunded'; });
    } else {
      e.plan.payouts.forEach((po, i) => {
        if (e.done[i]) return;
        if (evalCond(po.release, e.facts, e.funded_at, now, deps, groups, this.posted, decided)) e.done[i] = 'released';
        else if (po.cancel && evalCond(po.cancel, e.facts, e.funded_at, now, deps, groups, this.posted, decided)) e.done[i] = 'cancelled';
      });
    }
    const forfeit = e.plan.forfeit_from ? forfeitedRoles(e.plan as unknown as EscrowPlan, e.facts) : [];
    e.plan.payouts.forEach((po, i) => {
      const d = e.done[i];
      if (!d) return;
      const mine = e.lines.filter(l => l.payout === i && !l.appeal);
      const open = mine.filter(l => l.state === 'locked');
      if (!open.length) return;
      // a pooled payout: all lines go to the recipient
      if (d === 'released' && po.pool) for (const l of open) this.mark(e, l, 0);
      else if (d === 'released' && !mine.some(l => l.mode === 0)) {
        const payer = open.find(l => forfeit.includes(l.funder)) ?? open[0]!;
        this.mark(e, payer, 0, this.sourceCm(e, po.amount_from));
        for (const l of open) if (l !== payer) this.mark(e, l, 1);
      } else for (const l of open) this.mark(e, l, 1);
    });
    // the fee of the appeal goes to whoever has judged it, otherwise back to whoever has appealed
    if (e.appeal) for (const l of e.lines) if (l.appeal && l.state === 'locked') this.mark(e, l, e.appeal.outcome === 'ruled' ? 0 : 1);
    this.closeIfDone(e);
  }

  /** The hash of the amount from a fact (amount_from): the first source whose fact exists; none — 0 (the whole line is paid out). */
  private sourceCm(e: PEscrow, src?: AmountSource | AmountSource[]): string {
    for (const s of src ? (Array.isArray(src) ? src : [src]) : []) {
      const f = e.facts.filter(x => x.fact.event === s.fact && x.fact.role === s.by).at(-1);
      if (!f) continue;
      const v = (f.fact.data as Record<string, unknown> | null)?.[s.field];
      return isFieldHex(v) ? v : hex(0n);
    }
    return hex(0n);
  }

  /** An issuer of this currency: an attested reserve or a position in it (redeem at an issuer of the currency, spec 12). */
  private issuesCurrency(issuer: string, c: string): boolean { return this.s.reserves[c]?.[issuer] !== undefined || this.s.issuers[c]?.[issuer] !== undefined; }

  // ---------- escrow (spec 05) ----------
  private parties(e: Escrow): Did[] { return [...new Set(Object.values(e.agreement.offer.roles))] as Did[]; }
  private change(e: Escrow, change: EscrowChange) { this.emit({ kind: 'escrow', id: e.id, change, to: this.parties(e) }); }

  private openEscrow(from: Did, agreement: unknown) {
    const v = verifyAgreement(agreement, this.hist);
    if (!v.ok) fail('bad_request', v.errors.join('; '));
    if (!v.ok) return;
    if (!v.complete) fail('bad_request', 'the agreement is not concluded: not everyone has signed');
    // the times in the signatures are put by the signers; the network compares the offer deadline with its own clock
    if (concludedLate(v.offer, this.time)) fail('expired', 'the offer deadline has passed: the agreement was brought too late');
    const plan = (v.offer.terms as { payment?: unknown } | null)?.payment as EscrowPlan;
    const pe = planErrors(plan, v.offer);
    if (pe.length) fail('bad_request', `payment plan: ${pe.join('; ')}`);
    if (plan.ledger !== this.s.ledger) fail('bad_request', 'the payment plan names another network');
    if (v.offer.roles[plan.payer] !== from) fail('forbidden', 'only the payer under the agreement can lock the funds');
    if (this.s.escrows[v.id] || this.s.pescrows[v.id]) fail('conflict', 'funds are already locked for this agreement');
    const total = planTotal(plan);
    this.move(from, null, total, plan.currency);
    const e: Escrow = { id: v.id, agreement: agreement as Agreement, plan, payer: from, locked: total, funded_at: this.time, facts: [], paid: {}, cancelled: {}, deposits: [], refunded: 0, state: 'locked', closure: null };
    this.s.escrows[v.id] = e;
    this.change(e, { kind: 'opened' });
    this.evaluate(e);
  }

  private addFact(from: Did, fact: unknown) {
    const f = fact as { agreement?: string; sig?: string };
    const e = typeof f?.agreement === 'string' ? this.s.escrows[f.agreement] : undefined;
    if (!e) fail('not_found', 'no funds have been locked for this agreement');
    if (!this.parties(e!).includes(from)) fail('forbidden', 'facts are sent by the parties to the agreement');
    const errs = verifyFact(fact, e!.agreement.offer, e!.id, this.hist);
    if (errs.length) fail('bad_request', errs.join('; '));
    const ff = fact as ReceivedFact['fact'];
    if (e!.facts.some(x => x.fact.sig === ff.sig)) return;
    if (e!.state !== 'locked') fail('conflict', 'the deal is closed');
    if (ff.event === 'ruling' && e!.facts.some(x => x.fact.event === 'ruling' && x.fact.role === ff.role)) fail('conflict', 'the case has already been ruled on: a second ruling is not allowed');
    if (namesAmount(e!.plan, ff) && e!.facts.some(x => x.fact.event === ff.event && x.fact.role === ff.role)) fail('conflict', 'the amount is already named by this fact: it cannot be named twice');
    const amt = amountFieldErrors(e!.plan, ff, v => Number.isSafeInteger(v) && (v as number) >= 0);
    if (amt.length) fail('bad_request', amt.join('; '));
    // the meeting proof (spec 05 cosigned): another role's signature with its did in this deal, fresh by the network clock — as in shielded escrow
    const cosign = (ff.data as { cosign?: { role?: unknown } } | null)?.cosign;
    if (cosign !== undefined) {
      const role = typeof cosign?.role === 'string' ? cosign.role : '';
      if (role === ff.role) fail('bad_request', 'a meeting is confirmed by the other party');
      const sums = cosignedSumsErrors(e!.plan, ff);
      if (sums.length) fail('bad_request', sums.join('; '));
      const errs = meetingErrors(cosign, { key: e!.agreement.offer.roles[role] as Did | undefined, escrow: e!.id, now: this.time, since: e!.funded_at, about: (ff.data as { about?: unknown } | null)?.about, peer: ff.party, ...this.hist });
      if (errs.length) fail('bad_request', errs.join('; '));
    }
    e!.facts.push({ fact: ff, received_at: this.time });
    this.change(e!, { kind: 'fact', fact: ff });
    this.evaluate(e!);
  }

  private deposit(from: Did, agreement: unknown, amount: unknown, role: unknown) {
    const e = typeof agreement === 'string' ? this.s.escrows[agreement] : undefined;
    if (!e) fail('not_found', 'no such escrow');
    if (e!.state !== 'locked') fail('conflict', 'the deal is already closed');
    const roles = rolesOf(e!.agreement.offer, from);
    if (!roles.length) fail('forbidden', 'a deposit is made by the parties to the deal');
    const r = typeof role === 'string' ? role : roles[0]!;
    if (!roles.includes(r)) fail('forbidden', 'you do not hold this role');
    const a = posInt(amount, 'amount');
    this.move(from, null, a, e!.plan.currency);
    e!.deposits.push({ role: r, party: from, amount: a, at: this.time, returned: null });
    this.change(e!, { kind: 'deposit', role: r, amount: a });
    this.evaluate(e!);
  }

  /** Paid out under from_deposits (from any parties' deposits). */
  private fromDepositsPaid(e: Escrow) { return e.plan.payouts.reduce((s, po, i) => s + (po.from_deposits && e.paid[i] ? e.paid[i]!.amount : 0), 0); }
  /** What is free of the deposits: everything put in minus what from_deposit and from_deposits payouts have taken. */
  private depositsFree(e: Escrow) {
    const pool = e.deposits.filter(d => !this.dedicated(e, d.role));
    const total = pool.reduce((s, d) => s + d.amount, 0);
    const roles = [...new Set(pool.map(d => d.role))];
    return Math.max(0, total - roles.reduce((s, r) => s + Math.min(this.charged(e, r), e.deposits.filter(d => d.role === r).reduce((a, d) => a + d.amount, 0)), 0) - this.fromDepositsPaid(e));
  }
  /** The role whose deposit backs its own payout (from_deposit: the insurer's cover): it does not go to from_deposits and is not withheld. */
  private dedicated(e: Escrow, role: string) { return e.plan.payouts.some(po => po.from_deposit === role); }
  private charged(e: Escrow, role: string) { return e.plan.payouts.reduce((s, po, i) => s + (po.from_deposit === role && e.paid[i] ? e.paid[i]!.amount : 0), 0); }
  private depositLeft(e: Escrow, role: string) { return Math.max(0, e.deposits.filter(d => d.role === role).reduce((s, d) => s + d.amount, 0) - this.charged(e, role)); }

  private closeOut(e: Escrow, pool: number, forfeit: string[]) {
    let left = pool;
    const taken: Record<string, number> = {};
    // from_deposits payouts (the arbiter's fee and the like) come first from the losing parties' deposits, the rest from the others' deposits in order
    let common = this.fromDepositsPaid(e);
    for (const d of e.deposits) if (forfeit.includes(d.role) && !this.dedicated(e, d.role)) {
      taken[d.role] ??= this.charged(e, d.role);
      const own = Math.min(d.amount, taken[d.role]!); taken[d.role]! -= own;
      common -= Math.min(common, d.amount - own);
    }
    for (const r of Object.keys(taken)) delete taken[r];
    for (const d of e.deposits) {
      const ded = this.dedicated(e, d.role);
      if ((forfeit.includes(d.role) && !ded) || left <= 0) { d.returned = 0; continue; }
      taken[d.role] ??= this.charged(e, d.role);
      const own = Math.min(d.amount, taken[d.role]!); taken[d.role]! -= own;
      const share = ded ? 0 : Math.min(common, d.amount - own); common -= share;
      const back = Math.min(d.amount - own - share, left);
      this.move(null, d.party, back, e.plan.currency);
      d.returned = back; left -= back;
      this.change(e, { kind: 'deposit_returned', role: d.role, amount: back });
    }
    if (left > 0) { this.move(null, e.payer, left, e.plan.currency); this.change(e, { kind: 'refund', amount: left }); }
    e.refunded = left;
  }

  private closure(e: Escrow): Json {
    const shares: Record<string, number> = {};
    e.plan.payouts.forEach((po, i) => { if (po.from_deposit !== undefined) return; if (e.paid[i]) shares[po.to] = po.cap ? Math.round(e.paid[i]!.amount * 10_000 / po.cap) : 0; else if (e.state === 'refunded') shares[po.to] = 0; });
    const has = (ev?: string) => !!ev && e.facts.some(f => f.fact.event === ev);
    const settlers = new Set(e.facts.filter(f => f.fact.event === e.plan.settlement_event).map(f => f.fact.role));
    return { chain: this.s.chain, agreement: e.id, roles: e.agreement.offer.roles, state: e.state, disputed: has(e.plan.dispute_event),
      ruled: e.facts.some(f => f.fact.event === 'ruling' && f.fact.role === 'arbiter'), settled_by_agreement: !!e.plan.settlement_event && settlers.size >= 2,
      shares, closed_at: this.time } as unknown as Json;
  }

  /** Apply the conditions by the block time. A payout is final. */
  evaluate(e: Escrow) {
    if (e.state !== 'locked') return;
    const now = this.time, roles = e.agreement.offer.roles, c = e.plan.currency;
    const depositsTotal = e.deposits.reduce((s, d) => s + d.amount, 0);
    if (Object.keys(e.paid).length === 0 && evalCond(e.plan.refund_all, e.facts, e.funded_at, now, e.deposits, {}, this.posted)) {
      this.closeOut(e, e.locked + depositsTotal, []);
      e.state = 'refunded'; e.closure = this.closure(e);
      this.change(e, { kind: 'closed', state: e.state });
      return;
    }
    const decided = (n: number): PayoutOutcome | null => e.paid[n] ? 'released' : e.cancelled[n] !== undefined ? 'cancelled' : null;
    const paidSum = () => Object.values(e.paid).reduce((s, x) => s + x.amount, 0);
    e.plan.payouts.forEach((po, i) => {
      if (e.paid[i] || e.cancelled[i] !== undefined) return;
      if (!evalCond(po.release, e.facts, e.funded_at, now, e.deposits, {}, this.posted, decided)) {
        if (po.cancel && evalCond(po.cancel, e.facts, e.funded_at, now, e.deposits, {}, this.posted, decided)) { e.cancelled[i] = now; this.change(e, { kind: 'cancelled', role: po.to }); }
        return;
      }
      let amount = Math.min(payoutAmount(po, e.facts), e.locked + depositsTotal - paidSum());
      if (po.from_deposit !== undefined) amount = Math.min(amount, this.depositLeft(e, po.from_deposit));
      // from the deposits, not from the payer's lock (spec 05 §Payment plan)
      if (po.from_deposits) amount = Math.min(amount, this.depositsFree(e));
      this.move(null, roles[po.to]!, amount, c);
      e.paid[i] = { amount, at: now };
      this.change(e, { kind: 'payout', role: po.to, to: roles[po.to]!, amount });
    });
    if (Object.keys(e.paid).length + Object.keys(e.cancelled).length === e.plan.payouts.length) {
      this.closeOut(e, e.locked + depositsTotal - paidSum(), forfeitedRoles(e.plan, e.facts));
      e.state = 'settled'; e.closure = this.closure(e);
      this.change(e, { kind: 'closed', state: e.state });
    }
  }
}

/** A threshold group (spec 12 §Groups). count — how many deals were counted at the moment of decision. */
export interface Group { owner: Did; min: number; max: number; decide_at: number; members: string[]; outcome: 'reached' | 'failed' | null; count: number | null; at: number;
  /** A group by amount: a target in a currency; proofs — batches of amount proofs (group.sum): the deals and the batch threshold. */
  target?: number; currency?: string; proofs?: Record<string, { members: string[]; floor: number }> }
/** The groups that the open part of a plan refers to. */
export function planGroups(plan: PlanPublic): string[] {
  const s = new Set<string>();
  groupRefs(plan.refund_all as Cond, s);
  for (const po of plan.payouts) { groupRefs(po.release as Cond, s); if (po.cancel) groupRefs(po.cancel as Cond, s); }
  return [...s];
}

/** The nearest deadline at which some escrow may change by time. null — there are no deadlines. */
export function nextDeadline(s: State): number | null {
  let next: number | null = null;
  const consider = (t: number) => { if (t > s.time && (next === null || t < next)) next = t; };
  const visit = (c: Cond, e: Escrow) => {
    if ('all' in c) c.all.forEach(x => visit(x, e));
    else if ('any' in c) c.any.forEach(x => visit(x, e));
    else if ('not' in c) visit(c.not, e);
    else if ('after' in c) { const f = e.facts.find(x => x.fact.event === c.after.fact && x.fact.role === c.after.by); if (f) consider(f.received_at + c.after.ms); }
    else if ('deadline' in c) consider(e.funded_at + c.deadline.ms);
    else if ('time' in c) consider(c.time.at);
    else if ('posted' in c) { const f = s.posted?.[c.posted.by]?.[c.posted.topic]; if (f && c.posted.ms) consider(f.at + c.posted.ms); }
  };
  for (const g of Object.values(s.groups ?? {})) if (g.outcome === null) consider(g.decide_at);
  // a ballot is closed by a one-shot trigger at the deadline (ADR 0100)
  for (const b of Object.values(s.ballots ?? {})) if (!b.closed) { consider(b.close_at); if (b.hidden?.reveal_until) consider(b.hidden.reveal_until); }
  for (const m of Object.values(s.motions ?? {})) if (m.state === 'open') consider(m.close_at);
  for (const d of Object.values(s.decisions ?? {})) consider(d.at ?? d.until);
  for (const w of Object.values(s.wills ?? {})) if (w.state === 'due') consider(w.at!);
  for (const st of Object.values(s.stakes)) if (st.state === 'locked') { if (st.accused) { consider(st.accused.answer_until); consider(st.accused.decide_until); } if (st.leaving !== undefined) consider(st.leaving); }
  for (const e of Object.values(s.escrows)) {
    if (e.state !== 'locked') continue;
    if (Object.keys(e.paid).length === 0) visit(e.plan.refund_all, e);
    e.plan.payouts.forEach((po, i) => { if (!e.paid[i] && e.cancelled[i] === undefined) { visit(po.release, e); if (po.cancel) visit(po.cancel, e); } });
  }
  for (const e of Object.values(s.pescrows)) {
    if (e.state !== 'locked') continue;
    if (e.drawing) consider(s.time + 1);     // a lot waits for the next block
    if (e.standing) { consider(e.standing.until); continue; }
    if (!Object.values(e.done).includes('released')) visit(e.plan.refund_all, e as unknown as Escrow);
    e.plan.payouts.forEach((po, i) => { if (!e.done[i]) { visit(po.release, e as unknown as Escrow); if (po.cancel) visit(po.cancel, e as unknown as Escrow); } });
  }
  return next;
}
