// Zero-knowledge proofs for shielded wallets (Noir + Barretenberg, UltraHonk). ADR 0009 item 18
import { readFileSync, existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, dirname } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { Barretenberg, BarretenbergSync, UltraHonkBackend, BackendType } from '@aztec/bb.js';
import { Noir, type CompiledCircuit } from '@noir-lang/noir_js';
import { toB64u, fromB64u } from 'accord-core';

/**
 * The common parameters for the proofs are in the project, not in the home folder. Copies of the package in
 * the node_modules of neighboring repositories take them from the working folder accord-chain/crs, so as not to download
 * 50 MB into every repository. ACCORD_CRS_PATH sets it explicitly.
 */
export const CRS_PATH = ((): string => {
  if (process.env.ACCORD_CRS_PATH) return process.env.ACCORD_CRS_PATH;
  let dir = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
  for (let i = 0; i < 6 && dir.length > 1; i++) {
    if (existsSync(join(dir, 'accord-chain', 'crs'))) return join(dir, 'accord-chain', 'crs');
    dir = dirname(dir);
  }
  return new URL('../crs', import.meta.url).pathname;
})();
/** The depth of every tree of the network: 2^48 leaves. Leaf numbers do not fit into 32 bits: no bit operators on them. */
export const DEPTH = 48;
// the BN254 field modulus (Fr)
export const FR = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
export const TAG = { NOTE: 1n, NF: 2n, NODE: 3n, OWNER: 4n, LINE: 5n, AMOUNT: 6n, SECRET: 7n, MEMBER: 8n, RATE: 9n, PERSON: 10n, COND: 11n, MLEAF: 12n, MNF: 13n, MCOMMIT: 14n, TAX: 15n, PURSE: 16n, LIMIT: 17n, RHO: 18n, SEEN: 19n, VIEW: 20n, AUTH: 21n, ADDRESS: 22n, WILL: 23n, BLIND: 24n, TAXKEY: 25n, TAXCT: 26n, TAXARG: 27n, TAXSEAL: 28n, TAXNOTE: 29n, TAXTERMS: 30n } as const;

const sync = await BarretenbergSync.new({ backend: BackendType.Wasm, skipSrsInit: true });

const fr = (x: bigint): Uint8Array => { const b = new Uint8Array(32); let v = x; for (let i = 31; i >= 0; i--) { b[i] = Number(v & 255n); v >>= 8n; } return b; };
const big = (b: Uint8Array): bigint => { let v = 0n; for (const x of b) v = (v << 8n) | BigInt(x); return v; };
export const hex = (x: bigint): string => '0x' + x.toString(16).padStart(64, '0');
export const unhex = (s: string): bigint => BigInt(s);
export const isFieldHex = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-f]{64}$/.test(s) && BigInt(s) < FR;

function perm(s: bigint[]): bigint[] {
  const r = sync.poseidon2Permutation({ inputs: s.map(fr) }) as unknown as { outputs: Uint8Array[] };
  return r.outputs.map(big);
}

/** The same hash as in the circuit: a sponge on the Poseidon2 permutation, 3 data fields + a tag. */
export function hash(xs: bigint[], tag: bigint): bigint {
  let s = [0n, 0n, 0n, tag];
  xs.forEach((x, j) => {
    s[j % 3] = (s[j % 3]! + x) % FR;
    if (j % 3 === 2 || j === xs.length - 1) s = perm(s);
  });
  return s[0]!;
}

/** A field element from arbitrary bytes (by SHA-256). */
export const fieldOf = (bytes: Uint8Array): bigint => big(sha256(bytes)) % FR;
const enc = new TextEncoder();
/** An asset as a field element: the code (ISO 4217 or ISIN) in bytes. */
export const assetField = (code: string): bigint => big(enc.encode(code));
/** String → field element. */
export const bindField = (s: string): bigint => fieldOf(enc.encode(s));

