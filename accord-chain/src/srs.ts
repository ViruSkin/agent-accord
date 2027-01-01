// The common parameters of the proofs (ADR 0178): in the repository, not from somebody's server, and checked before use
import { readFileSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex } from 'accord-core';

/** The first 2^17 points of the Aztec Ignition ceremony, compressed, and its τ·G₂. Enough for the largest circuit (claimtax). */
const HASHES = {
  'bn254_g1.dat': 'fad8203ae1fd103658d4bb33b2b4cf126a28352b5de4684737cff23cc15fb94b',
  'bn254_g2.dat': '01797bfc4de5a96f0e516a9ea4537d18786dc30cb991aca4274c95822b69c32f',
};
/** With other parameters whoever made them could prove anything: create money, take somebody else's. So a wrong file is an error, not a warning. */
export function checkedSrs(name: keyof typeof HASHES, bytes: Uint8Array): Uint8Array {
  if (toHex(sha256(bytes)) !== HASHES[name]) throw new Error(`srs/${name} is not the file the proofs are built on (damaged or replaced): take it again from the accord-chain repository`);
  return bytes;
}
const file = (name: keyof typeof HASHES) => checkedSrs(name, new Uint8Array(readFileSync(new URL(`../srs/${name}`, import.meta.url))));
export const srsFiles = (): { g1: Uint8Array; g2: Uint8Array } => ({ g1: file('bn254_g1.dat'), g2: file('bn254_g2.dat') });
