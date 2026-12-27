// Мандаты AP2 от удостоверения человека (spec 14 §Мандаты от удостоверения человека, ADR 0069): верификатор выдаёт
// удостоверение на ключ устройства человека, мандаты подписывает устройство, шлюз только передаёт и проверяет.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
import { generateKeyPair, verifyUserCredential, JOSE_ALG, type Json } from '../../accord-core/src/index.ts';
import { Gateway, startGateway, TrustedSurface, generateEcKey, closeMandate, parseChain, peekJwt, VCT, type DelegationRequest, type EcKeyPair, type PaymentRequest } from '../../accord-gateway/src/index.ts';
import { startWorld, type World } from '../src/world.ts';

setDefaultTimeout(60_000);
let w: World, gw: Gateway, srv: Awaited<ReturnType<typeof startGateway>>;
const device = TrustedSurface.create();
let ucId = '';

// решение человека на экране устройства: по запросу — да, нет или пока не отвечать
const decisions = new Map<string, 'yes' | 'no'>();
const seen: DelegationRequest[] = [];
const waiters = new Set<() => void>();
const nextRequest = (pred: (r: DelegationRequest) => boolean) => new Promise<DelegationRequest>(res => {
  const check = () => { const r = seen.find(pred); if (r) { waiters.delete(check); res(r); } };
  waiters.add(check); check();
});
const answered = new Map<string, () => void>();

const shop = { id: 'did:accord:tea-shop', name: 'Чайная' };
const pay = (amount: number): PaymentRequest => ({ payee: shop, amount: { amount, currency: 'THB' }, items: [{ id: 'tea', title: 'Чай', quantity: 1 }] });
async function waitFor(kind: string, pred: (d: Record<string, unknown>) => boolean, after: number) {
  for (;;) { const e = await gw.nextEvent(after); after = e.seq; if (e.kind === kind && pred(e.data as Record<string, unknown>)) return e.data as Record<string, unknown>; }
}

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/ap2-device/', import.meta.url).pathname });
  gw = await Gateway.init(new URL('../.test-data/ap2-device/gw/', import.meta.url).pathname);
  gw.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await gw.agent.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Тест Тестов', birth_date: '1990-01-01' });
  const decision = gw.agent.awaitCredential();
  await w.verifier.approve(w.verifier.applications().at(-1)!.id);
  await decision;
  srv = await startGateway(gw, { port: 0 });
}, 120_000);
afterAll(() => { srv?.stop(true); w?.stop(); });

