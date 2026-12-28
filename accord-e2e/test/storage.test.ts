// Storage (spec 13, ADR 0032): a shop sets up a journal mirror, the indexer reports it in the search results, the buyer
// reads the shop window from the mirror when the shop is unavailable; files by digest.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(120_000);
import { rmSync } from 'node:fs';
import { putBlob, getBlob, recordId, subscribePossession, possessionErrors, signWarrant, removeByWarrant, generateKeyPair, fetchLog, HttpChannel, RT_STORAGE_REMOVED, type PossessionProof, type HashId } from '../../accord-core/src/index.ts';
import { beaconAt } from '../../accord-chain/src/index.ts';
import { join } from 'node:path';
import { Storage } from '../../accord-storage/src/index.ts';
import { startWorld, CUR, type World } from '../src/world.ts';
import { Party } from '../../accord-chain/src/index.ts';
import { StorageDesk } from '../../accord-storage/examples/contract/storage-desk.ts';
import { hireStorage } from '../../accord-agent/examples/storage/contract.ts';
import { startServer as nodeServe } from '../../accord-node/src/index.ts';

const dir = new URL('../.test-data/storage/', import.meta.url).pathname;
let w: World, st: Storage, srv: ReturnType<Storage['serve']>, stUrl: string;
beforeAll(async () => {
  rmSync(dir + 'st', { recursive: true, force: true });
  w = await startWorld({ dir, policy: { confirm_ms: 3 * 86_400_000, handover_ms: 2 * 86_400_000 } });
  st = Storage.init(dir + 'st', { owners: [w.shop.node.did, w.agent.did] });
  srv = st.serve({ port: 0 });
  stUrl = `http://127.0.0.1:${srv.port}`;
}, 180_000);
afterAll(() => { srv?.stop(true); w?.stop(); });

describe('storage', () => {
  test('the shop sets up a mirror; the indexer reports it; the shop window is read from the mirror when the shop is unavailable', async () => {
    const shop = w.shop.node, ix = w.indexers[0]!.ix.did;
    const wait = shop.watching(ix);
    const receipt = await shop.useStorage(st.did, stUrl);
    expect(receipt.author).toBe(shop.did);
    const rec = (await shop.log.list()).at(-1)!;
    if (wait) await shop.indexedBy(ix, rec);                         // the indexer accepted the record about mirrors
    const { hits } = await w.agent.searchEverywhere({ schema: 'goods', type: 'commerce.listing', filters: [] });
    const hit = hits.find(h => h.author === shop.did)!;
    expect(hit.mirrors).toEqual([{ did: st.did, url: stUrl }]);
    // the shop "went down": its address does not respond — the journal comes from the mirror, the shop's signatures are verified
    const r = await w.agent.readLog(shop.did, { url: 'http://127.0.0.1:1', mirrors: hit.mirrors });
    expect(r.from).toBe(st.did);
    expect(r.records.some(x => recordId(x) === hit.id)).toBe(true);
    expect(r.head?.seq).toBe((await shop.log.head())!.seq);
  });

  test('the shop is offline — the indexer continues its journal through the mirror; it came back — from the shop again', async () => {
    const shop = w.shop.node, ix = w.indexers[0]!.ix;
    expect(ix.followingFrom(shop.did)).toBe('author');
    // the shop switched off: the subscription broke — the indexer moves to the mirror at once (on the disconnect event)
    const switched = new Promise<string>(res => { const off = ix.onSource((d, s) => { if (d === shop.did) { off(); res(s); } }); });
    w.shop.server.stop(true);
    expect(await switched).toBe(st.did);
    // while the shop is off, its window is still in the search: the indexer keeps the journal through the mirror
    const { hits } = await w.agent.searchEverywhere({ schema: 'goods', type: 'commerce.listing', filters: [] });
    expect(hits.some(h => h.author === shop.did)).toBe(true);
    // the shop came back: at startup it introduces itself to the indexers again — they resubscribe to the shop itself
    const back = new Promise<string>(res => { const off = ix.onSource((d, s) => { if (d === shop.did) { off(); res(s); } }); });
    const again = nodeServe(shop, Number(new URL(w.shop.url).port), '127.0.0.1', {});
    try {
      expect(await back).toBe('author');
      await shop.useStorage(st.did, stUrl);                           // and again asks the mirror to fetch the new entries
      const last = (await shop.log.list()).filter(r => r.type === 'commerce.listing').at(-1)!;
      const rec = await shop.log.append({ type: last.type, schema: last.schema, body: last.body });
      await shop.indexedBy(ix.did, rec);
    } finally { again.stop(true); }
  });

  test('product photo: upload with a receipt, served by digest from any storage', async () => {
    const photo = new TextEncoder().encode('JPEG…'.repeat(5000));
    const rc = await putBlob(stUrl, w.shop.node.keys, st.did, photo, new Date(Date.now() + 30 * 86_400_000));
    expect(await getBlob(stUrl, rc.blob!)).toEqual(photo);
  });
});

