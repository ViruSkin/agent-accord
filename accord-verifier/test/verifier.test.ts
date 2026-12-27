// Сквозной сценарий: аккредитор → верификатор → владелец → проверяющий.
// Аккредитор здесь — минимальная подделка на accord-core (настоящий живёт в accord-accreditor).
import { describe, expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import {
  generateKeyPair, Log, MemoryLogStorage, createMessageServer, serveParticipant, HttpChannel, request, createEnvelope, replyTo, handleLogGet, fetchLog,
  TrustView, verifyPresentation, createPresentation, selectDisclosures, recordId, RT, MT_LOG_GET,
  type Credential, type Disclosure, type Envelope,
} from 'accord-core';
import { Verifier, MT_APPLY, MT_APPLICATION, markKind } from '../src/verifier.ts';
import { notaryPolicy, ageClaims as deriveClaims } from '../examples/notary/policy.ts';
import { awaitCredential } from 'accord-core';
import { startServer } from '../src/server.ts';

const dir = new URL('../.test-data/ver/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });

// --- подделка аккредитора ---
const state = generateKeyPair();
const stateLog = await Log.open(state, new MemoryLogStorage());
let accApproved = false;
const accSrv = serveParticipant({ keys: state, port: 0, log: stateLog, handlers: {
  'accreditor.apply': async e => replyTo(state, e, { type: 'accreditor.application', body: { id: 'AAAAAAAAAAAAAAAAAAAAAA', status: 'pending', accreditation: null, reason: null } }),
  [MT_LOG_GET]: e => handleLogGet(state, stateLog, e),
}, streams: {
  // решение аккредитора приходит верификатору по подписке
  'accreditor.watch': (e, send) => {
    void (async () => {
      if (!accApproved) {
        await stateLog.append({ type: RT.accreditation, body: { verifier: e.from, kinds: ['person', 'organization'],
          valid_from: new Date(Date.now() - 60_000).toISOString(), valid_until: new Date(Date.now() + 365 * 86_400_000).toISOString(), deposit: null } });
        accApproved = true;
      }
      send('accreditor.application', { id: 'AAAAAAAAAAAAAAAAAAAAAA', status: 'approved', accreditation: recordId((await stateLog.list())[0]!), reason: null });
    })();
  },
} });
const accUrl = `http://127.0.0.1:${accSrv.port}`;

// --- верификатор ---
const ver = await Verifier.init(dir, notaryPolicy);
const verSrv = startServer(ver, 0);
const verCh = new HttpChannel(`http://127.0.0.1:${verSrv.port}`);
afterAll(() => { accSrv.stop(true); verSrv.stop(true); rmSync(dir, { recursive: true, force: true }); });

const holder = generateKeyPair();
const shop = generateKeyPair();

async function applyAndGet(k = holder, body: object): Promise<{ id: string; res: Envelope }> {
  const r = await request(verCh, k, createEnvelope(k, { to: ver.did, type: MT_APPLY, body: body as never }), MT_APPLICATION);
  return { id: (r.body as { id: string }).id, res: r };
}
/** Решение по заявке приходит по подписке: начать ждать, затем одобрить. */
const approved = async (id: string, k = holder, days?: number) => {
  const decision = awaitCredential(`http://127.0.0.1:${verSrv.port}`, k, ver.did, id);
  await ver.approve(id, days ? { days } : {});
  return decision as unknown as Promise<{ status: string; credential: Credential; disclosures: Disclosure[] }>;
};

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
    expect((await ver.awaitAccreditation()).status).toBe('approved');
  });

  let bundle: { credential: Credential; disclosures: Disclosure[] };

  test('заявка → одобрение → владелец забирает паспорт', async () => {
    const { id } = await applyAndGet(holder, { kind: 'person', claims: { name: 'Мария Тестова', birth_date: '1995-03-10', address: 'ул. Примерная, 1' } });
    const b = await approved(id);
    expect(b.status).toBe('approved');
    bundle = { credential: b.credential, disclosures: b.disclosures };
    expect(b.disclosures.map(d => d.name).sort()).toEqual(['address', 'age_over_18', 'age_over_21', 'birth_date', 'human', 'name']);
    // у верификатора не осталось значений
    expect(JSON.stringify(ver.applications(true))).not.toContain('Мария');
    expect(JSON.stringify(ver.issued())).not.toContain('Мария');
  });

  test('чужую заявку не забрать', async () => {
    const id = ver.applications(true).find(a => a.status === 'approved')!.id;
    await expect(awaitCredential(`http://127.0.0.1:${verSrv.port}`, generateKeyPair(), ver.did, id)).rejects.toThrow(/не ваша/);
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
    const b = await approved(id);
    expect(b.credential.audience).toBe(office.did);
    const view = await shopView();
    const ok = verifyPresentation(createPresentation(holder, { to: office.did, ...b }), view, { self: office.did });
    expect(ok.ok).toBe(true);
    expect(verifyPresentation(createPresentation(holder, { to: shop.did, ...b }), view, { self: shop.did }).ok).toBe(false);
  });

  test('паспорт организации для узла', async () => {
    const node = generateKeyPair();
    const { id } = await applyAndGet(node, { kind: 'organization', claims: { legal_name: 'ООО «Пример»', registration_number: '0000000000' } });
    const b = await approved(id, node);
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

describe('решение приходит заявителю само', () => {
  test('заявитель подписан на заявку — паспорт приходит в момент одобрения', async () => {
    const { subscribeStream } = await import('accord-core');
    const k = generateKeyPair();
    const { id } = await applyAndGet(k, { kind: 'person', claims: { name: 'Поток', birth_date: '2000-01-01' } });
    const got: { status: string; credential?: Credential }[] = [];
    let subscribed!: () => void;
    const ready = new Promise<void>(r => { subscribed = r; });
    const decided = new Promise<{ status: string; credential?: Credential }>(res => {
      const sub = subscribeStream(`http://127.0.0.1:${verSrv.port}`, k, ver.did, 'verifier.watch', { id }, {
        onEvent: env => { const b = env.body as unknown as { status: string; credential?: Credential }; got.push(b); if (b.status === 'pending') subscribed(); else { sub.close(); res(b); } },
      });
    });
    await ready;               // подписка подтверждена — текущее состояние «ждёт»
    await ver.approve(id);
    const b = await decided;
    expect(got[0]!.status).toBe('pending');
    expect(b.status).toBe('approved');
    expect(b.credential?.subject).toBe(k.did);
  });
});

describe('производные утверждения', () => {
  test('возраст считается на дату выдачи', () => {
    const now = new Date('2026-06-15T00:00:00Z');
    expect(deriveClaims('person', { birth_date: '2008-06-15' }, now).age_over_18).toBe(true);
    expect(deriveClaims('person', { birth_date: '2008-06-16' }, now).age_over_18).toBe(false);
    expect(deriveClaims('person', {}, now)).toEqual({});
    expect(markKind('organization', {})).toEqual({ organization: true });     // отметку вида ставит фреймворк
  });
});
