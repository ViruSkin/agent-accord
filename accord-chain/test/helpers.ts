import { generateKeyPair, issueCredential, type KeyPair, type Did } from 'accord-core';
import { sha512 } from '@noble/hashes/sha2.js';
import { bindGenesis, DEFAULT_PARAMS, type ChainNode, type Genesis } from '../src/index.ts';

export const YEAR = 365 * 24 * 3600_000;
export function world(n = 4, time = Date.now()) {
  const accreditor = generateKeyPair(), ledger = generateKeyPair();
  const nodes = Array.from({ length: n }, () => generateKeyPair());
  const issuerA = generateKeyPair(), issuerB = generateKeyPair(), verifier = generateKeyPair(), depository = generateKeyPair();
  const g = bindGenesis({ v: 0, chain: 'accord-test', ledger: ledger.did, time, accreditors: [accreditor.did],
    accreditations: [
      ...nodes.map(k => ({ subject: k.did, roles: ['validator'], until: time + YEAR })),
      { subject: issuerA.did, roles: ['issuer', 'validator'].slice(0, 1), until: time + YEAR },
      { subject: issuerB.did, roles: ['issuer'], until: time + YEAR },
      { subject: verifier.did, roles: ['verifier', 'people', 'reserve'], until: time + YEAR },
      { subject: depository.did, roles: ['depository'], until: time + YEAR },
    ],
    params: DEFAULT_PARAMS });
  return { g, accreditor, ledger, nodes, issuerA, issuerB, verifier, depository };
}

/** Which person a passport is about (ADR 0163): the same document — the same anchor. */
export const personAnchor = (document: string) => `anchor:network:${Buffer.from(sha512(new TextEncoder().encode(document))).toString('hex')}`;
export function passport(verifier: KeyPair, subject: Did, kind: 'person' | 'organization', claims: Record<string, unknown> = {}, now = new Date()) {
  const { credential, disclosures } = issueCredential(verifier, { subject, kind, claims: { human: true, ...claims } as never, ttlMs: YEAR, now });
  return { credential, disclosures };
}

/** The node has taken every block the others have decided: a node may be a moment behind, and its file with it. */
export const caughtUp = (n: ChainNode, others: ChainNode[]): Promise<void> => new Promise(ok => {
  const height = Math.max(...others.map(x => x.height)), done = () => { if (n.height < height) return false; off(); ok(); return true; };
  const off = n.onBlock(() => { done(); });
  done();
});