describe('proof of storage without a request (spec 13, ADR 0056)', () => {
  test('at the contract\'s deadlines the storage itself shows the chunks chosen by the network beacon; one that lost the file stays silent', async () => {
    const chain = { chain: w.chain.chain, validators: w.trustedChains[0]!.validators };
    const beacon = (at: number, wait = true) => beaconAt(w.chain.url, at, { ...chain, wait }).then(b => b!);
    st.useBeacon(at => beacon(at));
    rmSync(dir + 'bad', { recursive: true, force: true });
    const bad = Storage.init(dir + 'bad', { owners: [w.agent.did] });
    const badSrv = bad.serve({ port: 0 }), badUrl = `http://127.0.0.1:${badSrv.port}`;
    bad.useBeacon(at => beacon(at));
    try {
      const bytes = crypto.getRandomValues(new Uint8Array(300_000));
      const checks = [new Date(Date.now() + 1500), new Date(Date.now() + 3000)];
      const until = new Date(Date.now() + 86_400_000);
      const receipt = await putBlob(stUrl, w.agent.keys, st.did, bytes, until, { checks });
      const r2 = await putBlob(badUrl, w.agent.keys, bad.did, bytes, until, { checks });
      expect(receipt.root).toBe(r2.root);
      rmSync(join(dir + 'bad', 'blobs', receipt.blob!.replace('sha256:', '')));     // the dishonest storage threw the file away
      // the owner is subscribed to the proofs — they arrive by themselves when made
      const got: PossessionProof[] = [], fromBad: PossessionProof[] = [];
      const all = new Promise<void>(res => { const sub = subscribePossession(stUrl, w.agent.keys, st.did, receipt.blob!, p => { got.push(...p); if (got.length >= 2) { sub.close(); res(); } }); });
      const subBad = subscribePossession(badUrl, w.agent.keys, bad.did, receipt.blob!, p => fromBad.push(...p));
      // after the deadlines blocks keep coming in the network (ordinary operations): the beacon of a deadline is the first block not before it
      for (const c of checks) { await Bun.sleep(Math.max(0, c.getTime() - Date.now()) + 50); await w.mint(w.agent.payTo(), 1); }
      await all;
      subBad.close();
      for (const [i, p] of got.entries()) {
        const b = await beacon(checks[i]!.getTime(), false);
        expect(possessionErrors(p, { storage: st.did, owner: w.agent.did, blob: receipt.blob as HashId, root: receipt.root!, size: receipt.size!, check: checks[i]!.toISOString(), beacon: b })).toEqual([]);
        expect(b.time).toBeGreaterThanOrEqual(checks[i]!.getTime());
      }
      expect(got[0]!.chunks.map(c => c.i)).not.toEqual(got[1]!.chunks.map(c => c.i));
      expect(fromBad).toEqual([]);
    } finally { badSrv.stop(true); }
  });
});

describe('storage contract (storage/v0, ADR 0058)', () => {
  test('payment for each period — on a proof by the deadline; a storage without the file gets no money, everything returns to the owner', async () => {
    const vals = w.trustedChains[0]!.validators;
    const beacon = (at: number) => beaconAt(w.chain.url, at, { chain: w.chain.chain, validators: vals, wait: true }).then(b => b!);
    const arbiters = w.arbiters.map(x => ({ did: x.a.did, url: x.url }));
    const mk = async (name: string) => {
      rmSync(dir + name, { recursive: true, force: true });
      const s = Storage.init(dir + name, { owners: [w.agent.did] });
      const party = await Party.open({ dir: join(dir + name, 'chain'), keys: s.keys, url: w.chain.url, chain: w.chain.chain });
      await w.mint(party.address, 50_000); await party.wallet.waitBalance(CUR, 50_000);       // for the deposit
      const desk = new StorageDesk(s, party, { chains: [w.chain.did], price_per_check: { amount: 5_000, currency: CUR }, stake: { amount: 20_000, currency: CUR }, arbiters: arbiters.map(a => a.did), arbiter_fee_max: 5_000 });
      s.useBeacon(beacon);
      const srv = s.serve({ port: 0, extra: desk.handlers() });
      return { s, party, desk, srv, ref: { did: s.did, url: `http://127.0.0.1:${srv.port}` } };
    };
    const good = await mk('st-good'), bad = await mk('st-bad');
    try {
      const times = { checks_ms: [4_000, 8_000], window_ms: 4_000, review_ms: 60_000 };
      const accepted: number[] = [];
      let done!: () => void;
      const allAccepted = new Promise<void>(r => { done = r; });
      const g = await hireStorage(w.agent, good.ref, crypto.getRandomValues(new Uint8Array(50_000)), { ...times, chain: w.chain, validators: vals, maxPerCheck: 10_000, arbiters,
        onAccepted: k => { accepted.push(k); if (accepted.length === 2) done(); } });
      const before = good.party.wallet.balance(CUR);
      // the dishonest one: received the file and threw it away
      const b = await hireStorage(w.agent, bad.ref, crypto.getRandomValues(new Uint8Array(50_000)), { ...times, chain: w.chain, validators: vals, maxPerCheck: 10_000, arbiters });
      rmSync(join(dir + 'st-bad', 'blobs', b.receipt.blob!.replace('sha256:', '')));
      const badClosed = new Promise<void>(r => { const off = w.agent.party!.on(e => { if (e.escrow === b.id && w.agent.party!.deal(b.id)?.closed) { off(); r(); } }); });
      await allAccepted;
      expect(accepted.sort()).toEqual([0, 1]);
      await good.party.wallet.waitBalance(CUR, before + 10_000);            // both periods are paid (the deposit came back too)
      await badClosed;                                                      // the deadlines passed without proofs — the deal is closed with a refund
      // the deposit came back, there is no payment: the storage has exactly what it had (the periods are cancelled, the money goes to the owner)
      await bad.party.wallet.waitBalance(CUR, 50_000);
      expect(bad.party.wallet.balance(CUR)).toBe(50_000);
      expect(w.agent.party!.deal(b.id)!.facts.some(f => f.event.startsWith('held_'))).toBe(false);
      expect(bad.s.proofs(b.receipt.blob!)).toEqual([]);
      g.stop(); b.stop();
    } finally { good.srv.stop(true); bad.srv.stop(true); good.party.close(); bad.party.close(); }
  });
});

