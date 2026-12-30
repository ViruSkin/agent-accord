// End-to-end scenario: accreditor → verifier → holder → checking party.
// The accreditor here is a minimal fake built on accord-core (the real one lives in accord-accreditor).
import { describe, expect, test, afterAll } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  generateKeyPair, Log, MemoryLogStorage, createMessageServer, serveParticipant, HttpChannel, request, createEnvelope, replyTo, handleLogGet, fetchLog,
  TrustView, verifyPresentation, createPresentation, selectDisclosures, recordId, RT, MT_LOG_GET,
  unseal, type Credential, type Disclosure, type Envelope, type Sealed,
} from 'accord-core';
import { Verifier, MT_APPLY, MT_APPLICATION, markKind } from '../src/verifier.ts';
import { notaryPolicy, ageClaims as deriveClaims } from '../examples/notary/policy.ts';
import { awaitCredential } from 'accord-core';
import { startServer } from '../src/server.ts';

const dir = new URL('../.test-data/ver/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });

// --- fake accreditor ---
const state = generateKeyPair();
const stateLog = await Log.open(state, new MemoryLogStorage());
let accApproved = false;
const accSrv = serveParticipant({ keys: state, port: 0, log: stateLog, handlers: {
  'accreditor.stake': async e => replyTo(state, e, { type: 'accreditor.stake', body: { chain: null, verifier_min_stake: null, stake_terms: null } }),
  'accreditor.apply': async e => replyTo(state, e, { type: 'accreditor.application', body: { id: 'AAAAAAAAAAAAAAAAAAAAAA', status: 'pending', accreditation: null, reason: null } }),
  [MT_LOG_GET]: e => handleLogGet(state, stateLog, e),
}, streams: {
  // the accreditor's decision reaches the verifier over the subscription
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

// --- verifier ---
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
/** The decision on an application arrives over the subscription: start waiting, then approve. */
const approved = async (id: string, k = holder, days?: number) => {
  const decision = awaitCredential(`http://127.0.0.1:${verSrv.port}`, k, ver.did, id);
  await ver.approve(id, days ? { days } : {});
  return decision as unknown as Promise<{ status: string; credential: Credential; disclosures: Disclosure[] }>;
};

/** The checking party's trust view: the journals of the accreditor and the verifier, fetched over the network. */
async function shopView(): Promise<TrustView> {
  const v = new TrustView([state.did]);
  v.ingest((await fetchLog(new HttpChannel(accUrl), shop, state.did)).records);
  v.ingest((await fetchLog(verCh, shop, ver.did)).records);
  return v;
}

describe('verifier', () => {
  test('no passport is issued without accreditation', async () => {
    const { id } = await applyAndGet(holder, { kind: 'person', claims: { name: 'Test', birth_date: '1990-01-01' } });
    await expect(ver.approve(id)).rejects.toThrow(/not accredited/);
  });

  test('accreditation through an accreditor', async () => {
    await ver.applyForAccreditation(new HttpChannel(accUrl), state.did, accUrl, { name: 'Test Center', kinds: ['person', 'organization'] });
    expect((await ver.awaitAccreditation()).status).toBe('approved');
  });

  let bundle: { credential: Credential; disclosures: Disclosure[] };

  test('application → approval → the holder collects the passport', async () => {
    const { id } = await applyAndGet(holder, { kind: 'person', claims: { name: 'Maria Testova', birth_date: '1995-03-10', address: 'Example St., 1' } });
    const b = await approved(id);
    expect(b.status).toBe('approved');
    bundle = { credential: b.credential, disclosures: b.disclosures };
    expect(b.disclosures.map(d => d.name).sort()).toEqual(['address', 'age_over_18', 'age_over_21', 'birth_date', 'human', 'name']);
    // the verifier has no values left
    expect(JSON.stringify(ver.applications(true))).not.toContain('Maria');
    expect(JSON.stringify(ver.issued())).not.toContain('Maria');
    // and what waits for the applicant on disk and goes over the network is sealed for them
    expect(readFileSync(join(dir, 'bundles', `${id}.json`), 'utf8')).not.toContain('Maria');
  });

  test('one decision at a time; the number of waiting applications and of copies is limited', async () => {
    const k = generateKeyPair(), body = { kind: 'person', claims: { name: 'Twice' } };
    const { id } = await applyAndGet(k, body);
    const r = await Promise.allSettled([ver.approve(id), ver.approve(id), ver.reject(id, 'no')]);
    expect(r.filter(x => x.status === 'fulfilled').length).toBe(1);
    expect(ver.issued().filter(i => i.subject === k.did).length).toBe(1);
    for (let i = 0; i < 10; i++) await applyAndGet(k, body);
    await expect(applyAndGet(k, body)).rejects.toThrow(/too many applications/);
  });

  test('someone else\'s application cannot be collected', async () => {
    const id = ver.applications(true).find(a => a.status === 'approved')!.id;
    await expect(awaitCredential(`http://127.0.0.1:${verSrv.port}`, generateKeyPair(), ver.did, id)).rejects.toThrow(/not your/);
  });

  test('only "over 18" is presented to the shop', async () => {
    const env = createPresentation(holder, { to: shop.did, credential: bundle.credential, disclosures: selectDisclosures(bundle.disclosures, ['age_over_18']) });
    const r = verifyPresentation(env, await shopView(), { self: shop.did });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.claims).toEqual({ age_over_18: true });
  });

  test('audience-bound passport: only for its recipient, term at most 7 days', async () => {
    const office = generateKeyPair();
    const { id } = await applyAndGet(holder, { kind: 'person', audience: office.did, claims: { name: 'Maria Testova', document: 'TEST-0001' } });
    await expect(ver.approve(id, { days: 30 })).rejects.toThrow(/lasts at most/);
    const b = await approved(id);
    expect(b.credential.audience).toBe(office.did);
    const view = await shopView();
    const ok = verifyPresentation(createPresentation(holder, { to: office.did, ...b }), view, { self: office.did });
    expect(ok.ok).toBe(true);
    expect(verifyPresentation(createPresentation(holder, { to: shop.did, ...b }), view, { self: shop.did }).ok).toBe(false);
  });

  test('organization passport for a node', async () => {
    const node = generateKeyPair();
    const { id } = await applyAndGet(node, { kind: 'organization', claims: { legal_name: 'Example LLC', registration_number: '0000000000' } });
    const b = await approved(id, node);
    const r = verifyPresentation(createPresentation(node, { to: shop.did, credential: b.credential, disclosures: selectDisclosures(b.disclosures, ['organization', 'legal_name']) }),
      await shopView(), { self: shop.did });
    expect(r.ok && r.claims).toEqual({ organization: true, legal_name: 'Example LLC' });
  });

  test('revocation: after updating the journal the shop sees that the passport is invalid', async () => {
    await ver.revoke(bundle.credential.id, 'key_compromised');
    const env = createPresentation(holder, { to: shop.did, credential: bundle.credential, disclosures: selectDisclosures(bundle.disclosures, ['human']) });
    const r = verifyPresentation(env, await shopView(), { self: shop.did });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain('the passport is revoked');
    // the public journal has only the number and the reason
    const pub = JSON.stringify((await fetchLog(verCh, shop, ver.did)).records);
    expect(pub).not.toContain(holder.did);
    expect(pub).not.toContain('Maria');
    await expect(ver.revoke(bundle.credential.id, 'once more')).rejects.toThrow(/already revoked/);
  });
});

describe('the decision reaches the applicant by itself', () => {
  test('the applicant is subscribed to the application — the passport arrives at the moment of approval', async () => {
    const { subscribeStream } = await import('accord-core');
    const k = generateKeyPair();
    const { id } = await applyAndGet(k, { kind: 'person', claims: { name: 'Stream', birth_date: '2000-01-01' } });
    const got: { status: string; credential?: Credential }[] = [];
    let subscribed!: () => void;
    const ready = new Promise<void>(r => { subscribed = r; });
    const decided = new Promise<{ status: string; credential?: Credential }>(res => {
      const sub = subscribeStream(`http://127.0.0.1:${verSrv.port}`, k, ver.did, 'verifier.watch', { id }, {
        onEvent: async env => { const { sealed, ...rest } = env.body as unknown as { sealed?: Sealed; status: string }, b: { status: string; credential?: Credential } = { ...rest, ...(sealed ? await unseal(sealed, k) as object : {}) }; got.push(b); if (b.status === 'pending') subscribed(); else { sub.close(); res(b); } },
      });
    });
    await ready;               // the subscription is confirmed — the current state is 'pending'
    await ver.approve(id);
    const b = await decided;
    expect(got[0]!.status).toBe('pending');
    expect(b.status).toBe('approved');
    expect(b.credential?.subject).toBe(k.did);
  });
});

describe('derived claims', () => {
  test('age is calculated as of the date of issue', () => {
    const now = new Date('2026-06-15T00:00:00Z');
    expect(deriveClaims('person', { birth_date: '2008-06-15' }, now).age_over_18).toBe(true);
    expect(deriveClaims('person', { birth_date: '2008-06-16' }, now).age_over_18).toBe(false);
    expect(deriveClaims('person', {}, now)).toEqual({});
    expect(markKind('organization', {})).toEqual({ organization: true });     // the framework sets the kind mark
  });
});
