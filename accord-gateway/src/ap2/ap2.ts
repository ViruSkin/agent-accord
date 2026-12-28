// AP2 in the gateway (ADR 0033): the person's page is the Trusted Surface, the gateway is the Credential Provider and verifies for the merchant,
// the external AI agent is the Shopping Agent. Payment is issuers' money on the Accord network (escrow), not cards.
//
// With the person (Human Present): a sphere asks for payment confirmation → the AI takes a Checkout JWT (ap2_checkout) → the person
// confirms on their page → the gateway issues closed mandates signed in the person's name, and receipts.
// Without the person (Human Not Present): the person signs open mandates with constraints in advance (ap2_request_mandates) →
// the AI closes them with its key for a specific payment (ap2_pay) → the gateway checks the chain and the constraints and pays by itself.
//
// AP2 signatures (ES256) are classical. So the gateway accepts a mandate's root only if it issued it itself and it has not been revoked:
// forging the root's signature gains nothing. Everything that goes to the network is still signed with the person's hybrid key.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { verifyUserCredential, verifyHybridJws, b64uJson, readJson, writeJson, VCT_USER, type Json, type Did, type TrustView } from 'accord-core';
import type { DelegationRequest, DelegateData } from './surface.ts';
import type { Gateway } from '../gateway.ts';
import type { Tool } from '../tools.ts';
import { generateEcKey, signJws, peekJwt, verifySd, issueSd, parseChain, chainString, sdHash, sdString, unb64u, sha256b64u, leafReference, checkEcJwk, type EcKeyPair, type EcJwk, type SdToken } from './jose.ts';
import { VCT, INSTRUMENT_TYPE, Ap2Error, checkoutOf, checkCheckout, checkPayment, checkConstraints, reusable, describeOpen,
  type PaymentRequest, type PaymentInstrument, type OpenCheckoutMandate, type OpenPaymentMandate, type ClosedCheckoutMandate, type ClosedPaymentMandate, type MandateUsage, type Checkout } from './mandates.ts';

/** The gateway's payment method. The amount and currency are in the payment itself; the money is with issuers on the Accord network. */
export const INSTRUMENT: PaymentInstrument = { id: 'accord', type: INSTRUMENT_TYPE, description: 'issuers\' money on the Accord network (escrow)' };
/** The longest term of an open mandate: AP2 advises setting exp as short as possible. */
export const MAX_OPEN_HOURS = 24 * 30;
const SKEW_S = 300;

interface Issued {
  kind: 'checkout' | 'payment'; pair: string; issued_at: string; exp: number; revoked_at: string | null; consumed: boolean;
  usage: MandateUsage; summary: string[]; title: string;
  /** Signed by the person's device under its user credential (ADR 0069), not by the gateway. */
  device?: true;
}
/** The person's device (Trusted Surface) and its credential from the verifier. */
export interface Device { did: Did; credential: string; id: string; enrolled_at: string }
interface State { issued: Record<string, Issued>; device?: Device }
/** A delegation request waiting for the device's signature. */
interface Delegation { req: DelegationRequest; kind: 'open' | 'closed'; confirmation: string; mandates: Record<string, unknown>[] }
interface Prepared { checkout: Checkout; checkout_jwt: string; checkout_hash: string; nonce: string; payment: PaymentRequest }
/** A reservation under a mandate until the payment's outcome: returned if the payment fails. */
interface Reserved { payment: string; checkout: string; amount: number; consumed: boolean; checkoutTokens: SdToken[]; paymentTokens: SdToken[] }

const now = () => Math.floor(Date.now() / 1000);

export class Ap2 {
  private key: EcKeyPair | null = null;
  private prepared = new Map<string, Prepared>();
  private reserved = new Map<string, Reserved>();
  private delegations = new Map<string, Delegation>();
  private deviceResults = new Map<string, Json>();
  private surfaceListeners = new Set<(r: DelegationRequest) => void>();
  constructor(private gw: Gateway) {}

  private paths() { return { key: join(this.gw.dir, 'ap2-key.json'), state: join(this.gw.dir, 'ap2.json') }; }
  private state(): State { return readJson<State>(this.paths().state, { issued: {} }); }
  private save(s: State) { writeJson(this.paths().state, s); }

  /** The gateway's ES256 key for AP2 mandates and receipts. For AP2 only: the person's network keys are different (hybrid). */
  async signingKey(): Promise<EcKeyPair> {
    if (this.key) return this.key;
    const p = this.paths().key;
    if (existsSync(p)) this.key = readJson<EcKeyPair | null>(p, null)!;
    else { this.key = await generateEcKey('ap2-' + sha256b64u(this.gw.did).slice(0, 12)); writeJson(p, this.key); }
    return this.key;
  }
  async publicJwk(): Promise<EcJwk> { return (await this.signingKey()).publicJwk; }

  private async receipt(claims: Record<string, unknown>): Promise<string> {
    const k = await this.signingKey();
    return signJws({ typ: 'JWT', kid: k.kid }, { iss: this.gw.did, iat: now(), ...claims }, k);
  }