describe('мандаты от удостоверения человека', () => {
  let agent0: EcKeyPair, gwOpen: { checkout_mandate: string; payment_mandate: string };
  test('до устройства: открытые мандаты подписывает шлюз', async () => {
    agent0 = await generateEcKey();
    const from = gw.lastSeq();
    const r = gw.ap2.requestOpen({ agent_key: agent0.publicJwk, checkout_constraints: [], payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }], title: 'до устройства' }) as { confirmation: string };
    await gw.decide(r.confirmation, true);
    gwOpen = (await waitFor('action.done', d => d.id === r.confirmation, from)).result as typeof gwOpen;
    expect(peekJwt(parseChain(gwOpen.payment_mandate)[0]!.jwt).header.kid).not.toBe(device.did);
  });

  test('подключение устройства: удостоверение от верификатора на ключ устройства, только по личной ссылке', async () => {
    const bad = await fetch(`${srv.url}/surface/enroll?token=x`, { method: 'POST', body: JSON.stringify({ device: device.did }) });
    expect(bad.status).toBe(403);
    const r = await fetch(`${srv.url}/surface/enroll?token=${encodeURIComponent(gw.ownerToken)}`, { method: 'POST', body: JSON.stringify({ device: device.did }) });
    const b = await r.json() as { user_credential: string; gateway: string };
    expect(b.gateway).toBe(gw.did);
    device.credential = b.user_credential;
    const v = verifyUserCredential(b.user_credential, (await gw.agent.trust()).view);
    expect(v.ok).toBe(true);
    if (v.ok) { expect(v.info.issuer).toBe(w.verifier.did); expect(v.info.device).toBe(device.did); expect(v.info.subject).toBe(gw.did); ucId = v.info.id; }
    // устройство подписывается на запросы шлюза: приходят сами, по соединению
    const sub = device.connect(srv.url, gw.did, req => new Promise<boolean>(res => {
      seen.push(req); for (const f of [...waiters]) f();
      const go = () => { const d = decisions.get(req.id); if (d) res(d === 'yes'); };
      answered.set(req.id, go); go();
    }));
    await sub.ready;
    // чужое устройство на запросы не подписаться
    const stranger = TrustedSurface.create();
    await expect(stranger.connect(srv.url, gw.did, () => true).ready).rejects.toThrow();
  });

  const decide = (id: string, d: 'yes' | 'no') => { decisions.set(id, d); answered.get(id)?.(); };

  test('с человеком: оплату подтверждает только устройство, закрытые мандаты подписаны им', async () => {
    let ran = 0;
    const from = gw.lastSeq();
    const c = gw.requestConfirmation('Оплатить чай', {}, async () => { ran++; return { ok: true }; }, undefined, pay(12_000));
    expect(c.device).toBe(true);
    await expect(gw.decide(c.id, true)).rejects.toThrow('устройстве');     // страница шлюза оплату не подтверждает
    const req = await nextRequest(r => r.title === 'Оплатить чай');
    expect(device.describe(req).mandates.map(m => m.vct)).toEqual([VCT.checkout, VCT.payment]);
    decide(req.id, 'yes');
    const m = await waitFor('ap2.mandates', d => d.confirmation === c.id, from);
    expect(m.signed_by).toBe('device');
    const toks = parseChain(m.checkout_mandate as string);
    expect(toks.length).toBe(2);
    expect(peekJwt(toks[0]!.jwt).header.alg).toBe(JOSE_ALG);             // удостоверение — гибридная подпись верификатора
    expect(peekJwt(toks[1]!.jwt).header).toMatchObject({ alg: JOSE_ALG, kid: device.did, typ: 'kb+sd-jwt' });
    expect(await waitFor('ap2.payment_receipt', d => d.confirmation === c.id, from).then(d => d.status)).toBe('Success');
    expect(ran).toBe(1);
  });

  test('отказ на устройстве — оплата отклонена', async () => {
    const from = gw.lastSeq();
    const c = gw.requestConfirmation('Оплатить кофе', {}, async () => ({ ok: true }), undefined, pay(5_000));
    const req = await nextRequest(r => r.title === 'Оплатить кофе');
    decide(req.id, 'no');
    await waitFor('confirmation.declined', d => d.id === c.id, from);
    expect(gw.confirmation(c.id)?.status).toBe('declined');
  });

  let agent: EcKeyPair, open: { checkout_mandate: string; payment_mandate: string };
  test('без человека: открытые мандаты подписывает устройство, ИИ закрывает их и платит', async () => {
    agent = await generateEcKey();
    const from = gw.lastSeq();
    const r = gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [{ type: 'checkout.allowed_merchants', allowed: [shop] }],
      payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }], title: 'чай на неделю' }) as { confirmation: string };
    await expect(gw.decide(r.confirmation, true)).rejects.toThrow('устройстве');
    const req = await nextRequest(x => x.title === 'Разрешить ИИ: чай на неделю');
    decide(req.id, 'yes');
    open = (await waitFor('action.done', d => d.id === r.confirmation, from)).result as typeof open;
    expect((open as unknown as { signed_by: string }).signed_by).toBe('device');
    expect(peekJwt(parseChain(open.payment_mandate)[1]!.jwt).header.typ).toBe('kb+sd-jwt+kb');
    // оплата: подтверждение уходит и на устройство, но ИИ платит сам по открытым мандатам
    const res = await attempt(30_000, 'Оплатить чай по мандату');
    expect(res.out.status).toBe('accepted');
    expect(await waitFor('ap2.payment_receipt', d => d.confirmation === res.c.id, res.from).then(d => d.status)).toBe('Success');
    expect((await attempt(10_000, 'Ещё чай')).out.error_description).toContain('уже использован');   // одноразовый
  });

  async function attempt(amount: number, title: string, chains = open, key = agent) {
    const c = gw.requestConfirmation(title, {}, async () => ({ ok: true }), undefined, pay(amount));
    const p = await gw.ap2.checkout(c.id);
    const ck = await closeMandate(chains.checkout_mandate, key, { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash }, gw.did, p.nonce);
    const pm = await closeMandate(chains.payment_mandate, key, { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: { id: 'accord', type: 'accord.money', description: 'деньги эмитентов в сети Accord (эскроу)' } }, gw.did, p.nonce);
    const from = gw.lastSeq();
    return { c, from, out: await gw.ap2.pay(c.id, ck, pm) as { status: string; error?: string; error_description?: string } };
  }

  test('мандаты шлюза, выданные до подключения устройства, больше не действуют', async () => {
    const res = await attempt(10_000, 'Чай по старому мандату', gwOpen, agent0);
    expect(res.out.status).not.toBe('accepted');
    expect(res.out.error_description).toContain('отозван');
  });

  test('подделка: мандат, подписанный не подключённым устройством, или подменённый мандат — не принимаются', async () => {
    const r = gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [], payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 900_000 }], title: 'много чая' }) as { confirmation: string };
    const req = await nextRequest(x => x.title === 'Разрешить ИИ: много чая');
    const thief = new TrustedSurface(generateKeyPair(), device.credential);
    // удостоверение настоящее, а подпись — чужим ключом
    await expect(gw.ap2.answerDelegation(device.did, req.id, thief.approve(req))).rejects.toThrow('подпись устройства');
    // ответ не от подключённого устройства
    await expect(gw.ap2.answerDelegation(thief.did, req.id, device.approve(req))).rejects.toThrow('не от подключённого');
    // подменён потолок в мандате до подписи
    const t = JSON.parse(Buffer.from(req.transaction_data[0]!, 'base64url').toString());
    t.delegate_payload[1].constraints[0].max = 9_000_000;
    const forged = { ...req, transaction_data: [Buffer.from(JSON.stringify(t)).toString('base64url')] };
    await expect(gw.ap2.answerDelegation(device.did, req.id, device.approve(forged))).rejects.toThrow('transaction_data');
    expect(gw.confirmation(r.confirmation)?.status).toBe('pending');
    decide(req.id, 'no');
  });

  test('отзыв паспорта у верификатора — мандаты устройства перестают действовать сразу', async () => {
    agent = await generateEcKey();
    const from = gw.lastSeq();
    const r = gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [], payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }], title: 'до отзыва' }) as { confirmation: string };
    decide((await nextRequest(x => x.title === 'Разрешить ИИ: до отзыва')).id, 'yes');
    const m = (await waitFor('action.done', d => d.id === r.confirmation, from)).result as typeof open;
    const feed = await gw.agent.trust();
    const revoked = new Promise<void>(res => { const off = feed.onChange(() => { if (feed.view.isCredentialRevoked(w.verifier.did, ucId)) { off(); res(); } }); });
    await w.verifier.revoke(gw.agent.credentialState()!.credential!.id, 'паспорт утерян');
    await revoked;
    const res = await attempt(1_000, 'после отзыва', m);
    expect(res.out.error).toBe('invalid_credential');
    expect(res.out.error_description).toContain('отозвано');
  });
});
