// Сквозной сценарий: аккредитор → верификатор → владелец → проверяющий.
// Аккредитор здесь — минимальная подделка на aox-core (настоящий живёт в aox-accreditor).
import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import {
  generateKeyPair, Log, MemoryLogStorage, createMessageServer, HttpChannel, request, createEnvelope, replyTo, handleLogGet, fetchLog,
  TrustView, verifyPresentation, createPresentation, selectDisclosures, recordId, RT, MT_LOG_GET,
  type Credential, type Disclosure, type Envelope,
} from 'aox-core';
import { Verifier, MT_APPLY, MT_STATUS, MT_APPLICATION, deriveClaims } from '../src/verifier.ts';
import { startServer } from '../src/server.ts';

const dir = new URL('../.test-data/ver/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });

// --- подделка аккредитора ---
const state = generateKeyPair();
const stateLog = await Log.open(state, new MemoryLogStorage());
let accApproved = false;
const accSrv = Bun.serve({ port: 0, fetch: createMessageServer(state, {
  'accreditor.apply': async e => replyTo(state, e, { type: 'accreditor.application', body: { id: 'AAAAAAAAAAAAAAAAAAAAAA', status: 'pending', accreditation: null, reason: null } }),
  'accreditor.status': async e => {
    if (!accApproved) {
      const rec = await stateLog.append({ type: RT.accreditation, body: { verifier: e.from, kinds: ['person', 'organization'],
        valid_from: new Date(Date.now() - 60_000).toISOString(), valid_until: new Date(Date.now() + 365 * 86_400_000).toISOString(), deposit: null } });
      accApproved = !!rec;
    }
    return replyTo(state, e, { type: 'accreditor.application', body: { id: 'AAAAAAAAAAAAAAAAAAAAAA', status: 'approved', accreditation: recordId((await stateLog.list())[0]!), reason: null } });
  },
  [MT_LOG_GET]: e => handleLogGet(state, stateLog, e),
}) });
const accUrl = `http://127.0.0.1:${accSrv.port}`;

// --- верификатор ---
const ver = await Verifier.init(dir);
const verSrv = startServer(ver, 0);
const verCh = new HttpChannel(`http://127.0.0.1:${verSrv.port}`);
afterAll(() => { accSrv.stop(true); verSrv.stop(true); rmSync(dir, { recursive: true, force: true }); });

const holder = generateKeyPair();
const shop = generateKeyPair();

async function applyAndGet(k = holder, body: object): Promise<{ id: string; res: Envelope }> {
  const r = await request(verCh, k, createEnvelope(k, { to: ver.did, type: MT_APPLY, body: body as never }), MT_APPLICATION);
  return { id: (r.body as { id: string }).id, res: r };
}
const status = (id: string, k = holder) => request(verCh, k, createEnvelope(k, { to: ver.did, type: MT_STATUS, body: { id } }), MT_APPLICATION);

/** Картина доверия проверяющего: журналы аккредитора и верификатора, забранные по сети. */
async function shopView(): Promise<TrustView> {
  const v = new TrustView([state.did]);
  v.ingest((await fetchLog(new HttpChannel(accUrl), shop, state.did)).records);
  v.ingest((await fetchLog(verCh, shop, ver.did)).records);
  return v;
}

describe('верификатор', () => {
  test('без аккредитации паспорт не выдаётся', async () => {
    const { id } = await applyAndGet(holder, { kind: 'person', claims: { name: 'Тест', birth_date: '1990-01-01' } });
    await expect(ver.approve(id)).rejects.toThrow(/не аккредитован/);
  });

  test('аккредитация через аккредитора', async () => {
    await ver.applyForAccreditation(new HttpChannel(accUrl), state.did, accUrl, { name: 'Тестовый центр', kinds: ['person', 'organization'] });
    expect((await ver.refreshAccreditation()).status).toBe('approved');
  });

  let bundle: { credential: Credential; disclosures: Disclosure[] };

  test('заявка → одобрение → владелец забирает паспорт', async () => {
    const { id } = await applyAndGet(holder, { kind: 'person', claims: { name: 'Мария Тестова', birth_date: '1995-03-10', address: 'ул. Примерная, 1' } });
    expect(((await status(id)).body as unknown as { status: string }).status).toBe('pending');
    await ver.approve(id);
    const b = (await status(id)).body as unknown as { status: string; credential: Credential; disclosures: Disclosure[] };
    expect(b.status).toBe('approved');
    bundle = { credential: b.credential, disclosures: b.disclosures };
    expect(b.disclosures.map(d => d.name).sort()).toEqual(['address', 'age_over_18', 'age_over_21', 'birth_date', 'human', 'name']);
    // у верификатора не осталось значений
    expect(JSON.stringify(ver.applications(true))).not.toContain('Мария');
    expect(JSON.stringify(ver.issued())).not.toContain('Мария');
  });

  test('чужую заявку не забрать', async () => {
    const id = ver.applications(true).find(a => a.status === 'approved')!.id;
    await expect(status(id, generateKeyPair())).rejects.toThrow(/forbidden/);
  });

  test('магазину предъявлено только «старше 18»', async () => {
    const env = createPresentation(holder, { to: shop.did, credential: bundle.credential, disclosures: selectDisclosures(bundle.disclosures, ['age_over_18']) });
    const r = verifyPresentation(env, await shopView(), { self: shop.did });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.claims).toEqual({ age_over_18: true });
  });

  test('адресный паспорт: только для своего получателя, срок не больше 7 дней', async () => {
    const office = generateKeyPair();
    const { id } = await applyAndGet(holder, { kind: 'person', audience: office.did, claims: { name: 'Мария Тестова', document: 'ТЕСТ-0001' } });
    await expect(ver.approve(id, { days: 30 })).rejects.toThrow(/не дольше/);
    await ver.approve(id);
    const b = (await status(id)).body as unknown as { credential: Credential; disclosures: Disclosure[] };
    expect(b.credential.audience).toBe(office.did);
    const view = await shopView();
    const ok = verifyPresentation(createPresentation(holder, { to: office.did, ...b }), view, { self: office.did });
    expect(ok.ok).toBe(true);
    expect(verifyPresentation(createPresentation(holder, { to: shop.did, ...b }), view, { self: shop.did }).ok).toBe(false);
  });

  test('паспорт организации для узла', async () => {
    const node = generateKeyPair();
    const { id } = await applyAndGet(node, { kind: 'organization', claims: { legal_name: 'ООО «Пример»', registration_number: '0000000000' } });
    await ver.approve(id);
    const b = (await status(id, node)).body as unknown as { credential: Credential; disclosures: Disclosure[] };
    const r = verifyPresentation(createPresentation(node, { to: shop.did, credential: b.credential, disclosures: selectDisclosures(b.disclosures, ['organization', 'legal_name']) }),
      await shopView(), { self: shop.did });
    expect(r.ok && r.claims).toEqual({ organization: true, legal_name: 'ООО «Пример»' });
  });

  test('отзыв: после обновления журнала магазин видит, что паспорт недействителен', async () => {
    await ver.revoke(bundle.credential.id, 'key_compromised');
    const env = createPresentation(holder, { to: shop.did, credential: bundle.credential, disclosures: selectDisclosures(bundle.disclosures, ['human']) });
    const r = verifyPresentation(env, await shopView(), { self: shop.did });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain('паспорт отозван');
    // в публичном журнале только номер и причина
    const pub = JSON.stringify((await fetchLog(verCh, shop, ver.did)).records);
    expect(pub).not.toContain(holder.did);
    expect(pub).not.toContain('Мария');
    await expect(ver.revoke(bundle.credential.id, 'ещё раз')).rejects.toThrow(/уже отозван/);
  });
});

describe('производные утверждения', () => {
  test('возраст считается на дату выдачи', () => {
    const now = new Date('2026-06-15T00:00:00Z');
    expect(deriveClaims('person', { birth_date: '2008-06-15' }, now).age_over_18).toBe(true);
    expect(deriveClaims('person', { birth_date: '2008-06-16' }, now).age_over_18).toBe(false);
    expect(deriveClaims('person', {}, now)).toEqual({ human: true });
    expect(deriveClaims('organization', {}, now)).toEqual({ organization: true });
  });
});