  /** The Checkout JWT for the payment awaiting confirmation id: signed by the gateway, bound to a nonce. One per confirmation. */
  checkout(id: string): Promise<Prepared> {
    // one preparation per confirmation: the device and the AI may ask for it at the same time
    let p = this.preparing.get(id);
    if (!p) { p = this.prepare(id); this.preparing.set(id, p); p.catch(() => this.preparing.delete(id)); }
    return p;
  }
  private preparing = new Map<string, Promise<Prepared>>();

  private async prepare(id: string): Promise<Prepared> {
    const have = this.prepared.get(id);
    if (have) return have;
    const c = this.gw.confirmation(id);
    if (!c) throw new Error('no such confirmation');
    if (!c.payment) throw new Ap2Error('mandates_not_supported', 'this action is not a payment');
    if (c.status !== 'pending') throw new Error('the confirmation has already been decided');
    const checkout = checkoutOf(id, c.payment);
    const k = await this.signingKey();
    const checkout_jwt = await signJws({ typ: 'JWT', kid: k.kid }, { iss: this.gw.did, iat: now(), ...checkout }, k);
    const p = { checkout, checkout_jwt, checkout_hash: sha256b64u(checkout_jwt), nonce: crypto.randomUUID(), payment: c.payment };
    this.prepared.set(id, p);
    return p;
  }

  // ---------- the person's device: mandates from the user credential (spec 14, ADR 0069) ----------

  private async view(): Promise<TrustView> { return (await this.gw.agent.trust()).view; }

  /** The person's connected device, or null. */
  device(): Device | null { return this.state().device ?? null; }

  /**
   * Connect a device: the gateway asks the verifier that issued the person's passport for a credential for the device's key and
   * gives it to the device. From then on the device signs mandates, and payments are confirmed only on it.
   */
  async enrollDevice(device: Did): Promise<string> {
    const sd = await this.gw.agent.requestUserCredential(device);
    const v = verifyUserCredential(sd, await this.view());
    if (!v.ok) throw new Error(`the credential does not verify: ${v.errors.join('; ')}`);
    const s = this.state();
    const at = new Date().toISOString();
    s.device = { did: device, credential: sd, id: v.info.id, enrolled_at: at };
    // with a device, only the device confirms a payment: open mandates signed earlier by the gateway are no longer valid —
    // otherwise the AI could pay with them bypassing the device (spec 14 §Mandates from a user credential)
    for (const r of Object.values(s.issued)) if (!r.device) r.revoked_at ??= at;
    this.save(s);
    this.gw.push('ap2.device', { device, enrolled: true });
    return sd;
  }

  /** Disconnect the device (lost, replaced): mandates it signed are no longer accepted, effective immediately. */
  unenrollDevice(): void {
    const s = this.state();
    if (!s.device) return;
    const did = s.device.did;
    delete s.device;
    const at = new Date().toISOString();
    for (const r of Object.values(s.issued)) if (r.device) r.revoked_at ??= at;
    this.save(s);
    this.gw.push('ap2.device', { device: did, enrolled: false });
  }

  /** Requests waiting for the device (for the device's subscription: these first, then new ones as they appear). */
  pendingDelegations(): DelegationRequest[] {
    return [...this.delegations.values()].filter(d => this.gw.confirmation(d.confirmation)?.status === 'pending').map(d => d.req);
  }
  onDelegation(fn: (r: DelegationRequest) => void): () => void { this.surfaceListeners.add(fn); return () => { this.surfaceListeners.delete(fn); }; }

  /** A delegation request to the device: transaction_data of type delegate (OpenID4VP, Delegate SD-JWT §7.1). */
  private delegate(kind: Delegation['kind'], confirmation: string, mandates: Record<string, unknown>[], title: string, summary: string[]): DelegationRequest {
    const data: DelegateData = { type: 'delegate', format: kind === 'open' ? 'dSD-JWT+KB' : 'dSD-JWT', credential_ids: ['accord_user'], transaction_data_hashes_alg: ['sha-256'], delegate_payload: mandates };
    const req: DelegationRequest = {
      id: sha256b64u(crypto.randomUUID()).slice(0, 16), response_type: 'vp_token', client_id: this.gw.did, nonce: crypto.randomUUID(),
      dcql_query: { credentials: [{ id: 'accord_user', format: 'dc+sd-jwt', meta: { vct_values: [VCT_USER] } }] },
      transaction_data: [b64uJson(data)], title, summary,
    };
    this.delegations.set(req.id, { req, kind, confirmation, mandates });
    for (const fn of this.surfaceListeners) { try { fn(req); } catch { /* */ } }
    return req;
  }

  /**
   * A payment awaits confirmation and a device is connected (Human Present): closed mandates go to the device to be signed. Its signature
   * is the person's confirmation.
   */
  async askDevice(id: string): Promise<DelegationRequest> {
    const p = await this.checkout(id);
    const ck: ClosedCheckoutMandate = { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash };
    const pm: ClosedPaymentMandate = { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: INSTRUMENT };
    const c = this.gw.confirmation(id)!;
    const summary = [`payee: ${this.gw.who(p.payment.payee.id as Did, p.payment.payee.name)}`, `amount: ${p.payment.amount.amount} (${p.payment.amount.currency}, in minor units)`, ...p.payment.items.map(i => `${i.title} × ${i.quantity}`)];
    return this.delegate('closed', id, [ck as unknown as Record<string, unknown>, pm as unknown as Record<string, unknown>], c.title, summary);
  }

