// Findings 4 and 5: races between check and write (removal by warrant; admission rule limits).
import { describe, expect, test, afterAll } from 'bun:test';
import { generateKeyPair, signWarrant, recordId, type Receipt, type SearchQuery } from 'accord-core';
import { useAdmission } from '../src/index.ts';
import { signRecord, RT_CHECK, type SignedRecord } from 'accord-core';
import { NewsDesk } from '../examples/news/news-service.ts';
import { world } from './world.ts';

const w = await world('races');
afterAll(() => w.done());
const errs = (r: Receipt) => r.rejected.flatMap(x => x.errors).join(' ');

describe('removal by warrant is atomic with admission (spec 03 §Removal by court decision)', () => {
  test('the warrant was executed while the record was being checked: the copy is not written, the record is not served', async () => {
    const court = generateKeyPair();
    const ix = await w.indexer('rm', { courts: [court.did] });
    const schemaId = (await ix.schemas())[0]!.id;
    let entered!: () => void, release!: () => void;
    const inAdmit = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
    // an indexer rule that takes time to think (await): the warrant arrives in this window
    ix.usePolicy({ admit: async (_p, r) => { if ((r.body as { code: string }).code === 'Q') { entered(); await gate; } return []; } });
    const n = await w.node();
    const bad = await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'Q', size: 9 } });
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'K', size: 9 } });
    const id = recordId(bad);
    const receipt = ix.register(n.k.did, n.body);
    await inAdmit;
    await ix.remove(signWarrant(court, { to: ix.did, scope: { remove: { records: [id], author: n.k.did } }, reason: 'court ruling', ttlMs: 60_000 }));
    release();
    const r = await receipt;
    expect(r.accepted).not.toContain(id);
    expect(r.rejected.find(x => x.id === id)?.errors.join()).toMatch(/court/);
    expect(ix.copies(n.k.did).some(c => c.id === id)).toBe(false);
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 9, max: 9 }] };
    expect((await ix.search(q)).response.items.map(i => i.id)).not.toContain(id);
  });
});

describe('admission rule limits are atomic (spec 03 §Admission rules)', () => {
  test('two accounts of one organization at the same time: the "1 active" limit is not bypassed', async () => {
    const ix = await w.indexer('limits');
    const schemaId = (await ix.schemas())[0]!.id;
    // both admissions wait for the bond (await) and leave the wait together — the window between checking the limit and writing the copy
    let arrived = 0, both!: () => void;
    const together = new Promise<void>(r => { both = r; });
    await useAdmission(ix, [{ type: 'demo.item', anchor: 'demo', key: 'code', active: 1, bond: { field: 'deal', deposit: { amount: 1, currency: 'THB' } } }], {
      bonds: { wait: async () => { if (++arrived === 2) both(); await together; return true; }, ok: () => true },
    });
    const a = await w.node('R-9'), b = await w.node('R-9');
    await a.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'a1', size: 1, deal: 'd-a' } });
    await b.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'b1', size: 1, deal: 'd-b' } });
    const [ra, rb] = await Promise.all([ix.register(a.k.did, a.body), ix.register(b.k.did, b.body)]);
    expect(ra.accepted.length + rb.accepted.length).toBe(1);
    expect(errs(ra) + errs(rb)).toMatch(/at most 1 active/);
    expect(ix.current(a.k.did).length + ix.current(b.k.did).length).toBe(1);
  });
});

describe('news indexer: "one check per person" is atomic (example news)', () => {
  test('two accounts of one person at the same time — one check passes; after settle(false) the place is released', async () => {
    const src = generateKeyPair(), a = generateKeyPair(), b = generateKeyPair();
    const target = signRecord(src, { seq: 0, prev: null, type: 'news.fact', schema: null, body: { code: 'x' } });
    const tid = recordId(target);
    // the indexer is only what the rules read: the record found and the participants (there are no response copies yet)
    const ps = [src, a, b].map(k => ({ did: k.did, claims: k === src ? { registration_number: '1' } : { anchor_news: 'N-1' }, credential: { kind: k === src ? 'organization' : 'person' } }));
    const ix = { participants: () => ps, copies: (d: string) => d === src.did ? [{ record: target, id: tid }] : [], current: () => [] } as never;
    const desk = new NewsDesk(ix, { reactions: ['useful'], comments_per_hour: 3, witness_facts_per_hour: 1 } as never);
    const pol = desk.policy();
    const check = (k: typeof a): SignedRecord => signRecord(k, { seq: 0, prev: null, type: RT_CHECK, schema: null, body: { about: tid, about_author: src.did, verdict: 'confirmed', text: 'saw it', evidence: ['sha256:' + 'a1'.repeat(32)] } });
    const ra = check(a), rb = check(b);
    const [ea, eb] = await Promise.all([pol.admit!(ps[1] as never, ra, ix), pol.admit!(ps[2] as never, rb, ix)]);
    expect([ea, eb].filter(e => e.length === 0).length).toBe(1);
    expect([...ea, ...eb].join()).toMatch(/from another account/);
    // the accepted copy was not written (for example, a court warrant) — the reservation is released, the second account may proceed
    pol.settle!(ea.length ? rb : ra, false);
    expect(await pol.admit!((ea.length ? ps[1] : ps[2]) as never, ea.length ? ra : rb, ix)).toEqual([]);
  });
});