export const noteCommitment = (value: bigint, asset: bigint, owner: bigint, rho: bigint) => hash([value, asset, owner, rho], TAG.NOTE);
/** The nullifier: by the viewing key of an ordinary wallet, by the common secret of a joint purse. */
export const nullifierOf = (key: bigint, cm: bigint) => hash([key, cm], TAG.NF);
/** The viewing key: sees which notes are spent, spends nothing. */
export const viewKeyOf = (sk: bigint) => hash([sk], TAG.VIEW);
/** The right to spend, as a hash. */
export const authOf = (sk: bigint) => hash([sk], TAG.AUTH);
export const addressField = (nk: bigint, auth: bigint, will: bigint) => hash([nk, auth, will], TAG.ADDRESS);
/** The owner of ordinary notes and lines (ADR 0133). will — the will the money is under, 0 — none: a payer does not see which. */
export const ownerOf = (sk: bigint, will = 0n) => addressField(viewKeyOf(sk), authOf(sk), will);
/** What the owner of a joint purse is made of. */
export const baseOf = (sk: bigint) => hash([sk], TAG.OWNER);
/** The blind of a line we put in: whoever has the viewing key recognizes what comes back from it. k — the place in the operation. */
export const lineBlind = (nk: bigint, escrow: bigint, payout: number, k: number) => hash([nk, escrow, BigInt(payout), BigInt(k)], TAG.BLIND);

// ---------- note tree ----------
export const ZEROS: bigint[] = (() => { const z = [0n]; for (let i = 0; i < DEPTH; i++) z.push(hash([z[i]!, z[i]!], TAG.NODE)); return z; })();

const half = (n: number) => Math.floor(n / 2), sibling = (n: number) => (n % 2 ? n - 1 : n + 1);

/** Append a leaf to the tree by its frontier. Returns the new root. The network stores only the frontier. */
export function appendLeaf(frontier: bigint[], size: number, leaf: bigint): bigint {
  let cur = leaf, idx = size;
  for (let i = 0; i < DEPTH; i++) {
    if (idx % 2 === 0) { frontier[i] = cur; cur = hash([cur, ZEROS[i]!], TAG.NODE); }
    else cur = hash([frontier[i]!, cur], TAG.NODE);
    idx = half(idx);
  }
  return cur;
}

/** A leaf's path in the tree over all the leaves (in the wallet). */
export function merklePath(leaves: bigint[], index: number): { path: bigint[]; root: bigint } {
  let level = leaves.slice();
  const path: bigint[] = [];
  let idx = index;
  for (let i = 0; i < DEPTH; i++) {
    const sib = sibling(idx);
    path.push(sib < level.length ? level[sib]! : ZEROS[i]!);
    const next: bigint[] = [];
    for (let k = 0; k < level.length; k += 2) next.push(hash([level[k]!, k + 1 < level.length ? level[k + 1]! : ZEROS[i]!], TAG.NODE));
    level = next; idx = half(idx);
  }
  return { path, root: level[0] ?? ZEROS[DEPTH]! };
}

/**
 * The note tree in a wallet: the same root and paths as merklePath over all the leaves, but the nodes are kept, and only what has
 * come since the last look is hashed. Without it every payment would hash the whole history of the network anew.
 */
export class NoteTree {
  /** levels[0] — the leaves. */
  private readonly levels: bigint[][] = Array.from({ length: DEPTH + 1 }, () => []);
  /** Everything above the leaves before this number is up to date. */
  private clean = 0;
  get leaves(): readonly bigint[] { return this.levels[0]!; }
  set(index: number, leaf: bigint) { const l = this.levels[0]!; if (l[index] === leaf) return; l[index] = leaf; this.clean = Math.min(this.clean, index); }
  private settle() {
    let from = this.clean;
    if (from >= this.levels[0]!.length) return;
    for (let i = 0; i < DEPTH; i++) {
      const lower = this.levels[i]!, upper = this.levels[i + 1]!;
      from = half(from);
      for (let k = from; k * 2 < lower.length; k++) upper[k] = hash([lower[k * 2]!, k * 2 + 1 < lower.length ? lower[k * 2 + 1]! : ZEROS[i]!], TAG.NODE);
    }
    this.clean = this.levels[0]!.length;
  }
  get root(): bigint { this.settle(); return this.levels[DEPTH]![0] ?? ZEROS[DEPTH]!; }
  path(index: number): { path: bigint[]; root: bigint } {
    this.settle();
    const path: bigint[] = [];
    for (let i = 0, idx = index; i < DEPTH; i++, idx = half(idx)) path.push(this.levels[i]![sibling(idx)] ?? ZEROS[i]!);
    return { path, root: this.root };
  }
}

