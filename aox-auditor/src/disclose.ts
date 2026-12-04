// Тот, кого назвал ордер (например, налоговая): собирает доли органов и открывает копии операций (spec 11).
import { HttpChannel, request, createEnvelope, unseal, openAudit, isSealed, tagFinder, MT_AUDIT_DISCLOSE, MT_AUDIT_SHARES, type KeyPair, type Did, type Warrant, type HashId } from 'aox-core';
import { auditCopies, auditTags, auditConfig, auditPayloadErrors, type AuditCopy, type AuditPayload } from '../../aox-chain/src/index.ts';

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

/**
 * Найти операции человека по ордеру на поиск (scope.person): у органов — ключи метки этого человека (нужно k), у сети —
 * метки копий за период. Ни одна копия не открывается: результат — id операций; открыть их — отдельный ордер (txs).
 */
export async function searchPerson(keys: KeyPair, members: { did: Did; url: string }[], warrant: Warrant, o: { chainUrl: string; from?: number; to?: number }): Promise<{ txs: HashId[]; scanned: number; refused: { did: Did; error: string }[] }> {
  if (!warrant.scope.person) throw new Error('ордер не на поиск по человеку');
  const cfg = await auditConfig(o.chainUrl);
  if (!cfg) throw new Error('в сети нет органов аудита');
  const given: Record<number, string> = {}, refused: { did: Did; error: string }[] = [];
  await Promise.all(members.map(async m => {
    try {
      const res = await request(new HttpChannel(m.url), keys, createEnvelope(keys, { to: m.did, type: MT_AUDIT_DISCLOSE, body: { warrant } as never }), MT_AUDIT_SHARES);
      const s = (res.body as { tagkey?: unknown }).tagkey;
      const i = cfg.members.findIndex(x => x.did === m.did);
      if (i >= 0 && isSealed(s)) given[i] = ((await unseal(s, keys)) as { key: string }).key;
    } catch (e) { refused.push({ did: m.did, error: (e as Error).message }); }
  }));
  const find = tagFinder(given, cfg.members.length, cfg.k);
  if (!find) return { txs: [], scanned: 0, refused };
  const tags = await auditTags(o.chainUrl, { from: o.from, to: o.to });
  return { txs: tags.filter(t => t.tag && find(t.tag)).map(t => t.tx), scanned: tags.length, refused };
}
