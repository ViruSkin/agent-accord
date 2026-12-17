// Доверенность (spec 04 §Сделка по доверенности, ADR 0096).
import { describe, expect, test } from 'bun:test';
import { generateKeyPair, Log, MemoryLogStorage, issueCredential, TrustView, RT, selectDisclosures, issuePower, presentPower, verifyPower, createOffer, verifyOffer,
  draftDocument, signDocument, POWER_TYPE, ProviderDeals, createEnvelope, acceptOffer, verifyAgreement, principalsOf, type Acceptance, type PowerCheck, type KeyPair, type Json } from '../src/index.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DAY = 86_400_000;
async function world() {
  const state = generateKeyPair(), verifier = generateKeyPair();
  const [mother, son, stranger, court] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
  const accLog = await Log.open(state, new MemoryLogStorage());
  await accLog.append({ type: RT.accreditation, body: { verifier: verifier.did, kinds: ['person', 'organization'], valid_from: '2026-01-01T00:00:00Z', valid_until: '2030-01-01T00:00:00Z', deposit: null } });
  const view = new TrustView([state.did]); view.ingest(await accLog.list());
  const passport = (k: KeyPair, kind: 'person' | 'organization', claims: Record<string, Json>) => {
    const { credential, disclosures } = issueCredential(verifier, { subject: k.did, kind, claims, ttlMs: 30 * DAY });
    return { credential, disclosures: selectDisclosures(disclosures, Object.keys(claims)) };
  };
  return { mother, son, stranger, court, view, passport };
}
const scope = { profiles: ['media'], roles: ['buyer'] };