/** A shielded escrow line: amount, currency, deal, number, recipient, payer, randomness. */
export const lineCommitment = (cap: bigint, asset: bigint, escrow: bigint, index: number, recipient: bigint, payer: bigint, blind: bigint) =>
  hash([cap, asset, escrow, BigInt(index), recipient, payer, blind], TAG.LINE);
/**
 * The hidden deposit condition (ADR 0087): the minimum amount, currency and salt. A deposit proof with this hash shows
 * that the lines are in this currency and their sum is not less; the network sees only the hash.
 */
export const condCommitment = (min: bigint, asset: bigint, salt: bigint) => hash([min, asset, salt], TAG.COND);
/** The owner of a joint purse's notes (spec 12 §Joint purse, ADR 0127): the members' common secret and the purse. The ordinary circuits cannot spend them. */
export const purseOwner = (owner: bigint, purse: string) => hash([owner, escrowField(purse)], TAG.PURSE);
/** The hidden limit of a purse's rule: the most one operation may take, the currency, the salt. */
export const limitCommitment = (max: bigint, asset: bigint, salt: bigint) => hash([max, asset, salt], TAG.LIMIT);
/** Instead of a limit: the purse merges its own notes, nothing leaves it. */
export const PURSE_MERGE = 1n;
/** Instead of a limit: the money moves whole to the purse that replaces this one, to the owner the network names (ADR 0131). */
export const PURSE_MOVE = 2n;
/**
 * A note that somebody else makes for us does not depend on their word: its randomness is fixed, and its amount is published under a mask. The
 * secret behind both: of a purse — the members' common one and the notes spent; of a deal's line — its blind (side 1 — the payout, 2 — the rest).
 */
export const purseRho = (sk: bigint, nf: [string, string]) => hash([sk, unhex(nf[0]), unhex(nf[1])], TAG.RHO);
const purseMask = (sk: bigint, nf: [string, string]) => hash([sk, unhex(nf[0]), unhex(nf[1])], TAG.SEEN);
export const lineRho = (blind: string, line: string, side: 1 | 2) => hash([unhex(blind), unhex(line), BigInt(side)], TAG.RHO);
const lineMask = (blind: string, line: string, side: 1 | 2) => hash([unhex(blind), unhex(line), BigInt(side)], TAG.SEEN);
const unmask = (seen: string, mask: bigint): number | null => { const v = (unhex(seen) - mask + FR) % FR; return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null; };
export const purseSeen = (value: number, sk: bigint, nf: [string, string]) => hex((BigInt(value) + purseMask(sk, nf)) % FR);
export const purseValue = (seen: string, sk: bigint, nf: [string, string]) => unmask(seen, purseMask(sk, nf));
export const lineSeen = (value: number, blind: string, line: string, side: 1 | 2) => hex((BigInt(value) + lineMask(blind, line, side)) % FR);
export const lineValue = (seen: string, blind: string, line: string, side: 1 | 2) => unmask(seen, lineMask(blind, line, side));
/** A hidden amount in a fact (for example, the actual amount after picking an order, or the share in an arbiter's ruling). */
export const amountCommitment = (value: bigint, blind: bigint) => hash([value, blind], TAG.AMOUNT);
/** A deal as a field element. */
export const escrowField = (id: string) => fieldOf(enc.encode(id));
/** A leaf of the list of participants with a passport: H(H(secret), quota). */
export const memberLeaf = (secretHash: bigint, quota: number) => hash([secretHash, BigInt(quota)], TAG.MEMBER);
export const secretHashOf = (secret: bigint) => hash([secret], TAG.SECRET);
export const rateNullifier = (secret: bigint, epoch: number, k: number) => hash([secret, BigInt(epoch), BigInt(k)], TAG.RATE);
/** The person tag in a given scope (the person circuit): one per passport, there is no number k. */
export const personNullifier = (secret: bigint, scope: number) => hash([secret, BigInt(scope)], TAG.PERSON);
/** The scope of a ballot tag (ADR 0100): 2^42 + 40 bits of the id's hash — does not overlap with review scopes (2^40…2^41). */
export function voteScope(ballot: string): number {
  const h = sha256(enc.encode(`accord/vote/v1\n${ballot}`));
  return 2 ** 42 + (h[0]! * 2 ** 32 + h[1]! * 2 ** 24 + h[2]! * 2 ** 16 + h[3]! * 2 ** 8 + h[4]!) % 2 ** 40;
}
/** What the tag is attached to: the ballot and the choice — a vote cannot be switched to another option. */
export const voteMessage = (ballot: string, choice: number) => hex(fieldOf(enc.encode(`accord/vote/v1\n${ballot}\n${choice}`)));
/** Hidden votes (ADR 0161): what stands in the network instead of the choice until the deadline. The salt keeps the options from being tried one by one. */
export const voteCommit = (ballot: string, choice: number, salt: string): string => hex(fieldOf(enc.encode(`accord/vote-commit/v1\n${ballot}\n${choice}\n${salt}`)));
/** What the tag is attached to when the vote is given to somebody else (ADR 0166): the one-time key that will choose. */
export const proxyVoteMessage = (ballot: string, to: string) => hex(fieldOf(enc.encode(`accord/vote-proxy/v1\n${ballot}\n${to}`)));
/** What the tag of a hidden vote is attached to. */
export const hiddenVoteMessage = (ballot: string, commit: string) => hex(fieldOf(enc.encode(`accord/vote-hidden/v1\n${ballot}\n${commit}`)));
/** A minute of the network: the limit window. */
export const EPOCH_MS = 60_000;
export const randomField = () => fieldOf(crypto.getRandomValues(new Uint8Array(32)));

