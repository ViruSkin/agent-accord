// AP2 mandates from a user credential (spec 14 §Mandates from a user credential, ADR 0069): the verifier issues
// the credential to the key of the person's device, the device signs the mandates, the gateway only passes them on and verifies them.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
import { generateKeyPair, verifyUserCredential, JOSE_ALG, type Json } from '../../accord-core/src/index.ts';
import { Gateway, startGateway, ownerCode, TrustedSurface, generateEcKey, closeMandate, parseChain, peekJwt, VCT, type DelegationRequest, type EcKeyPair, type PaymentRequest } from '../../accord-gateway/src/index.ts';
import { startWorld, type World } from '../src/world.ts';

setDefaultTimeout(60_000);
let w: World, gw: Gateway, srv: Awaited<ReturnType<typeof startGateway>>;
const device = TrustedSurface.create();
let ucId = '';

// the person's decision on the device screen: per request — yes, no or no answer yet
const decisions = new Map<string, 'yes' | 'no'>();
const seen: DelegationRequest[] = [];
const waiters = new Set<() => void>();
const nextRequest = (pred: (r: DelegationRequest) => boolean) => new Promise<DelegationRequest>(res => {
  const check = () => { const r = seen.find(pred); if (r) { waiters.delete(check); res(r); } };
  waiters.add(check); check();
});
const answered = new Map<string, () => void>();

const shop = { id: 'did:accord:tea-shop', name: 'Tea Shop' };
const pay = (amount: number): PaymentRequest => ({ payee: shop, amount: { amount, currency: 'THB' }, items: [{ id: 'tea', title: 'Tea', quantity: 1 }] });
async function waitFor(kind: string, pred: (d: Record<string, unknown>) => boolean, after: number) {
  for (;;) { const e = await gw.nextEvent(after); after = e.seq; if (e.kind === kind && pred(e.data as Record<string, unknown>)) return e.data as Record<string, unknown>; }
}

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/ap2-device/', import.meta.url).pathname });
  gw = await Gateway.init(new URL('../.test-data/ap2-device/gw/', import.meta.url).pathname);
  gw.agent.addAccreditor(w.accreditor.did, w.accreditorUrl);
  await gw.agent.applyCredential(w.verifier.did, w.verifierUrl, { name: 'Test Testov', birth_date: '1990-01-01' });
  const decision = gw.agent.awaitCredential();
  await w.verifier.approve(w.verifier.applications().at(-1)!.id);
  await decision;
  srv = await startGateway(gw, { port: 0 });
}, 120_000);
afterAll(() => { srv?.stop(true); w?.stop(); });