describe('доверенность', () => {
  test('по согласию: доверитель подписал, пределы — сфера и роль; чужая сфера, роль, доверитель, представитель — нет', async () => {
    const w = await world();
    const h = issuePower(w.mother, { representative: w.son.did, scope, ttlMs: 30 * DAY, signer: w.passport(w.mother, 'person', { human: true }) });
    const check: PowerCheck = { view: () => w.view };
    const base = { representative: w.son.did, principal: w.mother.did, profile: 'media/v0', role: 'buyer', check };
    const ok = await verifyPower(presentPower(h), base);
    expect(ok.ok && ok.fields).toEqual({ principal: w.mother.did, basis: 'consent', profiles: ['media'], roles: ['buyer'] });
    expect(ok.ok && ok.document.type).toBe(POWER_TYPE);
    const err = async (o: Partial<typeof base>) => { const r = await verifyPower(presentPower(h), { ...base, ...o }); return r.ok ? '' : r.errors.join('; '); };
    expect(await err({ profile: 'tickets/v0' })).toContain('не покрывает');
    expect(await err({ role: 'provider' })).toContain('не покрывает');
    expect(await err({ principal: w.stranger.did })).toContain('другого доверителя');
    expect(await err({ representative: w.stranger.did })).toContain('не его владелец');
    expect(await err({ check: { view: () => w.view, revoked: async () => true } })).toContain('отозвана');
    expect(await err({ check: { view: () => new TrustView([generateKeyPair().did]) } })).toContain('паспорт подписавшего');
  });

  test('подделка: представитель сам «подписал» за доверителя — не принимается', async () => {
    const w = await world();
    expect(() => issuePower(w.son, { representative: w.stranger.did, principal: w.mother.did, scope, ttlMs: DAY, signer: w.passport(w.son, 'person', {}) })).toThrow('сам доверитель');
    const { document, disclosures } = draftDocument({ type: POWER_TYPE, holder: w.son.did, fields: { principal: w.mother.did, basis: 'consent', ...scope }, ttlMs: DAY });
    const forged = { document: signDocument(w.son, document), disclosures, signers: [w.passport(w.son, 'person', {})] };
    const r = await verifyPower(forged, { representative: w.son.did, principal: w.mother.did, profile: 'media/v0', role: 'buyer', check: { view: () => w.view } });
    expect(r.ok ? '' : r.errors.join()).toContain('не подписана доверителем');
  });

  test('по закону: назначил орган, которому проверяющий доверяет; без такого доверия — нет', async () => {
    const w = await world();
    const h = issuePower(w.court, { representative: w.son.did, principal: w.mother.did, basis: 'law', scope: { profiles: ['*'], roles: ['*'] }, ttlMs: DAY, signer: w.passport(w.court, 'organization', { organization: true, guardianship: true }) });
    const o = { representative: w.son.did, principal: w.mother.did, profile: 'clinic/v0', role: 'patient' };
    expect((await verifyPower(presentPower(h), { ...o, check: { view: () => w.view, authority: s => s.claims.guardianship === true } })).ok).toBe(true);
    const r = await verifyPower(presentPower(h), { ...o, check: { view: () => w.view } });
    expect(r.ok ? '' : r.errors.join()).toContain('по закону');
  });

  test('предложение: доверенность — только на роль автора, выдана автору; подпись предложения её закрывает', async () => {
    const w = await world();
    const h = issuePower(w.mother, { representative: w.son.did, scope, ttlMs: DAY, signer: w.passport(w.mother, 'person', {}) });
    const shop = generateKeyPair();
    const mk = (principals: never) => createOffer(w.son, { profile: 'media/v0', roles: { buyer: w.son.did, provider: shop.did }, terms: {}, ttlMs: 60_000, principals });
    const o = mk({ buyer: { principal: w.mother.did, power: presentPower(h) } } as never);
    expect(verifyOffer(o).ok).toBe(true);
    expect(verifyOffer({ ...o, principals: { buyer: { principal: w.stranger.did, power: presentPower(h) } } }).ok).toBe(false);   // подпись не сходится
    expect(() => mk({ provider: { principal: w.mother.did, power: presentPower(h) } } as never)).toThrow('роль автора');
    expect(() => mk({ buyer: { principal: w.son.did, power: presentPower(h) } } as never)).toThrow('не автора');
    const other = issuePower(w.mother, { representative: w.stranger.did, scope, ttlMs: DAY, signer: w.passport(w.mother, 'person', {}) });
    expect(() => mk({ buyer: { principal: w.mother.did, power: presentPower(other) } } as never)).toThrow('не автору');
    // без доверенности поле не появляется — прежние предложения те же
    expect('principals' in createOffer(w.son, { profile: 'media/v0', roles: { buyer: w.son.did, provider: shop.did }, terms: {}, ttlMs: 60_000 })).toBe(false);
  });

  test('исполнитель: без правил проверки — отказ; с ними — согласие, доверитель приходит в accept', async () => {
    const w = await world();
    const h = issuePower(w.mother, { representative: w.son.did, scope, ttlMs: DAY, signer: w.passport(w.mother, 'person', {}) });
    const shop = generateKeyPair();
    const offer = createOffer(w.son, { profile: 'media/v0', roles: { buyer: w.son.did, provider: shop.did }, terms: {}, ttlMs: 60_000, principals: { buyer: { principal: w.mother.did, power: presentPower(h) } } });
    const env = createEnvelope(w.son, { to: shop.did, type: 'agreement.propose', body: { offer } as unknown as Json });
    const dir = () => mkdtempSync(join(tmpdir(), 'power-'));
    await expect(new ProviderDeals(dir(), shop, {}).handlers()['agreement.propose']!(env)).rejects.toThrow('не принимаем');
    let seen: unknown = null;
    const res = await new ProviderDeals(dir(), shop, { powers: { view: () => w.view }, accept: async (_o, ctx) => { seen = ctx.principals; } }).handlers()['agreement.propose']!(env);
    expect(res?.type).toBe('agreement.accept');
    expect(seen).toEqual({ buyer: { principal: w.mother.did, basis: 'consent', profiles: ['media'], roles: ['buyer'] } });
    await expect(new ProviderDeals(dir(), shop, { powers: { view: () => w.view, revoked: async () => true } }).handlers()['agreement.propose']!(env)).rejects.toThrow('отозвана');
  });

  test('отвечающая сторона: согласие за доверителя — доверенность в согласии, подписью закрыта; выдана не ей — нет', async () => {
    const w = await world();
    const h = issuePower(w.mother, { representative: w.son.did, scope: { profiles: ['board'], roles: ['seller'] }, ttlMs: DAY, signer: w.passport(w.mother, 'person', {}) });
    const buyer = generateKeyPair();
    const offer = createOffer(buyer, { profile: 'board/v0', roles: { buyer: buyer.did, seller: w.son.did }, terms: {}, ttlMs: 60_000 });
    const principal = { principal: w.mother.did, power: presentPower(h) };
    const a = acceptOffer(w.son, offer, new Date(), principal);
    const v = verifyAgreement({ offer, acceptances: [a] });
    expect(v.ok && v.complete).toBe(true);
    expect(principalsOf({ offer, acceptances: [a] })).toEqual({ seller: w.mother.did });
    await expect(verifyPower(a.principal!.power, { representative: w.son.did, principal: w.mother.did, profile: offer.profile, role: 'seller', check: { view: () => w.view } })).resolves.toMatchObject({ ok: true });
    // подмена доверителя после подписи — подпись согласия не сходится
    expect(verifyAgreement({ offer, acceptances: [{ ...a, principal: { ...principal, principal: w.stranger.did } } as Acceptance] }).ok).toBe(false);
    expect(() => acceptOffer(w.stranger, createOffer(buyer, { profile: 'board/v0', roles: { buyer: buyer.did, seller: w.stranger.did }, terms: {}, ttlMs: 60_000 }), new Date(), principal)).toThrow('не этой стороне');
    // исполнитель: actingFor — согласие несёт доверенность
    const env = createEnvelope(buyer, { to: w.son.did, type: 'agreement.propose', body: { offer } as unknown as Json });
    const res = await new ProviderDeals(mkdtempSync(join(tmpdir(), 'power-')), w.son, { actingFor: () => principal }).handlers()['agreement.propose']!(env);
    expect((res?.body as unknown as { acceptance: Acceptance }).acceptance.principal?.principal).toBe(w.mother.did);
  });
});
