// Power of attorney (spec 04 §Deal by power of attorney, ADR 0096).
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

describe('power of attorney', () => {
  test('by consent: signed by the principal, the scope is a sphere and a role; another sphere, role, principal or representative — no', async () => {
    const w = await world();
    const h = issuePower(w.mother, { representative: w.son.did, scope, ttlMs: 30 * DAY, signer: w.passport(w.mother, 'person', { human: true }) });
    const check: PowerCheck = { view: () => w.view };
    const base = { representative: w.son.did, principal: w.mother.did, profile: 'media/v0', role: 'buyer', check };
    const ok = await verifyPower(presentPower(h), base);
    expect(ok.ok && ok.fields).toEqual({ principal: w.mother.did, basis: 'consent', profiles: ['media'], roles: ['buyer'] });
    expect(ok.ok && ok.document.type).toBe(POWER_TYPE);
    const err = async (o: Partial<typeof base>) => { const r = await verifyPower(presentPower(h), { ...base, ...o }); return r.ok ? '' : r.errors.join('; '); };
    expect(await err({ profile: 'tickets/v0' })).toContain('does not cover');
    expect(await err({ role: 'provider' })).toContain('does not cover');
    expect(await err({ principal: w.stranger.did })).toContain('another principal');
    expect(await err({ representative: w.stranger.did })).toContain('not presented by its holder');
    expect(await err({ check: { view: () => w.view, revoked: async () => true } })).toContain('revoked');
    expect(await err({ check: { view: () => new TrustView([generateKeyPair().did]) } })).toContain('passport of signer');
  });

  test('forgery: the representative itself "signed" for the principal — not accepted', async () => {
    const w = await world();
    expect(() => issuePower(w.son, { representative: w.stranger.did, principal: w.mother.did, scope, ttlMs: DAY, signer: w.passport(w.son, 'person', {}) })).toThrow('signed by the principal itself');
    const { document, disclosures } = draftDocument({ type: POWER_TYPE, holder: w.son.did, fields: { principal: w.mother.did, basis: 'consent', ...scope }, ttlMs: DAY });
    const forged = { document: signDocument(w.son, document), disclosures, signers: [w.passport(w.son, 'person', {})] };
    const r = await verifyPower(forged, { representative: w.son.did, principal: w.mother.did, profile: 'media/v0', role: 'buyer', check: { view: () => w.view } });
    expect(r.ok ? '' : r.errors.join()).toContain('not signed by the principal');
  });

  test('by law: appointed by an agency the checker trusts; without such trust — no', async () => {
    const w = await world();
    const h = issuePower(w.court, { representative: w.son.did, principal: w.mother.did, basis: 'law', scope: { profiles: ['*'], roles: ['*'] }, ttlMs: DAY, signer: w.passport(w.court, 'organization', { organization: true, guardianship: true }) });
    const o = { representative: w.son.did, principal: w.mother.did, profile: 'clinic/v0', role: 'patient' };
    expect((await verifyPower(presentPower(h), { ...o, check: { view: () => w.view, authority: s => s.claims.guardianship === true } })).ok).toBe(true);
    const r = await verifyPower(presentPower(h), { ...o, check: { view: () => w.view } });
    expect(r.ok ? '' : r.errors.join()).toContain('by law');
  });

  test('offer: the power of attorney is only for a role of the author and issued to the author; the offer signature covers it', async () => {
    const w = await world();
    const h = issuePower(w.mother, { representative: w.son.did, scope, ttlMs: DAY, signer: w.passport(w.mother, 'person', {}) });
    const shop = generateKeyPair();
    const mk = (principals: never) => createOffer(w.son, { profile: 'media/v0', roles: { buyer: w.son.did, provider: shop.did }, terms: {}, ttlMs: 60_000, principals });
    const o = mk({ buyer: { principal: w.mother.did, power: presentPower(h) } } as never);
    expect(verifyOffer(o).ok).toBe(true);
    expect(verifyOffer({ ...o, principals: { buyer: { principal: w.stranger.did, power: presentPower(h) } } }).ok).toBe(false);   // the signature does not match
    expect(() => mk({ provider: { principal: w.mother.did, power: presentPower(h) } } as never)).toThrow('role of the author');
    expect(() => mk({ buyer: { principal: w.son.did, power: presentPower(h) } } as never)).toThrow('not of the author');
    const other = issuePower(w.mother, { representative: w.stranger.did, scope, ttlMs: DAY, signer: w.passport(w.mother, 'person', {}) });
    expect(() => mk({ buyer: { principal: w.mother.did, power: presentPower(other) } } as never)).toThrow('not issued to the author');
    // without a power of attorney the field does not appear — earlier offers are the same
    expect('principals' in createOffer(w.son, { profile: 'media/v0', roles: { buyer: w.son.did, provider: shop.did }, terms: {}, ttlMs: 60_000 })).toBe(false);
  });

  test('provider: without verification rules — a refusal; with them — an acceptance, the principal arrives in accept', async () => {
    const w = await world();
    const h = issuePower(w.mother, { representative: w.son.did, scope, ttlMs: DAY, signer: w.passport(w.mother, 'person', {}) });
    const shop = generateKeyPair();
    const offer = createOffer(w.son, { profile: 'media/v0', roles: { buyer: w.son.did, provider: shop.did }, terms: {}, ttlMs: 60_000, principals: { buyer: { principal: w.mother.did, power: presentPower(h) } } });
    const env = createEnvelope(w.son, { to: shop.did, type: 'agreement.propose', body: { offer } as unknown as Json });
    const dir = () => mkdtempSync(join(tmpdir(), 'power-'));
    await expect(new ProviderDeals(dir(), shop, {}).handlers()['agreement.propose']!(env)).rejects.toThrow('are not accepted');
    let seen: unknown = null;
    const res = await new ProviderDeals(dir(), shop, { powers: { view: () => w.view }, accept: async (_o, ctx) => { seen = ctx.principals; } }).handlers()['agreement.propose']!(env);
    expect(res?.type).toBe('agreement.accept');
    expect(seen).toEqual({ buyer: { principal: w.mother.did, basis: 'consent', profiles: ['media'], roles: ['buyer'] } });
    await expect(new ProviderDeals(dir(), shop, { powers: { view: () => w.view, revoked: async () => true } }).handlers()['agreement.propose']!(env)).rejects.toThrow('revoked');
  });

  test('responding party: acceptance for the principal — the power of attorney is in the acceptance, covered by the signature; issued to someone else — no', async () => {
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
    // principal substituted after signing — the acceptance signature does not match
    expect(verifyAgreement({ offer, acceptances: [{ ...a, principal: { ...principal, principal: w.stranger.did } } as Acceptance] }).ok).toBe(false);
    expect(() => acceptOffer(w.stranger, createOffer(buyer, { profile: 'board/v0', roles: { buyer: buyer.did, seller: w.stranger.did }, terms: {}, ttlMs: 60_000 }), new Date(), principal)).toThrow('not issued to this party');
    // provider: actingFor — the acceptance carries the power of attorney
    const env = createEnvelope(buyer, { to: w.son.did, type: 'agreement.propose', body: { offer } as unknown as Json });
    const res = await new ProviderDeals(mkdtempSync(join(tmpdir(), 'power-')), w.son, { actingFor: () => principal }).handlers()['agreement.propose']!(env);
    expect((res?.body as unknown as { acceptance: Acceptance }).acceptance.principal?.principal).toBe(w.mother.did);
  });
});