  /**
   * The device's answer to a request: a vp_token (the credential ~~ the device's link with mandates) or a refusal. Everything is checked:
   * the credential, the device signature, the nonce, the transaction_data hash, and that the mandates are exactly those in the request.
   */
  async answerDelegation(from: Did, id: string, vp: string | null): Promise<void> {
    const d = this.delegations.get(id);
    if (!d) throw new Error('no such request');
    if (this.device()?.did !== from) throw new Error('the answer is not from the connected device');
    if (this.gw.confirmation(d.confirmation)?.status !== 'pending') { this.delegations.delete(id); throw new Error('the request has already been decided'); }
    if (vp === null) { this.delegations.delete(id); void this.gw.decide(d.confirmation, false, 'device').catch(() => {}); return; }
    let tokens: SdToken[];
    try { tokens = parseChain(vp); } catch (e) { throw new Ap2Error('invalid_credential', (e as Error).message); }
    if (tokens.length !== 2) throw new Ap2Error('invalid_credential', 'expected: credential ~~ device link');
    const [cred, link] = tokens as [SdToken, SdToken];
    const v = await this.verifyDeviceLink(cred, link, d.kind === 'open' ? 'kb+sd-jwt+kb' : 'kb+sd-jwt');
    if (v.payload.nonce !== d.req.nonce) throw new Ap2Error('invalid_credential', 'the nonce does not belong to this request');
    const th = v.payload.transaction_data_hashes;
    if (!Array.isArray(th) || th.length !== 1 || th[0] !== sha256b64u(d.req.transaction_data[0]!)) throw new Ap2Error('invalid_credential', 'the wrong transaction_data was signed');
    if (v.digests.length !== d.mandates.length || v.mandates.length !== d.mandates.length
      || v.mandates.some((m, i) => m.digest !== v.digests[i] || JSON.stringify(m.mandate) !== JSON.stringify(d.mandates[i]))) throw new Ap2Error('invalid_mandate', 'the signed mandates are not those in the request');
    if (this.gw.confirmation(d.confirmation)?.status !== 'pending') throw new Error('the request has already been decided');
    this.delegations.delete(id);
    const one = (i: number): SdToken[] => [cred, { jwt: link.jwt, disclosures: [link.disclosures[i]!] }];
    if (d.kind === 'open') {
      const [cRef, pRef] = v.mandates.map(m => m.digest) as [string, string];
      const exp = Number(d.mandates[1]!.exp);
      const s = this.state();
      const summary = d.req.summary, title = d.req.title;
      const rec = (kind: Issued['kind'], pair: string): Issued => ({ kind, pair, issued_at: new Date().toISOString(), exp, revoked_at: null, consumed: false, usage: { total_amount: 0, total_uses: 0 }, summary, title, device: true });
      s.issued[cRef] = rec('checkout', pRef); s.issued[pRef] = rec('payment', cRef);
      this.save(s);
      this.deviceResults.set(d.confirmation, { checkout_mandate: chainString(one(0)), payment_mandate: chainString(one(1)), expires_at: new Date(exp * 1000).toISOString(), signed_by: 'device',
        next: 'Keep the mandates: the person\'s device signed them under its user credential. To pay: ap2_checkout, then close both mandates with your key (aud — the gateway\'s did, nonce — from ap2_checkout) and call ap2_pay.' } as unknown as Json);
    } else {
      const ct = one(0), pt = one(1);
      this.reserved.set(d.confirmation, { payment: '', checkout: '', amount: 0, consumed: false, checkoutTokens: ct, paymentTokens: pt });
      this.gw.push('ap2.mandates', { confirmation: d.confirmation, signed_by: 'device', checkout_mandate: chainString(ct), payment_mandate: chainString(pt),
        checkout_receipt: await this.receipt({ status: 'Success', reference: leafReference(ct), order_id: d.confirmation }) }, d.confirmation);
    }
    // the decision does not wait for execution: the status changes immediately, the outcome arrives as an event
    void this.gw.decide(d.confirmation, true, 'device').catch(() => {});
  }