// ---------- proofs ----------
export type CircuitName = 'transfer' | 'lock' | 'claim' | 'ratelimit' | 'person' | 'groupsum' | 'move' | 'moveout' | 'spend' | 'claimtax' | 'purselock' | 'pursepay' | 'inherit';
/** The network's tax rate table (the claimtax circuit, ADR 0099, 0135): currencies, kinds of tax in a currency, parts of a payout. */
export const TAX_ROWS = 8, TAX_KINDS = 8, TAX_PARTS = 4;
/** A rate for a kind of tax, in basis points. The first one of a currency is the ordinary: a kind that is not in the table is taxed at it. */
export interface TaxKindRate { kind: string; bp: number }
/** A row of the rate table: currency, rates, the owner of the treasury's shielded wallet, the hash of its key for sealings (field elements). */
export interface TaxRow { currency: string; rates: TaxKindRate[]; owner: string; key_cm: string }
/** What a payout is for: the parts and their shares (for example, their prices), the salt. The plan has only the hash. */
export interface TaxTerms { parts: { kind: string; share: number }[]; salt: string }
export const TAX_KIND_RE = /^[a-z][a-z0-9_.-]{0,30}$/;
/** A kind of tax as a field element: the bytes of its name. */
export const kindField = (kind: string): bigint => { if (!TAX_KIND_RE.test(kind)) throw new Error(`a kind of tax: ${TAX_KIND_RE}`); return big(enc.encode(kind)); };
const padded = <T>(xs: T[], n: number, z: T) => [...xs, ...Array(n - xs.length).fill(z)] as T[];
/** The rate table as circuit inputs: empty places are zeros. The order is as on the network. */
export function taxTable(rows: TaxRow[]): { assets: bigint[]; kinds: bigint[][]; bps: bigint[][]; owners: bigint[]; keys: bigint[] } {
  if (rows.length > TAX_ROWS || rows.some(r => !r.rates.length || r.rates.length > TAX_KINDS)) throw new Error(`rates: at most ${TAX_ROWS} currencies and ${TAX_KINDS} kinds`);
  const none = padded<bigint>([], TAX_KINDS, 0n);
  return { assets: padded(rows.map(r => assetField(r.currency)), TAX_ROWS, 0n), owners: padded(rows.map(r => unhex(r.owner)), TAX_ROWS, 0n), keys: padded(rows.map(r => unhex(r.key_cm)), TAX_ROWS, 0n),
    kinds: padded(rows.map(r => padded(r.rates.map(x => kindField(x.kind)), TAX_KINDS, 0n)), TAX_ROWS, none), bps: padded(rows.map(r => padded(r.rates.map(x => BigInt(x.bp)), TAX_KINDS, 0n)), TAX_ROWS, none) };
}
/** The hash of the rate table is the public input tax_cm. */
export function taxCommitment(rows: TaxRow[]): bigint {
  const t = taxTable(rows), flat: bigint[] = [];
  for (let j = 0; j < TAX_ROWS; j++) { flat.push(t.assets[j]!, t.owners[j]!, t.keys[j]!); for (let k = 0; k < TAX_KINDS; k++) flat.push(t.kinds[j]![k]!, t.bps[j]![k]!); }
  return hash(flat, TAG.TAX);
}
/** Terms of tax: one kind for the whole payout, or parts with their shares. */
export const taxTerms = (parts: string | TaxTerms['parts'], salt = hex(randomField())): TaxTerms => ({ parts: typeof parts === 'string' ? [{ kind: parts, share: 1 }] : parts, salt });
/** The hash of the terms: payouts[i].tax in a plan. Throws if they are not terms. */
export function taxTermsCm(t: TaxTerms): string {
  if (!t || !Array.isArray(t.parts) || !t.parts.length || t.parts.length > TAX_PARTS || !isFieldHex(t.salt) || t.parts.some(p => !Number.isSafeInteger(p?.share) || p.share <= 0) || !Number.isSafeInteger(t.parts.reduce((s, p) => s + p.share, 0))) throw new Error(`terms of tax: 1–${TAX_PARTS} parts { kind, share }, salt`);
  return hex(hash([...padded(t.parts.flatMap(p => [kindField(p.kind), BigInt(p.share)]), 2 * TAX_PARTS, 0n), unhex(t.salt)], TAG.TAXTERMS));
}
/** Whether the terms are the ones the plan has. */
export const taxTermsFit = (t: TaxTerms | undefined, cm: string): t is TaxTerms => { try { return !!t && taxTermsCm(t) === cm; } catch { return false; } };
/** The tax on a payout by parts — the same as in the circuit. */
export function taxOf(pay: number, rates: TaxKindRate[], parts: TaxTerms['parts']): { kind: string; amount: number; bp: number; tax: number }[] {
  const total = parts.reduce((s, p) => s + BigInt(p.share), 0n);
  let sum = 0n, from = 0n;
  return parts.map(p => {
    sum += BigInt(p.share);
    const to = BigInt(pay) * sum / total, amount = to - from, bp = (rates.find(r => r.kind === p.kind) ?? rates[0])?.bp ?? 0;
    from = to;
    return { kind: p.kind, amount: Number(amount), bp, tax: Number(amount * BigInt(bp) / 10_000n) };
  });
}
/** Contributions in one proof of a group's amount (the groupsum circuit). */
export const GROUP_N = 32;
/** The public values of a group batch's sum: the hashes of the hidden conditions (zero — empty), currency, batch threshold. */
export interface GroupSumInputs { cond: string[]; asset: string; floor: number }
export interface RateInputs { root: string; epoch: number; nf: string; msg: string }
export interface PersonInputs { root: string; scope: number; nf: string; msg: string }
export interface PublicInputs { root: string; nf: [string, string]; cm: [string, string]; pub_in: number; pub_out: number; asset: string }
export interface LockInputs { root: string; nf: [string, string]; cm_change: string; line_cm: [string, string, string, string]; escrow: string;
  /** The plan's payout number for each line (99 — an empty line). */
  line_index: [number, number, number, number];
  /** The open lower bound of the sum of the lines. */
  total_min: number;
  /** The hidden deposit condition (condCommitment) or zero. */
  cond: string }
