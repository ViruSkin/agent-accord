// Key change (spec 01 §Key change, ADR 0022): a person changes keys with the next-key secret — the did, passport, journal,
// listings and wallet stay the same; whoever stole the old keys can do nothing more in their name.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { join } from 'node:path';
import { keyPairFromSeed, createEnvelope, request, HttpChannel, loadKeyFile, MT_INDEXER_SEARCH, RT_KEYS_ROTATED, type Json } from '../../accord-core/src/index.ts';
import { Wallet } from '../../accord-chain/src/index.ts';
import { postListing } from '../../accord-agent/examples/board/board.ts';
import { SCHEMA, LISTING } from '../../accord-agent/examples/board/profile.ts';
import { startBoardWorld, type BoardWorld } from '../src/board-world.ts';

let w: BoardWorld;
beforeAll(async () => { w = await startBoardWorld({ dir: new URL('../.test-data/keys/', import.meta.url).pathname }); }, 180_000);
afterAll(() => w?.stop());

describe('key change', () => {
  test('changed the keys — everything of one\'s own stays; the old keys are useless to the thief', async () => {
    const ann = await w.person('Asya', 'K-100', 100_000), bob = await w.person('Bogdan', 'K-200', 0);
    const a = ann.gw.agent, did = a.did;
    const listing = (title: string) => postListing(a, w.boardRef, { title, price: { amount: 50_000, currency: 'RUB' }, deals: ['direct'] }, { chain: w.chain, publicUrl: ann.url });
    expect((await listing('Film camera')).accepted).toBe(true);
    const address = JSON.stringify(a.payTo());
    // the thief took a copy of the current keys (but not the next-key secret — it is kept separately)
    const stolen = keyPairFromSeed(a.keys.secretKey, { next: a.keys.keyset.next });
    expect(stolen.did).toBe(did);

    const { rotation, record } = await a.rotateKeys();
    expect(rotation.n).toBe(1);
    expect(record.type).toBe(RT_KEYS_ROTATED);
    expect(a.did).toBe(did);

    // after the change: the passport, a deposit from the same wallet, the board accepts the new signatures
    const before = w.bal(a.party);
    expect((await listing('Fast lens')).accepted).toBe(true);
    expect(w.bal(a.party)).toBe(before - 1000);
    // the previous listing (signed with the old set before the change) is still there
    const found = (await bob.gw.agent.searchEverywhere({ schema: SCHEMA, type: LISTING, text: 'camera' })).hits;
    expect(found.map(h => h.author)).toEqual([did]);

    // the thief: a request to the board with the old keys is rejected
    const schema = a.indexers().find(i => i.did === w.boardRef.did)!.schemas.find(s => s.name === SCHEMA)!;
    const env = createEnvelope(stolen, { to: w.boardRef.did, type: MT_INDEXER_SEARCH, body: { v: 0, schema: schema.id, type: LISTING } as unknown as Json });
    await expect(request(new HttpChannel(w.boardUrl), stolen, env)).rejects.toThrow();
    // and the same request with the new keys passes
    await request(new HttpChannel(w.boardUrl), a.keys, createEnvelope(a.keys, { to: w.boardRef.did, type: MT_INDEXER_SEARCH, body: { v: 0, schema: schema.id, type: LISTING } as unknown as Json }));

    // after a restart: keys from the file — the same did, the new set, the same wallet address
    const again = loadKeyFile(join(a.dir, 'keys.json'));
    expect([again.did, again.gen]).toEqual([did, 1]);
    expect(JSON.stringify(new Wallet(again).address)).toBe(address);
  });
});
