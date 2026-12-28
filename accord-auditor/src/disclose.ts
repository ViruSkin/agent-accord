// Whoever the warrant names (a tax authority, for example): collects the auditors' shares and opens copies of transactions (spec 11).
import { HttpChannel, request, createEnvelope, unseal, openAudit, isSealed, tagFinder, MT_AUDIT_DISCLOSE, MT_AUDIT_SHARES, type KeyPair, type Did, type Warrant, type HashId } from 'accord-core';
import { auditCopies, auditTags, auditConfig, auditPayloadErrors, type AuditCopy, type AuditPayload } from '../../accord-chain/src/index.ts';

export interface Disclosed { copy: AuditCopy; payload: AuditPayload; /** why the copy does not match the transaction on the network */ errors: string[] }

/**
 * Open transactions under a warrant: shares come from the auditors (k of them are needed), copies from the network. Every opened copy
 * is checked against the transaction on the network by its commitments: a false copy shows. refused — which auditors refused and why.
 */
export async function disclose(keys: KeyPair, members: { did: Did; url: string }[], warrant: Warrant, o: { chainUrl: string }): Promise<{ items: Disclosed[]; refused: { did: Did; error: string }[] }> {
  const got = new Map<string, { did: Did; x: number; y: string }[]>(), refused: { did: Did; error: string }[] = [];
  await Promise.all(members.map(async m => {
    try {
      const res = await request(new HttpChannel(m.url), keys, createEnvelope(keys, { to: m.did, type: MT_AUDIT_DISCLOSE, body: { warrant } as never }), MT_AUDIT_SHARES);
      for (const s of (res.body as { shares: { tx: string; share: unknown }[] }).shares) {
        if (!isSealed(s.share)) continue;
        const sh = await unseal(s.share, keys) as unknown as { x: number; y: string };
        got.set(s.tx, [...(got.get(s.tx) ?? []), { did: m.did, ...sh }]);
      }
    } catch (e) { refused.push({ did: m.did, error: (e as Error).message }); }
  }));
  const copies = await auditCopies(o.chainUrl, { ...(warrant.scope.escrow ? { escrow: warrant.scope.escrow } : {}), ...(warrant.scope.txs ? { txs: warrant.scope.txs } : {}) });
  const items: Disclosed[] = [];
  for (const copy of copies) {
    const shares = got.get(copy.tx) ?? [];
    // the copy of the jurisdiction whose auditors gave the shares
    const sealed = Object.values(copy.sealed).find(s => shares.length && shares.every(sh => s.shares.some(x => x.to === sh.did)));
    if (!sealed || shares.length < sealed.k) continue;
    const payload = await openAudit(sealed, shares.map(({ x, y }) => ({ x, y }))) as unknown as AuditPayload;
    items.push({ copy, payload, errors: auditPayloadErrors(copy, payload) });
  }
  return { items, refused };
}

/**
 * Find a person's transactions under a search warrant (scope.person): the auditors give this person's tag keys (k are needed), the network
 * gives the tags of copies for the period. No copy is opened: the result is transaction ids; opening them takes a separate warrant (txs).
 */
export async function searchPerson(keys: KeyPair, members: { did: Did; url: string }[], warrant: Warrant, o: { chainUrl: string; from?: number; to?: number }): Promise<{ txs: HashId[]; scanned: number; refused: { did: Did; error: string }[] }> {
  if (!warrant.scope.person) throw new Error('the warrant is not for a search by person');
  const cfg = await auditConfig(o.chainUrl);
  // the jurisdiction whose auditors are named
  const j = cfg?.jurisdictions.find(x => members.length && members.every(m => x.members.some(y => y.did === m.did)));
  if (!j) throw new Error('the auditors do not belong to one jurisdiction of the network');
  const given: Record<number, string> = {}, refused: { did: Did; error: string }[] = [];
  await Promise.all(members.map(async m => {
    try {
      const res = await request(new HttpChannel(m.url), keys, createEnvelope(keys, { to: m.did, type: MT_AUDIT_DISCLOSE, body: { warrant } as never }), MT_AUDIT_SHARES);
      const s = (res.body as { tagkey?: unknown }).tagkey;
      const i = j.members.findIndex(x => x.did === m.did);
      if (i >= 0 && isSealed(s)) given[i] = ((await unseal(s, keys)) as { key: string }).key;
    } catch (e) { refused.push({ did: m.did, error: (e as Error).message }); }
  }));
  const find = tagFinder(given, j.members.length, j.k);
  if (!find) return { txs: [], scanned: 0, refused };
  const tags = await auditTags(o.chainUrl, { from: o.from, to: o.to });
  const mine = tags.filter(t => t.tag?.[j.code]);
  return { txs: mine.filter(t => find(t.tag[j.code]!)).map(t => t.tx), scanned: mine.length, refused };
}