  /** The AI asks for open mandates: the gateway checks that it will be able to verify them, and asks the person. */
  requestOpen(input: { agent_key: unknown; checkout_constraints: unknown; payment_constraints: unknown; ttl_hours?: number; title?: string }): Json {
    const jwk = checkEcJwk(input.agent_key);
    const cc = checkConstraints('checkout', input.checkout_constraints ?? []);
    const pc = checkConstraints('payment', input.payment_constraints);
    if (!pc.some(c => c.type === 'payment.amount_range')) throw new Ap2Error('invalid_mandate', 'a payment cap payment.amount_range is required');
    const ttl = Math.min(Math.max(Number(input.ttl_hours ?? 24), 1), MAX_OPEN_HOURS);
    const iat = now(), exp = iat + Math.round(ttl * 3600);
    const co: OpenCheckoutMandate = { vct: VCT.checkoutOpen, constraints: cc, cnf: { jwk }, iat, exp };
    const po0: OpenPaymentMandate = { vct: VCT.paymentOpen, constraints: pc, cnf: { jwk }, iat, exp, payment_instrument: INSTRUMENT };
    const summary = [...describeOpen(co, po0, m => this.gw.who(m.id as Did, m.name)), ...(cc.some(c => c.type === 'checkout.allowed_merchants') ? [] : ['from any merchant']), `valid until ${new Date(exp * 1000).toISOString()}`];
    const title = input.title ? String(input.title).slice(0, 120) : 'Purchases without your confirmation';
    if (this.device()) {
      // the person's device signs the mandates under its user credential; the gateway only passes them on and verifies
      let id = '';
      const c = this.gw.requestConfirmation(`Allow the AI: ${title}`, { ap2_open_mandate: summary, sign_on: 'device' } as unknown as Json, async () => {
        const r = this.deviceResults.get(id);
        this.deviceResults.delete(id);
        if (!r) throw new Error('no device signature');
        return r;
      }, undefined, undefined, { device: true });
      id = c.id;
      this.delegate('open', c.id, [co as unknown as Record<string, unknown>, po0 as unknown as Record<string, unknown>], `Allow the AI: ${title}`, summary);
      return { confirmation: c.id, status: 'waiting for a signature on the person\'s device', summary: summary as unknown as Json,
        next: 'The person signs on their device. Then call accord_next_event: action.done with the mandates.' } as unknown as Json;
    }
    const c = this.gw.requestConfirmation(`Allow the AI: ${title}`, { ap2_open_mandate: summary } as unknown as Json, async () => {
      const k = await this.signingKey();
      const root = { iss: this.gw.did, iat };
      const cTok = await issueSd({ typ: 'dc+sd-jwt', claims: root, mandate: co as unknown as Record<string, unknown>, key: k });
      const cRef = sha256b64u(cTok.jwt);
      // the payment is bound to its own checkout mandate: it cannot be presented for another order (payment.reference)
      const po: OpenPaymentMandate = { ...po0, constraints: [...pc, { type: 'payment.reference', conditional_transaction_id: cRef }] };
      const pTok = await issueSd({ typ: 'dc+sd-jwt', claims: root, mandate: po as unknown as Record<string, unknown>, key: k });
      const pRef = sha256b64u(pTok.jwt);
      const s = this.state();
      const rec = (kind: Issued['kind'], pair: string): Issued => ({ kind, pair, issued_at: new Date().toISOString(), exp, revoked_at: null, consumed: false, usage: { total_amount: 0, total_uses: 0 }, summary, title });
      s.issued[cRef] = rec('checkout', pRef); s.issued[pRef] = rec('payment', cRef);
      this.save(s);
      return { checkout_mandate: chainString([cTok]), payment_mandate: chainString([pTok]), expires_at: new Date(exp * 1000).toISOString(),
        next: 'Keep the mandates. To pay: ap2_checkout with the payment\'s confirmation number, then close both mandates with your key (aud — the gateway\'s did, nonce — from ap2_checkout) and call ap2_pay.' } as unknown as Json;
    });
    return { confirmation: c.id, status: 'waiting for the person\'s confirmation', summary: summary as unknown as Json,
      next: 'The person confirms on their page. Then call accord_next_event: action.done with the mandates.' } as unknown as Json;
  }

  /**
   * The link of the person's device on top of the user credential (ADR 0069): the credential is valid and issued to the connected device,
   * the KB-SD-JWT is signed with the key from its cnf and bound to the credential (sd_hash) and to this gateway (aud). Returns
   * the disclosed mandates with their digests, in the order in which they are disclosed.
   */
  private async verifyDeviceLink(cred: SdToken, link: SdToken, typ: 'kb+sd-jwt' | 'kb+sd-jwt+kb') {
    const st = this.state().device;
    if (!st) throw new Ap2Error('invalid_credential', 'the person\'s device is not connected');
    const uc = verifyUserCredential(sdString(cred), await this.view());
    if (!uc.ok) throw new Ap2Error('invalid_credential', `user credential: ${uc.errors.join('; ')}`);
    if (uc.info.id !== st.id) throw new Ap2Error('invalid_credential', 'the credential is not that of the connected device');
    if (uc.info.subject !== null && uc.info.subject !== this.gw.did) throw new Ap2Error('invalid_credential', 'the credential belongs to another person');
    let h: ReturnType<typeof verifyHybridJws>;
    try { h = verifyHybridJws(link.jwt, uc.info.device); } catch (e) { throw new Ap2Error('invalid_credential', `device signature: ${(e as Error).message}`); }
    const p = h.payload;
    if (h.header.typ !== typ) throw new Ap2Error('invalid_credential', `the device link is not ${typ}`);
    if (p.sd_hash !== sdHash(cred)) throw new Ap2Error('invalid_credential', 'the device link is not bound to the credential (sd_hash)');
    if (p.aud !== this.gw.did) throw new Ap2Error('invalid_credential', 'aud of the device link is not this gateway');
    if (p._sd_alg !== 'sha-256') throw new Ap2Error('invalid_credential', '_sd_alg must be sha-256');
    const dp = p.delegate_payload;
    if (!Array.isArray(dp) || !dp.length || !dp.every(x => typeof (x as Record<string, unknown> | null)?.['...'] === 'string')) throw new Ap2Error('invalid_credential', 'delegate_payload does not hold mandate digests');
    const digests = dp.map(x => (x as Record<string, string>)['...']!);
    const seen = new Set<string>();
    const mandates = link.disclosures.map(d => {
      const digest = sha256b64u(d);
      if (!digests.includes(digest) || seen.has(digest)) throw new Ap2Error('invalid_credential', 'the disclosure is not from the device link or is a duplicate');
      seen.add(digest);
      const arr = JSON.parse(new TextDecoder().decode(unb64u(d))) as unknown;
      if (!Array.isArray(arr) || arr.length !== 2 || typeof arr[0] !== 'string' || !arr[1] || typeof arr[1] !== 'object' || Array.isArray(arr[1])) throw new Ap2Error('invalid_credential', 'the mandate disclosure is not [salt, object]');
      return { digest, mandate: arr[1] as Record<string, unknown> };
    });
    return { payload: p, digests, mandates };
  }

