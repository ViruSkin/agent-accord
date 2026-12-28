// Will (spec 12 §Will, ADR 0133): who gets the money of a shielded wallet when its owner dies. The network knows neither the owner nor the heirs:
// a one-time key, the hash of the shares and sealed letters. The heirs' letters open only after the registry's record and the time to object.
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalBytes, concat, fromB64u, generateKeyPair, isDid, signBytes, toB64u, utf8, verifyBytes, viewPair, type Did, type KeyPair } from 'accord-core';
import { decryptFor, encryptFor, isNoteCipher, type NoteCipher } from './notes.ts';
import { hash, hex, isFieldHex, TAG, unhex } from './zk.ts';
import type { ShieldedAddress } from './wallet.ts';

/** Heirs under one will: the network always sees this many letters. */
export const MAX_HEIRS = 8, MAX_KEEPERS = 8, MAX_WILL_WAIT = 366 * 86_400_000;
export interface Heir { /** The heir's address: a person's, or of a joint purse. */ to: ShieldedAddress; /** Share in basis points; all together — 10 000. */ bp: number }
/** What the network keeps. key — the owner's one-time key; registry — whose word on the death counts; wait — the time to object. */
export interface WillTerms { registry: Did; /** Hash of the heirs and shares; null — the will is withdrawn. */ terms: string | null; wait: number;
  /** sha256 of the key the letters are sealed with. */ seal: string; /** The letters to the heirs, sealed; always MAX_HEIRS. */ letters: string[]; /** The same key for each keeper, unnamed. */ keys: NoteCipher[] }
export interface WillState extends WillTerms { key: Did; state: 'set' | 'due' | 'open'; /** When it opens if nobody objects. */ at: number | null; /** The key of the letters, once a keeper has given it. */ handed: string | null }
/** What an heir gets: enough to see the notes and to take the heir's share, not enough to spend. */
export interface WillLetter { will: string; nk: string; auth: string; view: string; heirs: { owner: string; bp: number }[]; salt: string; heir: number }
export interface TakeInputs { root: string; nf: [string, string, string, string]; will: string; terms: string; heir: number; cm: [string] }

export const takePublic = (p: TakeInputs, binding: string): string[] => [p.root, ...p.nf, p.will, p.terms, hex(BigInt(p.heir)), p.cm[0], binding];
export const padHeirs = (heirs: { owner: string; bp: number }[]) => [...heirs, ...Array.from({ length: MAX_HEIRS - heirs.length }, () => ({ owner: hex(0n), bp: 0 }))];
/** The hash of the heirs, their shares and a salt. */
export const willTermsCm = (heirs: { owner: string; bp: number }[], salt: string): string => hex(hash([...padHeirs(heirs).flatMap(h => [unhex(h.owner), BigInt(h.bp)]), unhex(salt)], TAG.WILL));
/** An heir's share of one note: between the borders of the shares, so that all of them make up exactly the note. */
export function shareOf(value: number, heirs: { bp: number }[], k: number): number {
  const lo = heirs.slice(0, k).reduce((s, h) => s + h.bp, 0), hi = lo + heirs[k]!.bp, cut = (bp: number) => BigInt(value) * BigInt(bp) / 10_000n;
  return Number(cut(hi) - cut(lo));
}
export function heirErrors(heirs: Heir[]): string[] {
  if (!Array.isArray(heirs) || heirs.length < 1 || heirs.length > MAX_HEIRS) return [`heirs: from 1 to ${MAX_HEIRS}`];
  if (!heirs.every(h => isFieldHex(h?.to?.owner) && typeof h.to.did === 'string' && Number.isSafeInteger(h.bp) && h.bp > 0)) return ['heirs: { to, bp } with a positive share'];
  if (new Set(heirs.map(h => h.to.owner)).size !== heirs.length) return ['heirs: the same address twice'];
  return heirs.reduce((s, h) => s + h.bp, 0) === 10_000 ? [] : ['heirs: the shares must make up 10 000'];
}
export function willErrors(raw: unknown): string[] {
  const b = raw as Partial<WillTerms> | null;
  if (!b || !isDid(b.registry)) return ['registry: a did'];
  if (b.terms !== null && !isFieldHex(b.terms)) return ['terms: a hash or null'];
  if (!Number.isSafeInteger(b.wait) || b.wait! < 0 || b.wait! > MAX_WILL_WAIT) return ['wait: up to a year'];
  if (typeof b.seal !== 'string' || !/^[0-9a-f]{64}$/.test(b.seal)) return ['seal: sha256'];
  if (!Array.isArray(b.letters) || b.letters.length !== MAX_HEIRS || !b.letters.every(l => typeof l === 'string' && l.length <= 8192)) return [`letters: ${MAX_HEIRS}`];
  if (!Array.isArray(b.keys) || b.keys.length < 1 || b.keys.length > MAX_KEEPERS || !b.keys.every(isNoteCipher)) return [`keys: from 1 to ${MAX_KEEPERS} keepers`];
  return [];
}