describe('removal by court decision (spec 13, ADR 0061)', () => {
  test('a warrant from a trusted court: the file is no longer served (451), the journal record in the mirror is a stub; the execution is visible in the storage\'s journal', async () => {
    const court = generateKeyPair(), fake = generateKeyPair();
    rmSync(dir + 'st-court', { recursive: true, force: true });
    const s = Storage.init(dir + 'st-court', { owners: [w.shop.node.did, w.agent.did], courts: [court.did] });
    const sv = s.serve({ port: 0 }), url = `http://127.0.0.1:${sv.port}`;
    // the shop is online (the previous test switched it off): the mirror fetches the journal from it
    const shopSrv = nodeServe(w.shop.node, Number(new URL(w.shop.url).port), '127.0.0.1', {});
    try {
      const shop = w.shop.node;
      const photo = new TextEncoder().encode('someone else\'s photo without consent'.repeat(200));
      const rc = await putBlob(url, w.agent.keys, s.did, photo, new Date(Date.now() + 86_400_000));
      await shop.useStorage(s.did, url);
      const target = (await shop.log.list()).find(r => r.type === 'commerce.listing')!;
      const id = recordId(target);
      const scope = { remove: { blobs: [rc.blob!], records: [id], author: shop.did } };
      // not the storage's court, or not addressed to this storage — not executed
      await expect(removeByWarrant(url, w.agent.keys, s.did, signWarrant(fake, { to: s.did, scope, reason: 'request', ttlMs: 60_000 }))).rejects.toThrow(/court/);
      await expect(removeByWarrant(url, w.agent.keys, s.did, signWarrant(court, { to: st.did, scope, reason: 'decision', ttlMs: 60_000 }))).rejects.toThrow(/not for removal/);
      // anyone can deliver a court warrant (here, the person in the photo): the court's signature decides
      const warrant = signWarrant(court, { to: s.did, scope, reason: 'court decision: photo without consent, the listing with it', ttlMs: 60_000 });
      const rec = await removeByWarrant(url, w.agent.keys, s.did, warrant);
      expect(rec.type).toBe(RT_STORAGE_REMOVED);
      const r = await fetch(`${url}/blob/${rc.blob}`);
      expect(r.status).toBe(451);
      await expect(putBlob(url, w.agent.keys, s.did, photo, new Date(Date.now() + 86_400_000))).rejects.toThrow(/court/);
      // mirror: a stub in place of the record, the chain is consistent, the content is gone
      const got = await w.agent.readLog(shop.did, { url: 'http://127.0.0.1:1', mirrors: [{ did: s.did, url }] });
      expect(got.from).toBe(s.did);
      expect(got.head?.seq).toBe((await shop.log.head())!.seq);              // the whole chain is from the mirror
      expect(got.records.some(x => recordId(x) === id)).toBe(false);
      expect(s.entries(shop.did).some(e => (e as { id?: string; redacted?: boolean }).redacted && (e as { id: string }).id === id)).toBe(true);
      // the storage's journal: anyone can see by which warrant and what was removed
      const { records } = await fetchLog(new HttpChannel(url), w.agent.keys, s.did);
      expect(records.filter(x => x.type === RT_STORAGE_REMOVED).map(x => (x.body as { warrant: { sig: string } }).warrant.sig)).toEqual([warrant.sig]);
    } finally { sv.stop(true); shopSrv.stop(true); }
  });
});