/** Line move (the move circuit): the source line, the remainder in the source deal, the lines in the destination deal. */
export interface MoveInputs { src_escrow: string; src_index: number; src_line_cm: string; rem_cm: string; escrow: string; line_cm: [string, string, string, string];
  line_index: [number, number, number, number]; total_min: number; cond: string }
/**
 * Hidden move (the moveout circuit, ADR 0095): the tree root, the leaf's nullifier, the destination deal and the hash of its terms,
 * the deadline, back (0 — into the deal, 1 — back to oneself), the destination lines, the remainder — a note to oneself.
 */
export interface MoveOutInputs { root: string; nf: string; escrow: string; terms: string; until: number; back: 0 | 1; line_cm: [string, string, string, string];
  line_index: [number, number, number, number]; total_min: number; cond: string; rem_cm: string }
export interface ClaimInputs { escrow: string; index: number; line_cm: string; mode: 0 | 1; src_cm: string; cm_pay: string; cm_rest: string;
  /** 1 — the payout of a role filled by lot: its note keeps a randomness of its own. */ drawn: 0 | 1;
  /** The amounts of both notes under masks: for the sides of the line. */ pay_seen: string; rest_seen: string }

const load = (n: CircuitName) => JSON.parse(readFileSync(new URL(`../circuits/${n}/target/${n}.json`, import.meta.url), 'utf8')) as CompiledCircuit;
const circuits: Record<CircuitName, CompiledCircuit> = { transfer: load('transfer'), lock: load('lock'), claim: load('claim'), ratelimit: load('ratelimit'), person: load('person'), groupsum: load('groupsum'), move: load('move'), moveout: load('moveout'), spend: load('spend'), claimtax: load('claimtax'), purselock: load('purselock'), pursepay: load('pursepay'), inherit: load('inherit') };
let api: Promise<Barretenberg> | null = null;
const backends = new Map<CircuitName, Promise<UltraHonkBackend>>();
const OPTS = { verifierTarget: 'noir-recursive' as const };      // with zero knowledge