describe('mandates from a user credential', () => {
  let agent0: EcKeyPair, gwOpen: { checkout_mandate: string; payment_mandate: string };
  test('before the device: the gateway signs open mandates', async () => {
    agent0 = await generateEcKey();
    const from = gw.lastSeq();
    const r = gw.ap2.requestOpen({ agent_key: agent0.publicJwk, checkout_constraints: [], payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }], title: 'before the device' }) as { confirmation: string };
    await gw.decide(r.confirmation, true);
    gwOpen = (await waitFor('action.done', d => d.id === r.confirmation, from)).result as typeof gwOpen;
    expect(peekJwt(parseChain(gwOpen.payment_mandate)[0]!.jwt).header.kid).not.toBe(device.did);
  });

  test('connecting the device: the verifier issues the credential to the device key, only by the personal link', async () => {
    const bad = await fetch(`${srv.url}/surface/enroll`, { headers: { authorization: "Bearer x" }, method: 'POST', body: JSON.stringify({ device: device.did }) });
    expect(bad.status).toBe(403);
    const r = await fetch(`${srv.url}/surface/enroll`, { headers: { authorization: `Bearer ${ownerCode(gw.ownerToken)}` }, method: 'POST', body: JSON.stringify({ device: device.did }) });
    const b = await r.json() as { user_credential: string; gateway: string };
    expect(b.gateway).toBe(gw.did);
    device.credential = b.user_credential;
    const v = verifyUserCredential(b.user_credential, (await gw.agent.trust()).view);
    expect(v.ok).toBe(true);
    if (v.ok) { expect(v.info.issuer).toBe(w.verifier.did); expect(v.info.device).toBe(device.did); expect(v.info.subject).toBe(gw.did); ucId = v.info.id; }
    // the device subscribes to the gateway's requests: they arrive by themselves, over the connection
    const sub = device.connect(srv.url, gw.did, req => new Promise<boolean>(res => {
      seen.push(req); for (const f of [...waiters]) f();
      const go = () => { const d = decisions.get(req.id); if (d) res(d === 'yes'); };
      answered.set(req.id, go); go();
    }));
    await sub.ready;
    // another device cannot subscribe to the requests
    const stranger = TrustedSurface.create();
    await expect(stranger.connect(srv.url, gw.did, () => true).ready).rejects.toThrow();
  });

  const decide = (id: string, d: 'yes' | 'no') => { decisions.set(id, d); answered.get(id)?.(); };

  test('with the person present: only the device confirms the payment, the closed mandates are signed by it', async () => {
    let ran = 0;
    const from = gw.lastSeq();
    const c = gw.requestConfirmation('Pay for tea', {}, async () => { ran++; return { ok: true }; }, undefined, pay(12_000));
    expect(c.device).toBe(true);
    await expect(gw.decide(c.id, true)).rejects.toThrow('device');     // the gateway page does not confirm the payment
    const req = await nextRequest(r => r.title === 'Pay for tea');
    expect(device.describe(req).mandates.map(m => m.vct)).toEqual([VCT.checkout, VCT.payment]);
    decide(req.id, 'yes');
    const m = await waitFor('ap2.mandates', d => d.confirmation === c.id, from);
    expect(m.signed_by).toBe('device');
    const toks = parseChain(m.checkout_mandate as string);
    expect(toks.length).toBe(2);
    expect(peekJwt(toks[0]!.jwt).header.alg).toBe(JOSE_ALG);             // the credential carries the verifier's hybrid signature
    expect(peekJwt(toks[1]!.jwt).header).toMatchObject({ alg: JOSE_ALG, kid: device.did, typ: 'kb+sd-jwt' });
    expect(await waitFor('ap2.payment_receipt', d => d.confirmation === c.id, from).then(d => d.status)).toBe('Success');
    expect(ran).toBe(1);
  });

  test('refusal on the device — the payment is declined', async () => {
    const from = gw.lastSeq();
    const c = gw.requestConfirmation('Pay for coffee', {}, async () => ({ ok: true }), undefined, pay(5_000));
    const req = await nextRequest(r => r.title === 'Pay for coffee');
    decide(req.id, 'no');
    await waitFor('confirmation.declined', d => d.id === c.id, from);
    expect(gw.confirmation(c.id)?.status).toBe('declined');
  });

  let agent: EcKeyPair, open: { checkout_mandate: string; payment_mandate: string };
  test('without the person: the device signs open mandates, the AI closes them and pays', async () => {
    agent = await generateEcKey();
    const from = gw.lastSeq();
    const r = gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [{ type: 'checkout.allowed_merchants', allowed: [shop] }],
      payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }], title: 'tea for a week' }) as { confirmation: string };
    await expect(gw.decide(r.confirmation, true)).rejects.toThrow('device');
    const req = await nextRequest(x => x.title === 'Allow the AI: tea for a week');
    decide(req.id, 'yes');
    open = (await waitFor('action.done', d => d.id === r.confirmation, from)).result as typeof open;
    expect((open as unknown as { signed_by: string }).signed_by).toBe('device');
    expect(peekJwt(parseChain(open.payment_mandate)[1]!.jwt).header.typ).toBe('kb+sd-jwt+kb');
    // payment: the confirmation goes to the device as well, but the AI pays by itself under the open mandates
    const res = await attempt(30_000, 'Pay for tea by mandate');
    expect(res.out.status).toBe('accepted');
    expect(await waitFor('ap2.payment_receipt', d => d.confirmation === res.c.id, res.from).then(d => d.status)).toBe('Success');
    expect((await attempt(10_000, 'More tea')).out.error_description).toContain('already been used');   // single-use
  });

  async function attempt(amount: number, title: string, chains = open, key = agent) {
    const c = gw.requestConfirmation(title, {}, async () => ({ ok: true }), undefined, pay(amount));
    const p = await gw.ap2.checkout(c.id);
    const ck = await closeMandate(chains.checkout_mandate, key, { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash }, gw.did, p.nonce);
    const pm = await closeMandate(chains.payment_mandate, key, { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: { id: 'accord', type: 'accord.money', description: 'issuers\' money in the Accord network (escrow)' } }, gw.did, p.nonce);
    const from = gw.lastSeq();
    return { c, from, out: await gw.ap2.pay(c.id, ck, pm) as { status: string; error?: string; error_description?: string } };
  }

  test('gateway mandates issued before the device was connected are no longer valid', async () => {
    const res = await attempt(10_000, 'Tea by the old mandate', gwOpen, agent0);
    expect(res.out.status).not.toBe('accepted');
    expect(res.out.error_description).toContain('revoked');
  });

  test('forgery: a mandate signed by a device that is not connected, or a substituted mandate, is not accepted', async () => {
    const r = gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [], payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 900_000 }], title: 'lots of tea' }) as { confirmation: string };
    const req = await nextRequest(x => x.title === 'Allow the AI: lots of tea');
    const thief = new TrustedSurface(generateKeyPair(), device.credential);
    // the credential is genuine, but the signature is by another key
    await expect(gw.ap2.answerDelegation(device.did, req.id, thief.approve(req))).rejects.toThrow('device signature');
    // the answer is not from the connected device
    await expect(gw.ap2.answerDelegation(thief.did, req.id, device.approve(req))).rejects.toThrow('not from the connected');
    // the cap in the mandate was changed before signing
    const t = JSON.parse(Buffer.from(req.transaction_data[0]!, 'base64url').toString());
    t.delegate_payload[1].constraints[0].max = 9_000_000;
    const forged = { ...req, transaction_data: [Buffer.from(JSON.stringify(t)).toString('base64url')] };
    await expect(gw.ap2.answerDelegation(device.did, req.id, device.approve(forged))).rejects.toThrow('transaction_data');
    expect(gw.confirmation(r.confirmation)?.status).toBe('pending');
    decide(req.id, 'no');
  });

  test('passport revoked by the verifier — the device\'s mandates stop working at once', async () => {
    agent = await generateEcKey();
    const from = gw.lastSeq();
    const r = gw.ap2.requestOpen({ agent_key: agent.publicJwk, checkout_constraints: [], payment_constraints: [{ type: 'payment.amount_range', currency: 'THB', max: 50_000 }], title: 'before revocation' }) as { confirmation: string };
    decide((await nextRequest(x => x.title === 'Allow the AI: before revocation')).id, 'yes');
    const m = (await waitFor('action.done', d => d.id === r.confirmation, from)).result as typeof open;
    const feed = await gw.agent.trust();
    const revoked = new Promise<void>(res => { const off = feed.onChange(() => { if (feed.view.isCredentialRevoked(w.verifier.did, ucId)) { off(); res(); } }); });
    await w.verifier.revoke(gw.agent.credentialState()!.credential!.id, 'passport lost');
    await revoked;
    const res = await attempt(1_000, 'after revocation', m);
    expect(res.out.error).toBe('invalid_credential');
    expect(res.out.error_description).toContain('revoked');
  });
});