const aes = (k: Uint8Array) => crypto.subtle.importKey('raw', k as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);
/** The letters under one key, the key for each keeper. A keeper alone learns nothing: every letter inside is encrypted for its heir. */
export async function sealLetters(letter: Omit<WillLetter, 'heir'>, heirs: Heir[], keepers: Did[]): Promise<Pick<WillTerms, 'seal' | 'letters' | 'keys'>> {
  if (!keepers.length || keepers.length > MAX_KEEPERS) throw new Error(`from 1 to ${MAX_KEEPERS} keepers`);
  const key = crypto.getRandomValues(new Uint8Array(32)), k = await aes(key), blank = '0'.repeat(JSON.stringify({ ...letter, heir: 0 }).length - 2);
  const letters: string[] = [];
  for (let i = 0; i < MAX_HEIRS; i++) {
    // empty places look like letters: how many heirs there are is not seen even after the opening
    const c = await (heirs[i] ? encryptFor({ ...letter, heir: i }, heirs[i]!.to) : encryptFor(blank, { did: generateKeyPair().did, owner: '', view: viewPair(crypto.getRandomValues(new Uint8Array(32))).pub }));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    letters.push(`${toB64u(iv)}.${toB64u(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(JSON.stringify(c)))))}`);
  }
  letters.sort();                                                         // the order says nothing
  return { seal: Buffer.from(sha256(key)).toString('hex'), letters, keys: await Promise.all(keepers.map(d => encryptFor({ key: toB64u(key) }, d))) };
}
export const sealFits = (seal: string, key: unknown): key is string => { try { return typeof key === 'string' && key.length === 43 && Buffer.from(sha256(fromB64u(key))).toString('hex') === seal; } catch { return false; } };
/** The letters as given by a keeper: still encrypted for the heirs. */
export async function unsealLetters(letters: string[], key: string): Promise<NoteCipher[]> {
  const k = await aes(fromB64u(key)), out: NoteCipher[] = [];
  for (const l of letters) try { const [iv, ct] = l.split('.').map(fromB64u) as [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>]; out.push(JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, ct))) as NoteCipher); } catch { /* not a letter */ }
  return out;
}
/** A letter is true if it is of this will, opens the terms on the network and names an heir. */
export function letterFits(l: unknown, will: string, terms: string | null): l is WillLetter {
  const x = l as WillLetter | null;
  try { return !!x && typeof x === 'object' && x.will === will && [x.nk, x.auth, x.salt].every(isFieldHex) && fromB64u(x.view).length === 32 && Array.isArray(x.heirs) && !!x.heirs[x.heir] && willTermsCm(x.heirs, x.salt) === terms; } catch { return false; }
}

/** Filing a will with its registry: whoever has the will's one-time key says whose it is. */
export interface WillFiling { chain: string; will: string; owner: Did; registry: Did }
const filingBytes = (f: WillFiling) => concat(utf8('accord/will-file/v1\n'), canonicalBytes({ chain: f.chain, will: f.will, owner: f.owner, registry: f.registry }));
export const fileWillSig = (key: KeyPair, f: WillFiling): string => toB64u(signBytes(key, filingBytes(f)));
export const fileWillFits = (key: Did, sig: unknown, f: WillFiling): boolean => { try { return typeof sig === 'string' && !!verifyBytes(key, fromB64u(sig), filingBytes(f), { live: true }); } catch { return false; } };
