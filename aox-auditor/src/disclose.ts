// Тот, кого назвал ордер (например, налоговая): собирает доли органов и открывает копии операций (spec 11).
import { HttpChannel, request, createEnvelope, unseal, openAudit, isSealed, MT_AUDIT_DISCLOSE, MT_AUDIT_SHARES, type KeyPair, type Did, type Warrant } from 'aox-core';
import { auditCopies, auditPayloadErrors, type AuditCopy, type AuditPayload } from '../../aox-chain/src/index.ts';

export interface Disclosed { copy: AuditCopy; payload: AuditPayload; /** копия не сходится с операцией в сети — почему */ errors: string[] }

/**
 * Открыть операции по ордеру: доли у органов (нужно k из них), копии — у сети. Каждая открытая копия сверяется с
 * операцией в сети по обязательствам: ложную копию видно. refused — какие органы отказали и почему.
 */
export async function disclose(keys: KeyPair, members: { did: Did; url: string }[], warrant: Warrant, o: { chainUrl: string }): Promise<{ items: Disclosed[]; refused: { did: Did; error: string }[] }> {
  const got = new Map<string, { x: number; y: string }[]>(), refused: { did: Did; error: string }[] = [];
  await Promise.all(members.map(async m => {
    try {
      const res = await request(new HttpChannel(m.url), keys, createEnvelope(keys, { to: m.did, type: MT_AUDIT_DISCLOSE, body: { warrant } as never }), MT_AUDIT_SHARES);
      for (const s of (res.body as { shares: { tx: string; share: unknown }[] }).shares) {
        if (!isSealed(s.share)) continue;
        const sh = await unseal(s.share, keys) as unknown as { x: number; y: string };
        got.set(s.tx, [...(got.get(s.tx) ?? []), sh]);
      }
    } catch (e) { refused.push({ did: m.did, error: (e as Error).message }); }
  }));
  const copies = await auditCopies(o.chainUrl, { ...(warrant.scope.escrow ? { escrow: warrant.scope.escrow } : {}), ...(warrant.scope.txs ? { txs: warrant.scope.txs } : {}) });
  const items: Disclosed[] = [];
  for (const copy of copies) {
    const shares = got.get(copy.tx) ?? [];
    if (shares.length < copy.sealed.k) continue;
    const payload = await openAudit(copy.sealed, shares) as unknown as AuditPayload;
    items.push({ copy, payload, errors: auditPayloadErrors(copy, payload) });
  }
  return { items, refused };
}