  /**
   * Verify the chain down to the agent's closed mandate. There are two kinds of root:
   * - the gateway's open mandate ~~ the agent's closed mandate (the gateway's signature, ADR 0033);
   * - the user credential ~~ an open mandate signed by the device ~~ the agent's closed mandate (ADR 0069).
   */
  private async verifyChain(chain: string, kind: 'checkout' | 'payment', p: Prepared) {
    let tokens: SdToken[];
    try { tokens = parseChain(chain); } catch (e) { throw new Ap2Error('invalid_credential', (e as Error).message); }
    let ref: string, rec: Issued | undefined, open: Record<string, unknown>, last: SdToken, hop: SdToken;
    const t = now();
    if (tokens.length === 3) {
      const [cred, link, h] = tokens as [SdToken, SdToken, SdToken];
      if (link.disclosures.length !== 1) throw new Ap2Error('invalid_credential', 'the device link must present exactly one mandate');
      const v = await this.verifyDeviceLink(cred, link, 'kb+sd-jwt+kb');
      ref = v.mandates[0]!.digest; open = v.mandates[0]!.mandate; last = link; hop = h;
      rec = this.state().issued[ref];
      if (!rec?.device || rec.kind !== kind) throw new Ap2Error('invalid_credential', 'this gateway did not accept such a mandate from the device');
    } else if (tokens.length === 2) {
      const [root, h] = tokens as [SdToken, SdToken];
      ref = sha256b64u(root.jwt); last = root; hop = h;
      rec = this.state().issued[ref];
      // the root must be one issued by this gateway: we do not trust a classical signature alone (ADR 0033)
      if (!rec || rec.device || rec.kind !== kind) throw new Ap2Error('invalid_credential', 'this gateway did not issue such a mandate');
      const r = await verifySd(root, await this.publicJwk()).catch(e => { throw new Ap2Error('invalid_credential', `root: ${(e as Error).message}`); });
      open = r.mandate;
    } else throw new Ap2Error('invalid_credential', 'expected a chain: open mandate ~~ the agent\'s closed mandate (the root is the gateway or the user credential)');
    if (rec.revoked_at) throw new Ap2Error('invalid_credential', 'the mandate has been revoked by the person');
    if (rec.consumed) throw new Ap2Error('invalid_mandate', 'the mandate has already been used');
    if (t > rec.exp + SKEW_S) throw new Ap2Error('invalid_credential', 'the mandate has expired');
    if (open.vct !== (kind === 'checkout' ? VCT.checkoutOpen : VCT.paymentOpen)) throw new Ap2Error('invalid_credential', `the root is not ${kind === 'checkout' ? VCT.checkoutOpen : VCT.paymentOpen}`);
    const cnf = (open.cnf as { jwk?: unknown } | undefined)?.jwk;
    if (peekJwt(hop.jwt).header.typ !== 'kb+sd-jwt') throw new Ap2Error('invalid_credential', 'the closed mandate is not kb+sd-jwt');
    const h = await verifySd(hop, checkEcJwk(cnf)).catch(e => { throw new Ap2Error('invalid_credential', `closed mandate: ${(e as Error).message}`); });
    if (h.payload.sd_hash !== sdHash(last)) throw new Ap2Error('invalid_credential', 'the closed mandate is not bound to the open one (sd_hash)');
    if ('issuer_jwt_hash' in h.payload) throw new Ap2Error('invalid_credential', 'sd_hash is expected, not issuer_jwt_hash');
    if (h.payload.aud !== this.gw.did) throw new Ap2Error('invalid_credential', 'aud is not this gateway');
    if (h.payload.nonce !== p.nonce) throw new Ap2Error('invalid_credential', 'the nonce does not belong to this payment');
    const iat = h.payload.iat;
    if (!Number.isSafeInteger(iat) || (iat as number) > t + SKEW_S) throw new Ap2Error('invalid_credential', 'iat of the closed mandate is invalid');
    const closed = h.mandate;
    if ('cnf' in closed) throw new Ap2Error('invalid_mandate', 'a closed mandate must not carry cnf');
    if (closed.vct !== (kind === 'checkout' ? VCT.checkout : VCT.payment)) throw new Ap2Error('invalid_mandate', `the closed mandate is not ${kind === 'checkout' ? VCT.checkout : VCT.payment}`);
    if (typeof closed.exp === 'number' && t > closed.exp + SKEW_S) throw new Ap2Error('invalid_mandate', 'the closed mandate has expired');
    // fields set in the open mandate do not change in the closed one (AP2 §Verification and Processing Rules, item 2)
    for (const f of ['payee', 'payment_amount', 'payment_instrument', 'execution_date'] as const)
      if (f in open && JSON.stringify(open[f]) !== JSON.stringify(closed[f])) throw new Ap2Error('invalid_mandate', `${f} was changed relative to the open mandate`);
    return { tokens, ref, rec, open, closed };
  }

