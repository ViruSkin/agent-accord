// Test vectors of the contents of audit copies: from the numbers of a copy to the commitments in the network. bun scripts/gen-vectors-audit.ts
import { writeFileSync } from 'node:fs';
import { keyPairFromSeed, sealForAudit, toHex, type Json } from 'accord-core';
import { auditCms, auditContext, type AuditPayload } from '../src/audit.ts';

const seed = (n: number) => new Uint8Array(32).fill(n), f = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const auditors = [81, 82, 83].map(n => keyPairFromSeed(seed(n))), buyer = keyPairFromSeed(seed(84)).did, shop = keyPairFromSeed(seed(85)).did;
const escrow = `sha256:${'ab'.repeat(32)}`, own = { buyer: f(0x1001), shop: f(0x1002) };
const line = { to: shop, owner: own.shop, cap: 38_000, index: 0, blind: f(0x2001) };
const contents: AuditPayload[] = [
  { v: 0, kind: 'pool', by: buyer, currency: 'EUR', pub_in: 0, pub_out: 0, outs: [{ to: shop, owner: own.shop, value: 500, rho: f(0x3001) }, { to: buyer, owner: own.buyer, value: 1500, rho: f(0x3002) }] },
  { v: 0, kind: 'lock', by: buyer, owner: own.buyer, currency: 'EUR', escrow, change: { value: 2000, rho: f(0x3003) }, lines: [line] },
  { v: 0, kind: 'claim', by: shop, currency: 'EUR', escrow, pay: { to: shop, owner: own.shop, value: 37_000, rho: f(0x3004) }, rest: { to: buyer, owner: own.buyer, value: 1000, rho: f(0x3005) } },
  { v: 0, kind: 'move', by: buyer, owner: own.buyer, currency: 'EUR', escrow: `sha256:${'cd'.repeat(32)}`, from: { escrow, cm: f(0x4001) }, rem: { ...line, cap: 30_000, blind: f(0x2002) }, lines: [{ ...line, cap: 8000, blind: f(0x2003) }] },
];
const cases = await Promise.all(contents.map(async content => {
  const cms = auditCms(content), context = auditContext(cms);
  return { content, cms, context, copy: await sealForAudit(content as unknown as Json, auditors.map(a => a.did), 2, context) };
}));
writeFileSync(new URL('../../accord-protocol/test-vectors/v0/audit-copies.json', import.meta.url), JSON.stringify({
  description: 'Accord: the contents of audit copies, the commitments computed from them, the context and the copy sealed for three auditors, any two of whom open it. See spec/11-audit.md §Audit copy',
  keys: auditors.map(k => ({ seed_hex: toHex(k.secretKey), did: k.did, keyset: k.keyset })), k: 2, cases }, null, 2) + '\n');
