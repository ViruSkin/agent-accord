import { describe, expect, test } from 'bun:test';
import { generateKeyPair, seal, unseal, signQuote, verifyQuote, createOffer, acceptOffer, verifyOffer, verifyAgreement, partiesOf, rolesOf, offerId } from '../src/index.ts';
import { supersedeErrors, type Agreement as Agr } from '../src/agreement.ts';

const buyer = generateKeyPair(), seller = generateKeyPair(), carrier = generateKeyPair(), stranger = generateKeyPair();

describe('sealed data', () => {
  test('only the recipient can read', async () => {
    const s = await seal({ street: '5 Test Street', flat: 12 }, [carrier.did]);
    expect(JSON.stringify(s)).not.toContain('Test Street');
    expect(await unseal(s, carrier)).toEqual({ street: '5 Test Street', flat: 12 });
    await expect(unseal(s, seller)).rejects.toThrow(/not sealed for us/);
  });
  test('several recipients; tampering breaks decryption', async () => {
    const hidden = await seal({ note: 'a secret' }, [carrier.did, seller.did], { hideRecipients: true });
    expect(JSON.stringify(hidden)).not.toContain(carrier.did);                  // the recipients are hidden, each of them can open it
    expect(await unseal(hidden, carrier)).toEqual({ note: 'a secret' });
    expect(await unseal(hidden, seller)).toEqual({ note: 'a secret' });
    await expect(unseal(hidden, generateKeyPair())).rejects.toThrow();
    const s = await seal('secret', [carrier.did, seller.did]);
    expect(await unseal(s, seller)).toBe('secret');
    await expect(unseal({ ...s, ct: s.ct.slice(0, -4) + 'AAAA' }, carrier)).rejects.toThrow();
  });
});

describe('quote', () => {
  test('signature, addressee, expiry', () => {
    const now = new Date('2026-11-23T12:00:00Z');
    const q = signQuote(seller, { to: buyer.did, profile: 'demo/v0', request: { x: 1 }, terms: { price: 100 }, ttlMs: 600_000, now });
    expect(verifyQuote(q, { issuer: seller.did, to: buyer.did, now }).ok).toBe(true);
    expect(verifyQuote(q, { to: stranger.did }).ok).toBe(false);
    expect(verifyQuote(q, { now: new Date('2026-11-23T12:20:00Z') }).ok).toBe(false);
    expect(verifyQuote({ ...q, terms: { price: 1 } }).ok).toBe(false);
  });
});

describe('three-party agreement', () => {
  const now = new Date();
  const qs = signQuote(seller, { to: buyer.did, profile: 'demo/v0', request: {}, terms: { goods: 500 }, ttlMs: 600_000, now });
  const qc = signQuote(carrier, { to: buyer.did, profile: 'demo/v0', request: {}, terms: { delivery: 100 }, ttlMs: 600_000, now });
  const roles = { buyer: buyer.did, seller: seller.did, carrier: carrier.did };

  test('offer → acceptances → agreement', () => {
    const o = createOffer(buyer, { profile: 'demo/v0', roles, terms: { total: 600 }, quotes: [qs, qc], ttlMs: 300_000 });
    expect(verifyOffer(o).ok).toBe(true);
    expect(partiesOf(o).length).toBe(3);
    const partial = verifyAgreement({ offer: o, acceptances: [acceptOffer(seller, o)] });
    expect(partial.ok && partial.complete).toBe(false);
    if (partial.ok) expect(partial.missing).toEqual([carrier.did]);
    const full = verifyAgreement({ offer: o, acceptances: [acceptOffer(seller, o), acceptOffer(carrier, o)] });
    expect(full.ok && full.complete).toBe(true);
    if (full.ok) expect(full.id).toBe(offerId(o));
  });

  test('one participant in two roles (the shop delivers itself)', () => {
    const o = createOffer(buyer, { profile: 'demo/v0', roles: { buyer: buyer.did, seller: seller.did, carrier: seller.did }, terms: {}, quotes: [qs], ttlMs: 300_000 });
    expect(rolesOf(o, seller.did)).toEqual(['seller', 'carrier']);
    const a = verifyAgreement({ offer: o, acceptances: [acceptOffer(seller, o)] });
    expect(a.ok && a.complete).toBe(true);
  });

  test('forgeries are rejected', () => {
    const o = createOffer(buyer, { profile: 'demo/v0', roles, terms: { total: 600 }, quotes: [qs, qc], ttlMs: 300_000 });
    expect(verifyOffer({ ...o, terms: { total: 1 } }).ok).toBe(false);
    expect(() => acceptOffer(stranger, o)).toThrow();
    const other = createOffer(buyer, { profile: 'demo/v0', roles, terms: { total: 700 }, quotes: [qs, qc], ttlMs: 300_000 });
    expect(verifyAgreement({ offer: o, acceptances: [acceptOffer(seller, other)] }).ok).toBe(false);
    // a quote not issued to the author
    const foreign = signQuote(seller, { to: stranger.did, profile: 'demo/v0', request: {}, terms: {}, ttlMs: 600_000 });
    expect(verifyOffer(createOffer(buyer, { profile: 'demo/v0', roles, terms: {}, quotes: [foreign], ttlMs: 1000 })).ok).toBe(false);
    expect(() => createOffer(stranger, { profile: 'demo/v0', roles, terms: {}, ttlMs: 1000 })).toThrow(/author/);
  });
});

describe('moving to a new profile version', () => {
  const tenant = generateKeyPair(), owner = generateKeyPair(), other = generateKeyPair();
  const agree = (profile: string, roles: Record<string, string>, terms: unknown, signers: ReturnType<typeof generateKeyPair>[]): Agr => {
    const offer = createOffer(signers[0]!, { profile, roles: roles as never, terms: terms as never, ttlMs: 60_000 });
    return { offer, acceptances: signers.slice(1).map(k => acceptOffer(k, offer)) };
  };
  const prev = agree('lease/v1', { tenant: tenant.did, owner: owner.did }, { months: 12 }, [tenant, owner]);
  test('a new agreement of the same sphere, a new version, with all previous parties is a move', () => {
    const next = agree('lease/v2', { tenant: tenant.did, landlord: owner.did }, { supersedes: offerId(prev.offer), months: 7 }, [owner, tenant]);
    expect(supersedeErrors(next, prev)).toEqual([]);
  });
  test('without one of the parties, with another sphere, the same version or no reference it is not', () => {
    const id = offerId(prev.offer);
    expect(supersedeErrors(agree('lease/v2', { tenant: tenant.did, landlord: other.did }, { supersedes: id }, [other, tenant]), prev).join()).toMatch(/has not signed/);
    expect(supersedeErrors(agree('rental/v2', { tenant: tenant.did, owner: owner.did }, { supersedes: id }, [owner, tenant]), prev).join()).toMatch(/another name/);
    expect(supersedeErrors(agree('lease/v1', { tenant: tenant.did, owner: owner.did }, { supersedes: id }, [owner, tenant]), prev).join()).toMatch(/same profile version/);
    expect(supersedeErrors(agree('lease/v2', { tenant: tenant.did, owner: owner.did }, {}, [owner, tenant]), prev).join()).toMatch(/supersedes/);
  });
});