  /**
   * The payment number from the checkout chain: the nonce of the agent's closed mandate was issued by the gateway for one payment (ap2_checkout). Only
   * a lookup — pay verifies the signature and everything else. For AP2 over A2A, where the message has no payment number.
   */
  confirmationFor(checkoutChain: string): string | null {
    let nonce: unknown;
    try { nonce = peekJwt(parseChain(checkoutChain).at(-1)!.jwt).payload.nonce; } catch { return null; }
    if (typeof nonce !== 'string') return null;
    for (const [id, p] of this.prepared) if (p.nonce === nonce) return id;
    return null;
  }

  /**
   * Payment by mandates without the person: verify both chains and the constraints, reserve the use of the mandate and
   * perform the action. The checkout receipt is immediate; the payment receipt arrives as an ap2.payment_receipt event.
   */
  pay(id: string, checkoutChain: string, paymentChain: string): Promise<Json> {
    // one at a time: checking and reserving a mandate must not interleave with another payment under the same mandate
    const r = this.lock.then(() => this.payNow(id, checkoutChain, paymentChain));
    this.lock = r.then(() => {}, () => {});
    return r;
  }
  private lock: Promise<void> = Promise.resolve();

  private async payNow(id: string, checkoutChain: string, paymentChain: string): Promise<Json> {
    const p = this.prepared.get(id)!;
    let cc: Awaited<ReturnType<Ap2['verifyChain']>>, pp: typeof cc;
    try {
      // a refusal is always receipts (14, rule 6), including when the payment was not prepared
      if (!p) throw new Ap2Error('invalid_mandate', 'call ap2_checkout first: the payment has no Checkout JWT and nonce');
      cc = await this.verifyChain(checkoutChain, 'checkout', p);
      pp = await this.verifyChain(paymentChain, 'payment', p);
      if (cc.rec.pair !== pp.ref) throw new Ap2Error('invalid_mandate', 'the checkout and payment mandates were not issued together');
      const ck = cc.closed as unknown as ClosedCheckoutMandate, pm = pp.closed as unknown as ClosedPaymentMandate;
      if (ck.checkout_jwt !== p.checkout_jwt || ck.checkout_hash !== p.checkout_hash) throw new Ap2Error('invalid_mandate', 'the closed mandate is for another order');
      const cv = checkCheckout(cc.open as unknown as OpenCheckoutMandate, p.checkout);
      if (cv.length) throw new Ap2Error('unresolved_constraint', cv.join('; '));
      if (pm.transaction_id !== p.checkout_hash) throw new Ap2Error('invalid_mandate', 'transaction_id is not the hash of this order');
      if (!pm.payee || pm.payee.id !== p.payment.payee.id) throw new Ap2Error('invalid_mandate', 'the payee is not the one this payment is for');
      if (!pm.payment_amount || pm.payment_amount.amount !== p.payment.amount.amount || pm.payment_amount.currency !== p.payment.amount.currency) throw new Ap2Error('invalid_mandate', 'the amount is not that of the payment');
      if (pm.payment_instrument?.id !== INSTRUMENT.id || pm.payment_instrument.type !== INSTRUMENT.type) throw new Ap2Error('invalid_mandate', `the payment method must be ${INSTRUMENT.type}`);
      const pv = checkPayment(pp.open as unknown as OpenPaymentMandate, pm, pp.rec.usage, cc.ref);
      if (pv.length) throw new Ap2Error('unresolved_constraint', pv.join('; '));
      if (this.gw.confirmation(id)?.status !== 'pending') throw new Ap2Error('invalid_mandate', 'the payment has already been decided');
    } catch (e) {
      const err = e instanceof Ap2Error ? e : new Ap2Error('invalid_credential', (e as Error).message);
      // a refusal is a receipt with an error: with it the agent can present another mandate (AP2 §Autonomous)
      const fail = { status: 'Error', error: err.code, error_description: err.message };
      let cref: string | null = null, pref: string | null = null;
      try { cref = leafReference(parseChain(checkoutChain)); } catch { /* */ }
      try { pref = leafReference(parseChain(paymentChain)); } catch { /* */ }
      return { status: 'rejected', error: err.code, error_description: err.message,
        checkout_receipt: await this.receipt({ ...fail, reference: cref }), payment_receipt: await this.receipt({ ...fail, reference: pref, payment_id: id }) } as unknown as Json;
    }
    // reservation: recorded before execution so that two payments cannot go through under one mandate at the same time
    const s = this.state();
    const pr = s.issued[pp.ref]!, cr = s.issued[cc.ref]!;
    const once = !reusable(pp.open as unknown as OpenPaymentMandate);
    pr.usage = { total_amount: pr.usage.total_amount + p.payment.amount.amount, total_uses: pr.usage.total_uses + 1, last_at: pr.usage.last_at ?? null, in_flight: { ...pr.usage.in_flight, [id]: new Date().toISOString() } };
    if (once) { pr.consumed = true; cr.consumed = true; }
    this.save(s);
    this.reserved.set(id, { payment: pp.ref, checkout: cc.ref, amount: p.payment.amount.amount, consumed: once, checkoutTokens: cc.tokens, paymentTokens: pp.tokens });
    // the decision is immediate, with no await between checking the status and changing it: the person cannot decide the same confirmation in between
    void this.gw.decide(id, true, 'mandate').catch(e => this.settled(id, false, (e as Error).message));
    const checkout_receipt = await this.receipt({ status: 'Success', reference: leafReference(cc.tokens), order_id: id });
    return { status: 'accepted', checkout_receipt, next: 'The payment is in progress. The payment receipt will arrive as an ap2.payment_receipt event (accord_next_event).' } as unknown as Json;
  }

