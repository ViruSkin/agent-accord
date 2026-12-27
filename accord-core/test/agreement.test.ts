import { describe, expect, test } from 'bun:test';
import { generateKeyPair, seal, unseal, signQuote, verifyQuote, createOffer, acceptOffer, verifyOffer, verifyAgreement, partiesOf, rolesOf, offerId } from '../src/index.ts';
import { supersedeErrors, type Agreement as Agr } from '../src/agreement.ts';

const buyer = generateKeyPair(), seller = generateKeyPair(), carrier = generateKeyPair(), stranger = generateKeyPair();

describe('запечатанные данные', () => {
  test('читает только получатель', async () => {
    const s = await seal({ street: 'ул. Тестовая, 5', flat: 12 }, [carrier.did]);
    expect(JSON.stringify(s)).not.toContain('Тестовая');
    expect(await unseal(s, carrier)).toEqual({ street: 'ул. Тестовая, 5', flat: 12 });
    await expect(unseal(s, seller)).rejects.toThrow(/не для нас/);
  });
  test('несколько получателей; подмена ломает расшифровку', async () => {
    const hidden = await seal({ note: 'тайна' }, [carrier.did, seller.did], { hideRecipients: true });
    expect(JSON.stringify(hidden)).not.toContain(carrier.did);                  // получатели скрыты, открыть может каждый из них
    expect(await unseal(hidden, carrier)).toEqual({ note: 'тайна' });
    expect(await unseal(hidden, seller)).toEqual({ note: 'тайна' });
    await expect(unseal(hidden, generateKeyPair())).rejects.toThrow();
    const s = await seal('секрет', [carrier.did, seller.did]);
    expect(await unseal(s, seller)).toBe('секрет');
    await expect(unseal({ ...s, ct: s.ct.slice(0, -4) + 'AAAA' }, carrier)).rejects.toThrow();
  });
});

describe('котировка', () => {
  test('подпись, адресат, срок', () => {
    const now = new Date('2026-11-23T12:00:00Z');
    const q = signQuote(seller, { to: buyer.did, profile: 'demo/v0', request: { x: 1 }, terms: { price: 100 }, ttlMs: 600_000, now });
    expect(verifyQuote(q, { issuer: seller.did, to: buyer.did, now }).ok).toBe(true);
    expect(verifyQuote(q, { to: stranger.did }).ok).toBe(false);
    expect(verifyQuote(q, { now: new Date('2026-11-23T12:20:00Z') }).ok).toBe(false);
    expect(verifyQuote({ ...q, terms: { price: 1 } }).ok).toBe(false);
  });
});

describe('соглашение на троих', () => {
  const now = new Date();
  const qs = signQuote(seller, { to: buyer.did, profile: 'demo/v0', request: {}, terms: { goods: 500 }, ttlMs: 600_000, now });
  const qc = signQuote(carrier, { to: buyer.did, profile: 'demo/v0', request: {}, terms: { delivery: 100 }, ttlMs: 600_000, now });
  const roles = { buyer: buyer.did, seller: seller.did, carrier: carrier.did };

  test('предложение → согласия → соглашение', () => {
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

  test('один участник в двух ролях (доставляет сам магазин)', () => {
    const o = createOffer(buyer, { profile: 'demo/v0', roles: { buyer: buyer.did, seller: seller.did, carrier: seller.did }, terms: {}, quotes: [qs], ttlMs: 300_000 });
    expect(rolesOf(o, seller.did)).toEqual(['seller', 'carrier']);
    const a = verifyAgreement({ offer: o, acceptances: [acceptOffer(seller, o)] });
    expect(a.ok && a.complete).toBe(true);
  });

  test('подделки отклоняются', () => {
    const o = createOffer(buyer, { profile: 'demo/v0', roles, terms: { total: 600 }, quotes: [qs, qc], ttlMs: 300_000 });
    expect(verifyOffer({ ...o, terms: { total: 1 } }).ok).toBe(false);
    expect(() => acceptOffer(stranger, o)).toThrow();
    const other = createOffer(buyer, { profile: 'demo/v0', roles, terms: { total: 700 }, quotes: [qs, qc], ttlMs: 300_000 });
    expect(verifyAgreement({ offer: o, acceptances: [acceptOffer(seller, other)] }).ok).toBe(false);
    // котировка, выданная не автору
    const foreign = signQuote(seller, { to: stranger.did, profile: 'demo/v0', request: {}, terms: {}, ttlMs: 600_000 });
    expect(verifyOffer(createOffer(buyer, { profile: 'demo/v0', roles, terms: {}, quotes: [foreign], ttlMs: 1000 })).ok).toBe(false);
    expect(() => createOffer(stranger, { profile: 'demo/v0', roles, terms: {}, ttlMs: 1000 })).toThrow(/автор/);
  });
});

describe('переход на новую версию профиля', () => {
  const tenant = generateKeyPair(), owner = generateKeyPair(), other = generateKeyPair();
  const agree = (profile: string, roles: Record<string, string>, terms: unknown, signers: ReturnType<typeof generateKeyPair>[]): Agr => {
    const offer = createOffer(signers[0]!, { profile, roles: roles as never, terms: terms as never, ttlMs: 60_000 });
    return { offer, acceptances: signers.slice(1).map(k => acceptOffer(k, offer)) };
  };
  const prev = agree('lease/v1', { tenant: tenant.did, owner: owner.did }, { months: 12 }, [tenant, owner]);
  test('новое соглашение той же сферы, новой версии, со всеми прежними сторонами — переход', () => {
    const next = agree('lease/v2', { tenant: tenant.did, landlord: owner.did }, { supersedes: offerId(prev.offer), months: 7 }, [owner, tenant]);
    expect(supersedeErrors(next, prev)).toEqual([]);
  });
  test('без одной из сторон, другой сферой, той же версией или без ссылки — нет', () => {
    const id = offerId(prev.offer);
    expect(supersedeErrors(agree('lease/v2', { tenant: tenant.did, landlord: other.did }, { supersedes: id }, [other, tenant]), prev).join()).toMatch(/не подписала/);
    expect(supersedeErrors(agree('rental/v2', { tenant: tenant.did, owner: owner.did }, { supersedes: id }, [owner, tenant]), prev).join()).toMatch(/другого имени/);
    expect(supersedeErrors(agree('lease/v1', { tenant: tenant.did, owner: owner.did }, { supersedes: id }, [owner, tenant]), prev).join()).toMatch(/та же версия/);
    expect(supersedeErrors(agree('lease/v2', { tenant: tenant.did, owner: owner.did }, {}, [owner, tenant]), prev).join()).toMatch(/supersedes/);
  });
});