function getBackend(n: CircuitName): Promise<UltraHonkBackend> {
  // in a worker: a proof takes seconds, and in the main thread the participant would answer nobody all that time. One core is left to it
  api ??= Barretenberg.new({ backend: BackendType.WasmWorker, crsPath: CRS_PATH, threads: Math.max(1, Math.min(4, availableParallelism() - 1)) });
  let b = backends.get(n);
  if (!b) { b = api.then(a => new UltraHonkBackend(circuits[n].bytecode, a)); backends.set(n, b); }
  return b;
}

export const transferPublic = (p: PublicInputs, binding: string): string[] => [p.root, p.nf[0], p.nf[1], p.cm[0], p.cm[1], hex(BigInt(p.pub_in)), hex(BigInt(p.pub_out)), p.asset, binding];
export const lockPublic = (p: LockInputs, binding: string): string[] => [p.root, p.nf[0], p.nf[1], p.cm_change, ...p.line_cm, p.escrow, ...p.line_index.map(i => hex(BigInt(i))), hex(BigInt(p.total_min)), p.cond, binding];
/** The purse's variants: the purse and the limit of the rule are public inputs. */
export const purseLockPublic = (p: LockInputs, purse: string, limit: string, seen: string, binding: string): string[] => [...lockPublic(p, binding).slice(0, -1), hex(escrowField(purse)), limit, seen, binding];
export const pursePayPublic = (p: PublicInputs, purse: string, limit: string, to: string, seen: string, binding: string): string[] => [p.root, p.nf[0], p.nf[1], p.cm[0], p.cm[1], hex(escrowField(purse)), limit, to, seen, binding];
export const ratePublic = (p: RateInputs): string[] => [p.root, hex(BigInt(p.epoch)), p.nf, p.msg];
export const personPublic = (p: PersonInputs): string[] => [p.root, hex(BigInt(p.scope)), p.nf, p.msg];
export const groupSumPublic = (p: GroupSumInputs): string[] => {
  if (!Array.isArray(p.cond) || p.cond.length !== GROUP_N) throw new Error(`cond: ${GROUP_N} values`);
  return [...p.cond, p.asset, hex(BigInt(p.floor))];
};
/** Prove the sum of a group's batch: the contributions (the minimum amount and salt of each one's hidden condition) are not below the threshold floor. */
export async function proveGroupSum(items: { min: number; salt: string }[], currency: string, floor: number): Promise<{ proof: string; inputs: GroupSumInputs }> {
  if (!items.length || items.length > GROUP_N) throw new Error(`from 1 to ${GROUP_N} contributions`);
  const asset = assetField(currency);
  const pad = <T>(xs: T[], z: T) => [...xs, ...Array(GROUP_N - xs.length).fill(z)] as T[];
  const inputs: GroupSumInputs = { cond: pad(items.map(i => hex(condCommitment(BigInt(i.min), asset, unhex(i.salt)))), hex(0n)), asset: hex(asset), floor };
  const proof = await proveWith('groupsum', { min: pad(items.map(i => String(i.min)), '0'), salt: pad(items.map(i => i.salt), hex(0n)), cond: inputs.cond, asset: inputs.asset, target: String(floor) }, groupSumPublic(inputs));
  return { proof, inputs };
}
export const movePublic = (p: MoveInputs, binding: string): string[] => [p.src_escrow, hex(BigInt(p.src_index)), p.src_line_cm, p.rem_cm, p.escrow, ...p.line_cm, ...p.line_index.map(i => hex(BigInt(i))), hex(BigInt(p.total_min)), p.cond, binding];
export const moveOutPublic = (p: MoveOutInputs, binding: string): string[] => [p.root, p.nf, p.escrow, p.terms, hex(BigInt(p.until)), hex(BigInt(p.back)), ...p.line_cm, ...p.line_index.map(i => hex(BigInt(i))), hex(BigInt(p.total_min)), p.cond, p.rem_cm, binding];
/** The destination of a hidden move as the fact names it: the destination deal, the hash of its terms (hashId → field), salt. */
export const moveCommit = (escrow: string, terms: string, salt: bigint) => hash([escrowField(escrow), escrowField(terms), salt], TAG.MCOMMIT);
/** A hidden move leaf in the note tree: line, destination (commit), deadline. */
export const moveLeaf = (lineCm: bigint, commit: bigint, until: number) => hash([lineCm, commit, BigInt(until)], TAG.MLEAF);
/** The nullifier of a hidden move leaf: from the payer's secret and the line — the same for all leaves of one line. */
export const moveNullifier = (sk: bigint, lineCm: bigint) => hash([sk, lineCm], TAG.MNF);
const claimFields = (p: ClaimInputs): string[] => [p.escrow, hex(BigInt(p.index)), p.line_cm, hex(BigInt(p.mode)), p.src_cm, p.cm_pay, p.cm_rest];
export const claimPublic = (p: ClaimInputs, binding: string): string[] => [...claimFields(p), hex(BigInt(p.drawn)), p.pay_seen, p.rest_seen, binding];
/** Claiming a taxable line (the claimtax circuit): the claim inputs, the hash of the rate table, the tax note to the treasury, the hash of its sealing and the masked amount. */
export interface ClaimTaxInputs extends ClaimInputs { tax_cm: string; /** The hash of the terms, from the plan. */ tax_terms: string; cm_tax: string; tax_ct: string; tax_seen: string }
export const claimTaxPublic = (p: ClaimTaxInputs, binding: string): string[] => [...claimFields(p), p.tax_cm, p.tax_terms, p.cm_tax, p.tax_ct, p.tax_seen, hex(BigInt(p.drawn)), p.pay_seen, p.rest_seen, binding];