  /** The person confirmed the payment themselves (Human Present): closed mandates in their name are evidence for a dispute. */
  async humanConfirmed(id: string): Promise<void> {
    const p = this.prepared.get(id);
    if (!p) return;   // the AI did not ask for a Checkout JWT — AP2 was not part of this payment
    const k = await this.signingKey();
    const root = { iss: this.gw.did, iat: now() };
    const ck: ClosedCheckoutMandate = { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash };
    const pm: ClosedPaymentMandate = { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: INSTRUMENT };
    const cTok = await issueSd({ typ: 'dc+sd-jwt', claims: root, mandate: ck as unknown as Record<string, unknown>, key: k });
    const pTok = await issueSd({ typ: 'dc+sd-jwt', claims: root, mandate: pm as unknown as Record<string, unknown>, key: k });
    this.reserved.set(id, { payment: '', checkout: '', amount: 0, consumed: false, checkoutTokens: [cTok], paymentTokens: [pTok] });
    this.gw.push('ap2.mandates', { confirmation: id, checkout_mandate: chainString([cTok]), payment_mandate: chainString([pTok]),
      checkout_receipt: await this.receipt({ status: 'Success', reference: leafReference([cTok]), order_id: id }) }, id);
  }

  /** The payment's outcome: a payment receipt; if it failed, the reservation under the mandate is released. */
  async settled(id: string, ok: boolean, error?: string): Promise<void> {
    const r = this.reserved.get(id);
    if (!r) return;
    this.reserved.delete(id);
    if (r.payment) {
      const s = this.state(), pr = s.issued[r.payment], cr = s.issued[r.checkout];
      if (pr) {
        const { [id]: at, ...in_flight } = pr.usage.in_flight ?? {}, u = pr.usage;
        // only this payment is released; others under the same mandate may still be in progress
        pr.usage = ok ? { ...u, in_flight, last_at: at && (!u.last_at || at > u.last_at) ? at : u.last_at ?? null }
          : { ...u, in_flight, total_amount: u.total_amount - r.amount, total_uses: u.total_uses - 1 };
        if (!ok && r.consumed) pr.consumed = false;
      }
      if (cr && !ok && r.consumed) cr.consumed = false;
      this.save(s);
    }
    const receipt = await this.receipt({ status: ok ? 'Success' : 'Error', reference: leafReference(r.paymentTokens), payment_id: id,
      ...(ok ? {} : { error: 'invalid_mandate', error_description: error ?? 'the payment was not executed' }) });
    this.gw.push('ap2.payment_receipt', { confirmation: id, status: ok ? 'Success' : 'Error', receipt }, id);
  }

  /** The confirmation is forgotten by the gateway: what was prepared for it is not needed either. */
  forget(id: string): void {
    this.prepared.delete(id); this.preparing.delete(id); this.deviceResults.delete(id);
    for (const [k, d] of this.delegations) if (d.confirmation === id) this.delegations.delete(k);
  }

  /** Active open mandates (for the person's page). */
  active(): ({ ref: string } & Issued)[] {
    const t = now();
    return Object.entries(this.state().issued).filter(([, r]) => r.kind === 'payment' && !r.revoked_at && !r.consumed && r.exp > t).map(([ref, r]) => ({ ref, ...r }));
  }

