import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync, readFileSync } from 'node:fs';
import {
  generateKeyPair, Log, MemoryLogStorage, createMessageServer, serveParticipant, replyTo, issueCredential, signReceipt, recordId, verifyChain, HttpChannel,
  fetchLog, RT_SCHEMA, MT_INDEXER_SCHEMAS, MT_INDEXER_SCHEMA_LIST, MT_INDEXER_REGISTER, MT_INDEXER_RECEIPT,
  type SchemaBody, type Json, type Disclosure, type Credential,
} from 'aox-core';
import { Node, startServer, MT_VERIFIER_APPLY, MT_VERIFIER_STATUS, MT_VERIFIER_APPLICATION } from '../src/index.ts';
import { publishCatalog, type ShopFile } from '../examples/shop/publish-catalog.ts';

const dir = new URL('../.test-data/node/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
const stops: { stop(f?: boolean): void }[] = [];
afterAll(() => { stops.forEach(s => s.stop(true)); rmSync(dir, { recursive: true, force: true }); });
const url = (s: { port: number | undefined }) => `http://127.0.0.1:${s.port}`;

// --- подделка верификатора ---
const verifier = generateKeyPair();
let bundle: { credential: Credential; disclosures: Disclosure[] } | null = null;
const verSrv = serveParticipant({ keys: verifier, port: 0, handlers: {
  [MT_VERIFIER_APPLY]: async e => {
    bundle = issueCredential(verifier, { subject: e.from, kind: 'organization', ttlMs: 86_400_000, claims: { organization: true, ...((e.body as unknown as { claims: Record<string, Json> }).claims) } });
    return replyTo(verifier, e, { type: MT_VERIFIER_APPLICATION, body: { id: 'AAAAAAAAAAAAAAAAAAAAAA', status: 'pending', reason: null } });
  },
  [MT_VERIFIER_STATUS]: async e => replyTo(verifier, e, { type: MT_VERIFIER_APPLICATION, body: { id: 'AAAAAAAAAAAAAAAAAAAAAA', status: 'approved', reason: null, ...(bundle as unknown as Record<string, Json>) } }),
}, streams: {
  'verifier.watch': (e, send) => { send(MT_VERIFIER_APPLICATION, { id: 'AAAAAAAAAAAAAAAAAAAAAA', status: 'approved', reason: null, ...(bundle as unknown as Record<string, Json>) }); },
} }); stops.push(verSrv);

// --- подделка индексатора со схемой из примера ---
const ixKeys = generateKeyPair();
const ixLog = await Log.open(ixKeys, new MemoryLogStorage());
const goods = JSON.parse(readFileSync(new URL('../../aox-indexer/examples/goods-indexer/schema.json', import.meta.url), 'utf8')) as SchemaBody;
await ixLog.append({ type: RT_SCHEMA, body: goods as unknown as Json });
let lastRegister: Record<string, Json> | null = null;
let lie = false;
const node = await Node.init(dir, {});
const receipt = async (e: { from: string }) => {
  const recs = (await fetchLog(new HttpChannel(url(nodeSrv)), ixKeys, node.did)).records;
  const head = verifyChain(recs);
  if (!head.ok || !head.head) throw new Error('bad');
  return signReceipt(ixKeys, { author: node.did, seq: head.head.seq, head: lie ? ('sha256:' + '0'.repeat(64)) as never : head.head.id, accepted: recs.map(r => recordId(r)), rejected: [], accepted_at: new Date().toISOString() });
};
const ixSrv = Bun.serve({ port: 0, fetch: createMessageServer(ixKeys, {
  [MT_INDEXER_SCHEMAS]: async e => replyTo(ixKeys, e, { type: MT_INDEXER_SCHEMA_LIST, body: { schemas: (await ixLog.list()) as unknown as Json } }),
  [MT_INDEXER_REGISTER]: async e => { lastRegister = e.body as Record<string, Json>; return replyTo(ixKeys, e, { type: MT_INDEXER_RECEIPT, body: (await receipt(e)) as unknown as Json }); },
}) }); stops.push(ixSrv);
const nodeSrv = startServer(node, 0); stops.push(nodeSrv);
node.setConfig({ public_url: url(nodeSrv) });

const shop = JSON.parse(readFileSync(new URL('../examples/shop/shop.json', import.meta.url), 'utf8')) as ShopFile;

describe('узел', () => {
  test('паспорт организации: заявка и получение', async () => {
    await node.applyCredential(verifier.did, url(verSrv), shop.organization_claims);
    const s = await node.awaitCredential();
    expect(s.status).toBe('approved');
    expect(s.credential?.subject).toBe(node.did);
  });

  test('схемы индексатора', async () => {
    const s = await node.fetchSchemas(ixKeys.did, url(ixSrv));
    expect(s.schemas.map(x => x.name)).toEqual(['goods']);
  });

  test('запись не по схеме не публикуется', async () => {
    await expect(node.publish(ixKeys.did, 'goods', 'commerce.listing', { title: 'без обязательных полей' })).rejects.toThrow(/не подходит/);
    expect(await node.log.head()).toBeNull();
  });

  test('пример магазина: каталог публикуется, повтор не дублирует', async () => {
    expect(await publishCatalog(node, ixKeys.did, 'goods', shop)).toBe(1 + shop.locations.length + shop.listings.length);
    expect(await publishCatalog(node, ixKeys.did, 'goods', shop)).toBe(0);
    const changed = structuredClone(shop);
    ((changed.listings[0] as { variants: { price: { amount: number } }[] }).variants[0]!.price.amount) = 14900;
    expect(await publishCatalog(node, ixKeys.did, 'goods', changed)).toBe(1);
  });

  test('регистрация раскрывает только выбранные утверждения', async () => {
    const r = await node.register(ixKeys.did, shop.disclose);
    expect(r.seq).toBe(7);
    const names = (lastRegister!.disclosures as unknown as Disclosure[]).map(d => d.name).sort();
    expect(names).toEqual(['legal_name', 'organization']);
    expect(JSON.stringify(lastRegister)).not.toContain('Складская');
  });

  test('квитанция с чужой историей отклоняется', async () => {
    lie = true;
    await expect(node.register(ixKeys.did, shop.disclose)).rejects.toThrow(/другую историю/);
    lie = false;
    expect((await node.register(ixKeys.did, shop.disclose)).seq).toBe(7);
  });
});