/**
 * One proof engine per process: calls to it go one at a time (simultaneous calls
 * to the WASM engine from different parties in one process are unsafe). Proofs from blocks being decided go first (urgent):
 * a flood of operations must not hold up the consensus.
 */
const waiting: { urgent: (() => Promise<void>)[]; usual: (() => Promise<void>)[] } = { urgent: [], usual: [] };
let busy = false;
/** How many calls wait for the engine. */
export const proofQueue = (): number => waiting.urgent.length + waiting.usual.length;
function serial<T>(fn: () => Promise<T>, urgent = false): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    waiting[urgent ? 'urgent' : 'usual'].push(() => fn().then(resolve, reject));
    if (!busy) void drain();
  });
}
async function drain() {
  busy = true;
  for (let job; (job = waiting.urgent.shift() ?? waiting.usual.shift());) await job();
  busy = false;
}

/** Build a proof (in the wallet). */
export async function proveWith(n: CircuitName, witnessInputs: Record<string, unknown>, publicList: string[]): Promise<string> {
  const noir = new Noir(circuits[n]);
  const { witness } = await noir.execute(witnessInputs as never);
  const backend = await getBackend(n);
  const p = await serial(() => backend.generateProof(witness, OPTS));
  if (p.publicInputs.length !== publicList.length || p.publicInputs.some((x, i) => BigInt(x) !== BigInt(publicList[i]!))) throw new Error('the proof\'s public values do not match');
  return toB64u(p.proof);
}

/** Check a proof (at a network node). */
export async function verifyWith(n: CircuitName, proof: string, publicList: string[], urgent = false): Promise<boolean> {
  try { const backend = await getBackend(n); return await serial(() => backend.verifyProof({ proof: fromB64u(proof), publicInputs: publicList }, OPTS), urgent); }
  catch { return false; }
}

export async function shutdownZk() { if (api) { const a = await api; await a.destroy(); api = null; backends.clear(); } }
