// Находки 4 и 5: гонки между проверкой и записью (удаление по ордеру; лимиты правил приёма).
import { describe, expect, test, afterAll } from 'bun:test';
import { generateKeyPair, signWarrant, recordId, type Receipt, type SearchQuery } from 'aox-core';
import { useAdmission } from '../src/index.ts';
import { world } from './world.ts';

const w = await world('races');
afterAll(() => w.done());
const errs = (r: Receipt) => r.rejected.flatMap(x => x.errors).join(' ');

describe('удаление по ордеру атомарно с приёмом (spec 03 §Удаление по решению суда)', () => {
  test('ордер исполнен, пока запись проходила проверку: копия не записывается, запись не выдаётся', async () => {
    const court = generateKeyPair();
    const ix = await w.indexer('rm', { courts: [court.did] });
    const schemaId = (await ix.schemas())[0]!.id;
    let entered!: () => void, release!: () => void;
    const inAdmit = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
    // правило индексатора, которое думает (await): в это окно приходит ордер
    ix.usePolicy({ admit: async (_p, r) => { if ((r.body as { code: string }).code === 'Q') { entered(); await gate; } return []; } });
    const n = await w.node();
    const bad = await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'Q', size: 9 } });
    await n.log.append({ type: 'demo.item', schema: schemaId, body: { code: 'K', size: 9 } });
    const id = recordId(bad);
    const receipt = ix.register(n.k.did, n.body);
    await inAdmit;
    await ix.remove(signWarrant(court, { to: ix.did, scope: { remove: { records: [id], author: n.k.did } }, reason: 'решение суда', ttlMs: 60_000 }));
    release();
    const r = await receipt;
    expect(r.accepted).not.toContain(id);
    expect(r.rejected.find(x => x.id === id)?.errors.join()).toMatch(/суд/);
    expect(ix.copies(n.k.did).some(c => c.id === id)).toBe(false);
    const q: SearchQuery = { v: 0, schema: schemaId, type: 'demo.item', filters: [{ path: 'size', op: 'range', min: 9, max: 9 }] };
    expect((await ix.search(q)).response.items.map(i => i.id)).not.toContain(id);
  });
});

describe('лимиты правил приёма атомарны (spec 03 §Правила приёма)', () => {
  test('два аккаунта одной организации одновременно: лимит «1 действующая» не обходится', async () => {
    const ix = await w.indexer('limits');
    const schemaId = (await ix.schemas())[0]!.id;
    // оба приёма ждут залог (await) и выходят из ожидания вместе — окно между проверкой лимита и записью копии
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
    expect(errs(ra) + errs(rb)).toMatch(/не больше 1 действующих/);
    expect(ix.current(a.k.did).length + ix.current(b.k.did).length).toBe(1);
  });
});