  /** Revoke a pair of mandates: no more payments under them. Effective immediately. */
  revoke(ref: string): void {
    const s = this.state(), r = s.issued[ref];
    if (!r) throw new Error('no such mandate');
    const at = new Date().toISOString();
    r.revoked_at ??= at;
    const pair = s.issued[r.pair];
    if (pair) pair.revoked_at ??= at;
    this.save(s);
    this.gw.push('ap2.revoked', { mandate: ref });
  }
}

const jwkSchema = z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string(), y: z.string() }).passthrough();

/** AP2 tools for the AI agent — general, with no knowledge of spheres. */
export function ap2Tools(gw: Gateway): Tool[] {
  const run = async (f: () => Promise<Json> | Json): Promise<Json> => {
    try { return await f(); }
    catch (e) { if (e instanceof Ap2Error) return { error: e.code, error_description: e.message }; throw e; }
  };
  return [{
    name: 'ap2_info', title: 'AP2: how to pay by mandates',
    description: 'Agent Payments Protocol (AP2 v0.2): the gateway\'s did (aud for closed mandates), its ES256 key, the payment method, the constraints the gateway checks. Call this if your platform pays through AP2.',
    input: z.object({}),
    async run() {
      const dev = gw.ap2.device();
      return { version: '0.2', aud: gw.did, issuer_key: await gw.ap2.publicJwk(), payment_instrument: INSTRUMENT,
        mandate_root: dev ? 'the user credential (User Credential): the person\'s device signs the mandates, the chain is "credential ~~ device mandate ~~ your closing"' : 'the gateway (Trusted Agent Provider)',
        checkout_constraints: ['checkout.allowed_merchants', 'checkout.line_items'],
        payment_constraints: ['payment.amount_range', 'payment.budget', 'payment.allowed_payees', 'payment.allowed_payment_instruments', 'payment.agent_recurrence', 'payment.execution_date'],
        roles: { shopping_agent: 'you', trusted_surface: dev ? 'the person\'s device' : 'the person\'s page in the gateway', credential_provider: 'the gateway', merchant_verification: 'the gateway (on the merchant\'s behalf)', payment: 'escrow on the Accord network' },
        flows: { human_present: 'a sphere action → ap2_checkout → the person confirms → an ap2.mandates event', human_not_present: 'ap2_request_mandates → the person confirms → for each payment: ap2_checkout, close both mandates with your key, ap2_pay' } } as unknown as Json;
    },
  }, {
    name: 'ap2_checkout', title: 'AP2: Checkout JWT for a payment',
    description: 'For a payment awaiting confirmation (the confirmation number from a sphere tool): a Checkout JWT signed by the gateway, its hash (checkout_hash = transaction_id) and a nonce, plus the ready contents of the closed mandates. The person can confirm it themselves, or you can pay with open mandates (ap2_pay).',
    input: z.object({ confirmation: z.string() }),
    async run(x) {
      return run(async () => {
        const p = await gw.ap2.checkout(String(x.confirmation));
        return { checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash, checkout: p.checkout, aud: gw.did, nonce: p.nonce,
          closed_checkout_mandate: { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash },
          closed_payment_mandate: { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: INSTRUMENT } } as unknown as Json;
      });
    },
  }, {
    name: 'ap2_request_mandates', title: 'AP2: request open mandates',
    description: 'The person allows payments in advance, without confirming each one, within constraints: Open Checkout Mandate (checkout.allowed_merchants: [{ id: did, name }], checkout.line_items) and Open Payment Mandate (payment.amount_range { currency, max } in minor units is required; payment.budget { currency, max } is in major units, as in AP2; payment.allowed_payees; payment.agent_recurrence — for recurring payments). agent_key is your agent\'s P-256 public key (JWK): only that key can close the mandates. The person confirms on their page; the mandates arrive in action.done.',
    input: z.object({
      agent_key: jwkSchema.describe('the agent\'s public key, JWK EC P-256'),
      checkout_constraints: z.array(z.record(z.string(), z.any())).optional(),
      payment_constraints: z.array(z.record(z.string(), z.any())).min(1),
      ttl_hours: z.number().positive().max(MAX_OPEN_HOURS).optional().describe('term in hours (24 by default; AP2 advises as short as possible)'),
      title: z.string().optional().describe('for the person: what it is for, e.g. "groceries for the week"'),
    }),
    async run(x) { return run(() => gw.ap2.requestOpen(x as never)); },
  }, {
    name: 'ap2_pay', title: 'AP2: pay by mandates',
    description: 'Pay without the person: chains "the gateway\'s open mandate ~~ the agent\'s closed mandate" for the checkout and for the payment (KB-SD-JWT, typ kb+sd-jwt, signed with the key from cnf, sd_hash of the open link, aud and nonce from ap2_checkout). The gateway checks the signatures, the binding to the order and the constraints. The answer is a checkout receipt (or receipts with an error); the payment receipt arrives as an ap2.payment_receipt event.',
    input: z.object({ confirmation: z.string(), checkout_mandate: z.string(), payment_mandate: z.string() }),
    async run(x) { return run(() => gw.ap2.pay(String(x.confirmation), String(x.checkout_mandate), String(x.payment_mandate))); },
  }];
}
