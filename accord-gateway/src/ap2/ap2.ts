// AP2 на шлюзе (ADR 0033): страница человека — Trusted Surface, шлюз — Credential Provider и проверяющий за продавца,
// внешний ИИ-агент — Shopping Agent. Оплата — деньги эмитентов в сети Accord (эскроу), не карты.
//
// С человеком (Human Present): сфера просит подтвердить оплату → ИИ берёт Checkout JWT (ap2_checkout) → человек
// подтверждает на своей странице → шлюз выпускает закрытые мандаты, подписанные от имени человека, и квитанции.
// Без человека (Human Not Present): человек заранее подписывает открытые мандаты с ограничениями (ap2_request_mandates) →
// ИИ закрывает их своим ключом под конкретную оплату (ap2_pay) → шлюз проверяет цепочку и ограничения и платит сам.
//
// Подписи AP2 (ES256) классические. Поэтому корень мандата шлюз принимает, только если сам его выдал и он не отозван:
// подделка подписи корня ничего не даёт. Всё, что уходит в сеть, подписано, как и раньше, гибридным ключом человека.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { verifyUserCredential, verifyHybridJws, b64uJson, VCT_USER, type Json, type Did, type TrustView } from 'accord-core';
import type { DelegationRequest, DelegateData } from './surface.ts';
import type { Gateway } from '../gateway.ts';
import type { Tool } from '../tools.ts';
import { generateEcKey, signJws, peekJwt, verifySd, issueSd, parseChain, chainString, sdHash, sdString, unb64u, sha256b64u, leafReference, checkEcJwk, type EcKeyPair, type EcJwk, type SdToken } from './jose.ts';
import { VCT, INSTRUMENT_TYPE, Ap2Error, checkoutOf, checkCheckout, checkPayment, checkConstraints, reusable, describeOpen,
  type PaymentRequest, type PaymentInstrument, type OpenCheckoutMandate, type OpenPaymentMandate, type ClosedCheckoutMandate, type ClosedPaymentMandate, type MandateUsage, type Checkout } from './mandates.ts';

/** Способ оплаты шлюза. Сумма и валюта — в самом платеже; деньги — у эмитентов в сети Accord. */
export const INSTRUMENT: PaymentInstrument = { id: 'accord', type: INSTRUMENT_TYPE, description: 'деньги эмитентов в сети Accord (эскроу)' };
/** Самый долгий срок открытого мандата: AP2 советает ставить exp как можно короче. */
export const MAX_OPEN_HOURS = 24 * 30;
const SKEW_S = 300;

interface Issued {
  kind: 'checkout' | 'payment'; pair: string; issued_at: string; exp: number; revoked_at: string | null; consumed: boolean;
  usage: MandateUsage; summary: string[]; title: string;
  /** Подписан устройством человека по его удостоверению (ADR 0069), а не шлюзом. */
  device?: true;
}
/** Устройство человека (Trusted Surface) и его удостоверение от верификатора. */
export interface Device { did: Did; credential: string; id: string; enrolled_at: string }
interface State { issued: Record<string, Issued>; device?: Device }
/** Запрос делегирования, который ждёт подписи устройства. */
interface Delegation { req: DelegationRequest; kind: 'open' | 'closed'; confirmation: string; mandates: Record<string, unknown>[] }
interface Prepared { checkout: Checkout; checkout_jwt: string; checkout_hash: string; nonce: string; payment: PaymentRequest }
/** Резерв по мандату до исхода оплаты: не удалась — вернуть. */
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
  private state(): State { const p = this.paths().state; return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as State : { issued: {} }; }
  private save(s: State) { writeFileSync(this.paths().state, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 }); }

  /** Ключ ES256 шлюза для мандатов и квитанций AP2. Только для AP2: ключи человека в сети — другие (гибридные). */
  async signingKey(): Promise<EcKeyPair> {
    if (this.key) return this.key;
    const p = this.paths().key;
    if (existsSync(p)) this.key = JSON.parse(readFileSync(p, 'utf8')) as EcKeyPair;
    else { this.key = await generateEcKey('ap2-' + sha256b64u(this.gw.did).slice(0, 12)); writeFileSync(p, JSON.stringify(this.key) + '\n', { mode: 0o600 }); }
    return this.key;
  }
  async publicJwk(): Promise<EcJwk> { return (await this.signingKey()).publicJwk; }

  private async receipt(claims: Record<string, unknown>): Promise<string> {
    const k = await this.signingKey();
    return signJws({ typ: 'JWT', kid: k.kid }, { iss: this.gw.did, iat: now(), ...claims }, k);
  }

  /** Checkout JWT для оплаты, которую ждёт подтверждение id: подписан шлюзом, привязан к nonce. Один на подтверждение. */
  checkout(id: string): Promise<Prepared> {
    // одна подготовка на подтверждение: устройство и ИИ могут попросить её одновременно
    let p = this.preparing.get(id);
    if (!p) { p = this.prepare(id); this.preparing.set(id, p); p.catch(() => this.preparing.delete(id)); }
    return p;
  }
  private preparing = new Map<string, Promise<Prepared>>();

  private async prepare(id: string): Promise<Prepared> {
    const have = this.prepared.get(id);
    if (have) return have;
    const c = this.gw.confirmation(id);
    if (!c) throw new Error('нет такого подтверждения');
    if (!c.payment) throw new Ap2Error('mandates_not_supported', 'это действие — не оплата');
    if (c.status !== 'pending') throw new Error('подтверждение уже решено');
    const checkout = checkoutOf(id, c.payment);
    const k = await this.signingKey();
    const checkout_jwt = await signJws({ typ: 'JWT', kid: k.kid }, { iss: this.gw.did, iat: now(), ...checkout }, k);
    const p = { checkout, checkout_jwt, checkout_hash: sha256b64u(checkout_jwt), nonce: crypto.randomUUID(), payment: c.payment };
    this.prepared.set(id, p);
    return p;
  }

  // ---------- устройство человека: мандаты от удостоверения человека (spec 14, ADR 0069) ----------

  private async view(): Promise<TrustView> { return (await this.gw.agent.trust()).view; }

  /** Подключённое устройство человека или null. */
  device(): Device | null { return this.state().device ?? null; }

  /**
   * Подключить устройство: шлюз просит у верификатора, выдавшего паспорт человека, удостоверение на ключ устройства и
   * отдаёт его устройству. Дальше мандаты подписывает устройство, а оплаты подтверждаются только на нём.
   */
  async enrollDevice(device: Did): Promise<string> {
    const sd = await this.gw.agent.requestUserCredential(device);
    const v = verifyUserCredential(sd, await this.view());
    if (!v.ok) throw new Error(`удостоверение не сходится: ${v.errors.join('; ')}`);
    const s = this.state();
    const at = new Date().toISOString();
    s.device = { did: device, credential: sd, id: v.info.id, enrolled_at: at };
    // с устройством оплату подтверждает только оно: открытые мандаты, подписанные шлюзом раньше, больше не действуют —
    // иначе ИИ платил бы по ним в обход устройства (spec 14 §Мандаты от удостоверения человека)
    for (const r of Object.values(s.issued)) if (!r.device) r.revoked_at ??= at;
    this.save(s);
    this.gw.push('ap2.device', { device, enrolled: true });
    return sd;
  }

  /** Отключить устройство (потеряно, заменено): мандаты, подписанные им, больше не принимаются — сразу. */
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

  /** Запросы, которые ждут устройства (для подписки устройства: сначала они, затем новые — по мере появления). */
  pendingDelegations(): DelegationRequest[] {
    return [...this.delegations.values()].filter(d => this.gw.confirmation(d.confirmation)?.status === 'pending').map(d => d.req);
  }
  onDelegation(fn: (r: DelegationRequest) => void): () => void { this.surfaceListeners.add(fn); return () => { this.surfaceListeners.delete(fn); }; }

  /** Запрос делегирования устройству: transaction_data типа delegate (OpenID4VP, Delegate SD-JWT §7.1). */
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
   * Оплата ждёт подтверждения, устройство подключено (Human Present): закрытые мандаты на подпись устройству. Его подпись
   * и есть подтверждение человека.
   */
  async askDevice(id: string): Promise<DelegationRequest> {
    const p = await this.checkout(id);
    const ck: ClosedCheckoutMandate = { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash };
    const pm: ClosedPaymentMandate = { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: INSTRUMENT };
    const c = this.gw.confirmation(id)!;
    const summary = [`получатель: ${p.payment.payee.name}`, `сумма: ${p.payment.amount.amount} (${p.payment.amount.currency}, в минимальных единицах)`, ...p.payment.items.map(i => `${i.title} × ${i.quantity}`)];
    return this.delegate('closed', id, [ck as unknown as Record<string, unknown>, pm as unknown as Record<string, unknown>], c.title, summary);
  }

  /**
   * Ответ устройства на запрос: vp_token (удостоверение ~~ звено устройства с мандатами) или отказ. Проверяется всё:
   * удостоверение, подпись устройства, nonce, хеш transaction_data, мандаты — ровно те, что в запросе.
   */
  async answerDelegation(from: Did, id: string, vp: string | null): Promise<void> {
    const d = this.delegations.get(id);
    if (!d) throw new Error('нет такого запроса');
    if (this.device()?.did !== from) throw new Error('ответ не от подключённого устройства');
    if (this.gw.confirmation(d.confirmation)?.status !== 'pending') { this.delegations.delete(id); throw new Error('запрос уже решён'); }
    if (vp === null) { this.delegations.delete(id); void this.gw.decide(d.confirmation, false, 'device').catch(() => {}); return; }
    let tokens: SdToken[];
    try { tokens = parseChain(vp); } catch (e) { throw new Ap2Error('invalid_credential', (e as Error).message); }
    if (tokens.length !== 2) throw new Ap2Error('invalid_credential', 'ожидается: удостоверение ~~ звено устройства');
    const [cred, link] = tokens as [SdToken, SdToken];
    const v = await this.verifyDeviceLink(cred, link, d.kind === 'open' ? 'kb+sd-jwt+kb' : 'kb+sd-jwt');
    if (v.payload.nonce !== d.req.nonce) throw new Ap2Error('invalid_credential', 'nonce не от этого запроса');
    const th = v.payload.transaction_data_hashes;
    if (!Array.isArray(th) || th.length !== 1 || th[0] !== sha256b64u(d.req.transaction_data[0]!)) throw new Ap2Error('invalid_credential', 'подписана не та transaction_data');
    if (v.digests.length !== d.mandates.length || v.mandates.length !== d.mandates.length
      || v.mandates.some((m, i) => m.digest !== v.digests[i] || JSON.stringify(m.mandate) !== JSON.stringify(d.mandates[i]))) throw new Ap2Error('invalid_mandate', 'подписаны не те мандаты, что в запросе');
    if (this.gw.confirmation(d.confirmation)?.status !== 'pending') throw new Error('запрос уже решён');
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
        next: 'Храни мандаты: их подписало устройство человека по его удостоверению. Для оплаты: ap2_checkout, затем закрой оба мандата своим ключом (aud — did шлюза, nonce — из ap2_checkout) и вызови ap2_pay.' } as unknown as Json);
    } else {
      const ct = one(0), pt = one(1);
      this.reserved.set(d.confirmation, { payment: '', checkout: '', amount: 0, consumed: false, checkoutTokens: ct, paymentTokens: pt });
      this.gw.push('ap2.mandates', { confirmation: d.confirmation, signed_by: 'device', checkout_mandate: chainString(ct), payment_mandate: chainString(pt),
        checkout_receipt: await this.receipt({ status: 'Success', reference: leafReference(ct), order_id: d.confirmation }) });
    }
    // решение — без ожидания исполнения: статус меняется сразу, исход придёт событием
    void this.gw.decide(d.confirmation, true, 'device').catch(() => {});
  }

  /** ИИ просит открытые мандаты: шлюз проверяет, что сможет их проверить, и спрашивает человека. */
  requestOpen(input: { agent_key: unknown; checkout_constraints: unknown; payment_constraints: unknown; ttl_hours?: number; title?: string }): Json {
    const jwk = checkEcJwk(input.agent_key);
    const cc = checkConstraints('checkout', input.checkout_constraints ?? []);
    const pc = checkConstraints('payment', input.payment_constraints);
    if (!pc.some(c => c.type === 'payment.amount_range')) throw new Ap2Error('invalid_mandate', 'нужен потолок платежа payment.amount_range');
    const ttl = Math.min(Math.max(Number(input.ttl_hours ?? 24), 1), MAX_OPEN_HOURS);
    const iat = now(), exp = iat + Math.round(ttl * 3600);
    const co: OpenCheckoutMandate = { vct: VCT.checkoutOpen, constraints: cc, cnf: { jwk }, iat, exp };
    const po0: OpenPaymentMandate = { vct: VCT.paymentOpen, constraints: pc, cnf: { jwk }, iat, exp, payment_instrument: INSTRUMENT };
    const summary = [...describeOpen(co, po0), ...(cc.some(c => c.type === 'checkout.allowed_merchants') ? [] : ['у любого продавца']), `действует до ${new Date(exp * 1000).toISOString()}`];
    const title = input.title ? String(input.title).slice(0, 120) : 'Покупки без вашего подтверждения';
    if (this.device()) {
      // мандаты подписывает устройство человека по его удостоверению; шлюз только передаёт и проверяет
      let id = '';
      const c = this.gw.requestConfirmation(`Разрешить ИИ: ${title}`, { ap2_open_mandate: summary, sign_on: 'device' } as unknown as Json, async () => {
        const r = this.deviceResults.get(id);
        this.deviceResults.delete(id);
        if (!r) throw new Error('нет подписи устройства');
        return r;
      }, undefined, undefined, { device: true });
      id = c.id;
      this.delegate('open', c.id, [co as unknown as Record<string, unknown>, po0 as unknown as Record<string, unknown>], `Разрешить ИИ: ${title}`, summary);
      return { confirmation: c.id, status: 'ждёт подписи на устройстве человека', summary: summary as unknown as Json,
        next: 'Человек подписывает на своём устройстве. Затем accord_next_event: action.done с мандатами.' } as unknown as Json;
    }
    const c = this.gw.requestConfirmation(`Разрешить ИИ: ${title}`, { ap2_open_mandate: summary } as unknown as Json, async () => {
      const k = await this.signingKey();
      const root = { iss: this.gw.did, iat };
      const cTok = await issueSd({ typ: 'dc+sd-jwt', claims: root, mandate: co as unknown as Record<string, unknown>, key: k });
      const cRef = sha256b64u(cTok.jwt);
      // оплата привязана к своему мандату заказа: под чужой заказ её не предъявить (payment.reference)
      const po: OpenPaymentMandate = { ...po0, constraints: [...pc, { type: 'payment.reference', conditional_transaction_id: cRef }] };
      const pTok = await issueSd({ typ: 'dc+sd-jwt', claims: root, mandate: po as unknown as Record<string, unknown>, key: k });
      const pRef = sha256b64u(pTok.jwt);
      const s = this.state();
      const rec = (kind: Issued['kind'], pair: string): Issued => ({ kind, pair, issued_at: new Date().toISOString(), exp, revoked_at: null, consumed: false, usage: { total_amount: 0, total_uses: 0 }, summary, title });
      s.issued[cRef] = rec('checkout', pRef); s.issued[pRef] = rec('payment', cRef);
      this.save(s);
      return { checkout_mandate: chainString([cTok]), payment_mandate: chainString([pTok]), expires_at: new Date(exp * 1000).toISOString(),
        next: 'Храни мандаты. Для оплаты: ap2_checkout по подтверждению оплаты, затем закрой оба мандата своим ключом (aud — did шлюза, nonce — из ap2_checkout) и вызови ap2_pay.' } as unknown as Json;
    });
    return { confirmation: c.id, status: 'ждёт подтверждения человека', summary: summary as unknown as Json,
      next: 'Человек подтверждает на своей странице. Затем accord_next_event: action.done с мандатами.' } as unknown as Json;
  }

  /**
   * Звено устройства человека поверх удостоверения (ADR 0069): удостоверение действует и выдано подключённому устройству,
   * KB-SD-JWT подписан ключом из его cnf, привязан к удостоверению (sd_hash) и к этому шлюзу (aud). Возвращает
   * раскрытые мандаты с отпечатками в том порядке, в каком они раскрыты.
   */
  private async verifyDeviceLink(cred: SdToken, link: SdToken, typ: 'kb+sd-jwt' | 'kb+sd-jwt+kb') {
    const st = this.state().device;
    if (!st) throw new Ap2Error('invalid_credential', 'устройство человека не подключено');
    const uc = verifyUserCredential(sdString(cred), await this.view());
    if (!uc.ok) throw new Ap2Error('invalid_credential', `удостоверение человека: ${uc.errors.join('; ')}`);
    if (uc.info.id !== st.id) throw new Ap2Error('invalid_credential', 'удостоверение не того устройства, что подключено');
    if (uc.info.subject !== null && uc.info.subject !== this.gw.did) throw new Ap2Error('invalid_credential', 'удостоверение другого человека');
    let h: ReturnType<typeof verifyHybridJws>;
    try { h = verifyHybridJws(link.jwt, uc.info.device); } catch (e) { throw new Ap2Error('invalid_credential', `подпись устройства: ${(e as Error).message}`); }
    const p = h.payload;
    if (h.header.typ !== typ) throw new Ap2Error('invalid_credential', `звено устройства — не ${typ}`);
    if (p.sd_hash !== sdHash(cred)) throw new Ap2Error('invalid_credential', 'звено устройства не привязано к удостоверению (sd_hash)');
    if (p.aud !== this.gw.did) throw new Ap2Error('invalid_credential', 'aud звена устройства — не этот шлюз');
    if (p._sd_alg !== 'sha-256') throw new Ap2Error('invalid_credential', '_sd_alg — только sha-256');
    const dp = p.delegate_payload;
    if (!Array.isArray(dp) || !dp.length || !dp.every(x => typeof (x as Record<string, unknown> | null)?.['...'] === 'string')) throw new Ap2Error('invalid_credential', 'delegate_payload — не отпечатки мандатов');
    const digests = dp.map(x => (x as Record<string, string>)['...']!);
    const seen = new Set<string>();
    const mandates = link.disclosures.map(d => {
      const digest = sha256b64u(d);
      if (!digests.includes(digest) || seen.has(digest)) throw new Ap2Error('invalid_credential', 'раскрытие не из звена устройства или повтор');
      seen.add(digest);
      const arr = JSON.parse(new TextDecoder().decode(unb64u(d))) as unknown;
      if (!Array.isArray(arr) || arr.length !== 2 || typeof arr[0] !== 'string' || !arr[1] || typeof arr[1] !== 'object' || Array.isArray(arr[1])) throw new Ap2Error('invalid_credential', 'раскрытие мандата — не [соль, объект]');
      return { digest, mandate: arr[1] as Record<string, unknown> };
    });
    return { payload: p, digests, mandates };
  }

  /**
   * Проверить цепочку до закрытого мандата агента. Два вида корня:
   * - открытый мандат шлюза ~~ закрытый мандат агента (подпись шлюза, ADR 0033);
   * - удостоверение человека ~~ открытый мандат, подписанный устройством ~~ закрытый мандат агента (ADR 0069).
   */
  private async verifyChain(chain: string, kind: 'checkout' | 'payment', p: Prepared) {
    let tokens: SdToken[];
    try { tokens = parseChain(chain); } catch (e) { throw new Ap2Error('invalid_credential', (e as Error).message); }
    let ref: string, rec: Issued | undefined, open: Record<string, unknown>, last: SdToken, hop: SdToken;
    const t = now();
    if (tokens.length === 3) {
      const [cred, link, h] = tokens as [SdToken, SdToken, SdToken];
      if (link.disclosures.length !== 1) throw new Ap2Error('invalid_credential', 'в звене устройства предъявляется ровно один мандат');
      const v = await this.verifyDeviceLink(cred, link, 'kb+sd-jwt+kb');
      ref = v.mandates[0]!.digest; open = v.mandates[0]!.mandate; last = link; hop = h;
      rec = this.state().issued[ref];
      if (!rec?.device || rec.kind !== kind) throw new Ap2Error('invalid_credential', 'этот шлюз такого мандата от устройства не принимал');
    } else if (tokens.length === 2) {
      const [root, h] = tokens as [SdToken, SdToken];
      ref = sha256b64u(root.jwt); last = root; hop = h;
      rec = this.state().issued[ref];
      // корень — только выданный этим шлюзом: классической подписи одной не верим (ADR 0033)
      if (!rec || rec.device || rec.kind !== kind) throw new Ap2Error('invalid_credential', 'этот шлюз такого мандата не выдавал');
      const r = await verifySd(root, await this.publicJwk()).catch(e => { throw new Ap2Error('invalid_credential', `корень: ${(e as Error).message}`); });
      open = r.mandate;
    } else throw new Ap2Error('invalid_credential', 'ожидается цепочка: открытый мандат ~~ закрытый мандат агента (корень — шлюз или удостоверение человека)');
    if (rec.revoked_at) throw new Ap2Error('invalid_credential', 'мандат отозван человеком');
    if (rec.consumed) throw new Ap2Error('invalid_mandate', 'мандат уже использован');
    if (t > rec.exp + SKEW_S) throw new Ap2Error('invalid_credential', 'срок мандата истёк');
    if (open.vct !== (kind === 'checkout' ? VCT.checkoutOpen : VCT.paymentOpen)) throw new Ap2Error('invalid_credential', `корень — не ${kind === 'checkout' ? VCT.checkoutOpen : VCT.paymentOpen}`);
    const cnf = (open.cnf as { jwk?: unknown } | undefined)?.jwk;
    if (peekJwt(hop.jwt).header.typ !== 'kb+sd-jwt') throw new Ap2Error('invalid_credential', 'закрытый мандат — не kb+sd-jwt');
    const h = await verifySd(hop, checkEcJwk(cnf)).catch(e => { throw new Ap2Error('invalid_credential', `закрытый мандат: ${(e as Error).message}`); });
    if (h.payload.sd_hash !== sdHash(last)) throw new Ap2Error('invalid_credential', 'закрытый мандат не привязан к открытому (sd_hash)');
    if ('issuer_jwt_hash' in h.payload) throw new Ap2Error('invalid_credential', 'ожидается sd_hash, не issuer_jwt_hash');
    if (h.payload.aud !== this.gw.did) throw new Ap2Error('invalid_credential', 'aud — не этот шлюз');
    if (h.payload.nonce !== p.nonce) throw new Ap2Error('invalid_credential', 'nonce не от этой оплаты');
    const iat = h.payload.iat;
    if (!Number.isSafeInteger(iat) || (iat as number) > t + SKEW_S) throw new Ap2Error('invalid_credential', 'iat закрытого мандата неверен');
    const closed = h.mandate;
    if ('cnf' in closed) throw new Ap2Error('invalid_mandate', 'закрытый мандат не должен нести cnf');
    if (closed.vct !== (kind === 'checkout' ? VCT.checkout : VCT.payment)) throw new Ap2Error('invalid_mandate', `закрытый мандат — не ${kind === 'checkout' ? VCT.checkout : VCT.payment}`);
    if (typeof closed.exp === 'number' && t > closed.exp + SKEW_S) throw new Ap2Error('invalid_mandate', 'срок закрытого мандата истёк');
    // поля, заданные в открытом мандате, в закрытом не меняются (AP2 §Verification and Processing Rules, п. 2)
    for (const f of ['payee', 'payment_amount', 'payment_instrument', 'execution_date'] as const)
      if (f in open && JSON.stringify(open[f]) !== JSON.stringify(closed[f])) throw new Ap2Error('invalid_mandate', `${f} изменено относительно открытого мандата`);
    return { tokens, ref, rec, open, closed };
  }

  /**
   * Номер оплаты по цепочке заказа: nonce закрытого мандата агента выдан шлюзом под одну оплату (ap2_checkout). Только
   * поиск — подпись и всё остальное проверяет pay. Для AP2 по A2A, где номера оплаты в сообщении нет.
   */
  confirmationFor(checkoutChain: string): string | null {
    let nonce: unknown;
    try { nonce = peekJwt(parseChain(checkoutChain).at(-1)!.jwt).payload.nonce; } catch { return null; }
    if (typeof nonce !== 'string') return null;
    for (const [id, p] of this.prepared) if (p.nonce === nonce) return id;
    return null;
  }

  /**
   * Оплата по мандатам без человека: проверить обе цепочки и ограничения, зарезервировать использование мандата и
   * выполнить действие. Квитанция о заказе — сразу; квитанция об оплате — событием ap2.payment_receipt.
   */
  pay(id: string, checkoutChain: string, paymentChain: string): Promise<Json> {
    // по одному: проверка и резерв мандата не должны перемежаться с другой оплатой по тому же мандату
    const r = this.lock.then(() => this.payNow(id, checkoutChain, paymentChain));
    this.lock = r.then(() => {}, () => {});
    return r;
  }
  private lock: Promise<void> = Promise.resolve();

  private async payNow(id: string, checkoutChain: string, paymentChain: string): Promise<Json> {
    const p = this.prepared.get(id)!;
    let cc: Awaited<ReturnType<Ap2['verifyChain']>>, pp: typeof cc;
    try {
      // отказ — всегда квитанциями (14, правило 6), в том числе когда оплату не готовили
      if (!p) throw new Ap2Error('invalid_mandate', 'сначала ap2_checkout: у оплаты нет Checkout JWT и nonce');
      cc = await this.verifyChain(checkoutChain, 'checkout', p);
      pp = await this.verifyChain(paymentChain, 'payment', p);
      if (cc.rec.pair !== pp.ref) throw new Ap2Error('invalid_mandate', 'мандаты заказа и оплаты выданы не вместе');
      const ck = cc.closed as unknown as ClosedCheckoutMandate, pm = pp.closed as unknown as ClosedPaymentMandate;
      if (ck.checkout_jwt !== p.checkout_jwt || ck.checkout_hash !== p.checkout_hash) throw new Ap2Error('invalid_mandate', 'закрытый мандат — на другой заказ');
      const cv = checkCheckout(cc.open as unknown as OpenCheckoutMandate, p.checkout);
      if (cv.length) throw new Ap2Error('unresolved_constraint', cv.join('; '));
      if (pm.transaction_id !== p.checkout_hash) throw new Ap2Error('invalid_mandate', 'transaction_id — не хеш этого заказа');
      if (!pm.payee || pm.payee.id !== p.payment.payee.id) throw new Ap2Error('invalid_mandate', 'получатель не тот, кому эта оплата');
      if (!pm.payment_amount || pm.payment_amount.amount !== p.payment.amount.amount || pm.payment_amount.currency !== p.payment.amount.currency) throw new Ap2Error('invalid_mandate', 'сумма не та, что у оплаты');
      if (pm.payment_instrument?.id !== INSTRUMENT.id || pm.payment_instrument.type !== INSTRUMENT.type) throw new Ap2Error('invalid_mandate', `способ оплаты — только ${INSTRUMENT.type}`);
      const pv = checkPayment(pp.open as unknown as OpenPaymentMandate, pm, pp.rec.usage, cc.ref);
      if (pv.length) throw new Ap2Error('unresolved_constraint', pv.join('; '));
      if (this.gw.confirmation(id)?.status !== 'pending') throw new Ap2Error('invalid_mandate', 'оплата уже решена');
    } catch (e) {
      const err = e instanceof Ap2Error ? e : new Ap2Error('invalid_credential', (e as Error).message);
      // отказ — квитанция с ошибкой: с ней агент может предъявить другой мандат (AP2 §Autonomous)
      const fail = { status: 'Error', error: err.code, error_description: err.message };
      let cref: string | null = null, pref: string | null = null;
      try { cref = leafReference(parseChain(checkoutChain)); } catch { /* */ }
      try { pref = leafReference(parseChain(paymentChain)); } catch { /* */ }
      return { status: 'rejected', error: err.code, error_description: err.message,
        checkout_receipt: await this.receipt({ ...fail, reference: cref }), payment_receipt: await this.receipt({ ...fail, reference: pref, payment_id: id }) } as unknown as Json;
    }
    // резерв: учёт до исполнения, чтобы два платежа не прошли по одному мандату одновременно
    const s = this.state();
    const pr = s.issued[pp.ref]!, cr = s.issued[cc.ref]!;
    const once = !reusable(pp.open as unknown as OpenPaymentMandate);
    pr.usage = { total_amount: pr.usage.total_amount + p.payment.amount.amount, total_uses: pr.usage.total_uses + 1, last_at: new Date().toISOString(), prev_at: pr.usage.last_at ?? null };
    if (once) { pr.consumed = true; cr.consumed = true; }
    this.save(s);
    this.reserved.set(id, { payment: pp.ref, checkout: cc.ref, amount: p.payment.amount.amount, consumed: once, checkoutTokens: cc.tokens, paymentTokens: pp.tokens });
    // решение — сразу, без await между проверкой статуса и его сменой: человек не успеет решить то же подтверждение
    void this.gw.decide(id, true, 'mandate').catch(e => this.settled(id, false, (e as Error).message));
    const checkout_receipt = await this.receipt({ status: 'Success', reference: leafReference(cc.tokens), order_id: id });
    return { status: 'accepted', checkout_receipt, next: 'Оплата выполняется. Квитанция об оплате придёт событием ap2.payment_receipt (accord_next_event).' } as unknown as Json;
  }

  /** Человек подтвердил оплату сам (Human Present): закрытые мандаты от его имени — доказательство для спора. */
  async humanConfirmed(id: string): Promise<void> {
    const p = this.prepared.get(id);
    if (!p) return;   // ИИ не просил Checkout JWT — AP2 в этой оплате не участвовал
    const k = await this.signingKey();
    const root = { iss: this.gw.did, iat: now() };
    const ck: ClosedCheckoutMandate = { vct: VCT.checkout, checkout_jwt: p.checkout_jwt, checkout_hash: p.checkout_hash };
    const pm: ClosedPaymentMandate = { vct: VCT.payment, transaction_id: p.checkout_hash, payee: p.payment.payee, payment_amount: p.payment.amount, payment_instrument: INSTRUMENT };
    const cTok = await issueSd({ typ: 'dc+sd-jwt', claims: root, mandate: ck as unknown as Record<string, unknown>, key: k });
    const pTok = await issueSd({ typ: 'dc+sd-jwt', claims: root, mandate: pm as unknown as Record<string, unknown>, key: k });
    this.reserved.set(id, { payment: '', checkout: '', amount: 0, consumed: false, checkoutTokens: [cTok], paymentTokens: [pTok] });
    this.gw.push('ap2.mandates', { confirmation: id, checkout_mandate: chainString([cTok]), payment_mandate: chainString([pTok]),
      checkout_receipt: await this.receipt({ status: 'Success', reference: leafReference([cTok]), order_id: id }) });
  }

  /** Исход оплаты: квитанция об оплате; не удалась — резерв по мандату снимается. */
  async settled(id: string, ok: boolean, error?: string): Promise<void> {
    const r = this.reserved.get(id);
    if (!r) return;
    this.reserved.delete(id);
    if (!ok && r.payment) {
      const s = this.state(), pr = s.issued[r.payment], cr = s.issued[r.checkout];
      if (pr) { pr.usage = { total_amount: pr.usage.total_amount - r.amount, total_uses: pr.usage.total_uses - 1, last_at: pr.usage.prev_at ?? null, prev_at: null }; if (r.consumed) pr.consumed = false; }
      if (cr && r.consumed) cr.consumed = false;
      this.save(s);
    }
    const receipt = await this.receipt({ status: ok ? 'Success' : 'Error', reference: leafReference(r.paymentTokens), payment_id: id,
      ...(ok ? {} : { error: 'invalid_mandate', error_description: error ?? 'оплата не выполнена' }) });
    this.gw.push('ap2.payment_receipt', { confirmation: id, status: ok ? 'Success' : 'Error', receipt });
  }

  /** Действующие открытые мандаты (для страницы человека). */
  active(): ({ ref: string } & Issued)[] {
    const t = now();
    return Object.entries(this.state().issued).filter(([, r]) => r.kind === 'payment' && !r.revoked_at && !r.consumed && r.exp > t).map(([ref, r]) => ({ ref, ...r }));
  }

  /** Отозвать пару мандатов: дальше по ним не платится. Действует сразу. */
  revoke(ref: string): void {
    const s = this.state(), r = s.issued[ref];
    if (!r) throw new Error('нет такого мандата');
    const at = new Date().toISOString();
    r.revoked_at ??= at;
    const pair = s.issued[r.pair];
    if (pair) pair.revoked_at ??= at;
    this.save(s);
    this.gw.push('ap2.revoked', { mandate: ref });
  }
}

const jwkSchema = z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string(), y: z.string() }).passthrough();

/** Инструменты AP2 для ИИ-агента — общие, без знания сфер. */
export function ap2Tools(gw: Gateway): Tool[] {
  const run = async (f: () => Promise<Json> | Json): Promise<Json> => {
    try { return await f(); }
    catch (e) { if (e instanceof Ap2Error) return { error: e.code, error_description: e.message }; throw e; }
  };
  return [{
    name: 'ap2_info', title: 'AP2: как платить по мандатам',
    description: 'Agent Payments Protocol (AP2 v0.2): did шлюза (aud для закрытых мандатов), его ключ ES256, способ оплаты, ограничения, которые шлюз проверяет. Вызывай, если твоя платформа платит по AP2.',
    input: z.object({}),
    async run() {
      const dev = gw.ap2.device();
      return { version: '0.2', aud: gw.did, issuer_key: await gw.ap2.publicJwk(), payment_instrument: INSTRUMENT,
        mandate_root: dev ? 'удостоверение человека (User Credential): мандаты подписывает его устройство, цепочка «удостоверение ~~ мандат устройства ~~ твоё закрытие»' : 'шлюз (Trusted Agent Provider)',
        checkout_constraints: ['checkout.allowed_merchants', 'checkout.line_items'],
        payment_constraints: ['payment.amount_range', 'payment.budget', 'payment.allowed_payees', 'payment.allowed_payment_instruments', 'payment.agent_recurrence', 'payment.execution_date'],
        roles: { shopping_agent: 'ты', trusted_surface: dev ? 'устройство человека' : 'страница человека в шлюзе', credential_provider: 'шлюз', merchant_verification: 'шлюз (по поручению продавца)', payment: 'эскроу в сети Accord' },
        flows: { human_present: 'действие сферы → ap2_checkout → человек подтверждает → событие ap2.mandates', human_not_present: 'ap2_request_mandates → человек подтверждает → для каждой оплаты: ap2_checkout, закрыть оба мандата своим ключом, ap2_pay' } } as unknown as Json;
    },
  }, {
    name: 'ap2_checkout', title: 'AP2: Checkout JWT оплаты',
    description: 'Для оплаты, которая ждёт подтверждения (номер confirmation из инструмента сферы): Checkout JWT, подписанный шлюзом, его хеш (checkout_hash = transaction_id) и nonce, а также готовое содержимое закрытых мандатов. Человек может подтвердить сам — или оплати по открытым мандатам (ap2_pay).',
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
    name: 'ap2_request_mandates', title: 'AP2: попросить открытые мандаты',
    description: 'Человек заранее разрешает платить без его подтверждения — в рамках ограничений: Open Checkout Mandate (checkout.allowed_merchants: [{ id: did, name }], checkout.line_items) и Open Payment Mandate (обязательно payment.amount_range { currency, max } в минимальных единицах; payment.budget { currency, max } — в основных единицах, как в AP2; payment.allowed_payees; payment.agent_recurrence — для повторных платежей). agent_key — открытый ключ P-256 твоего агента (JWK): только им закрываются мандаты. Подтверждает человек на своей странице; мандаты придут в action.done.',
    input: z.object({
      agent_key: jwkSchema.describe('открытый ключ агента, JWK EC P-256'),
      checkout_constraints: z.array(z.record(z.string(), z.any())).optional(),
      payment_constraints: z.array(z.record(z.string(), z.any())).min(1),
      ttl_hours: z.number().positive().max(MAX_OPEN_HOURS).optional().describe('срок, часов (по умолчанию 24; AP2 советует как можно короче)'),
      title: z.string().optional().describe('для человека: зачем, например «продукты на неделю»'),
    }),
    async run(x) { return run(() => gw.ap2.requestOpen(x as never)); },
  }, {
    name: 'ap2_pay', title: 'AP2: оплатить по мандатам',
    description: 'Оплатить без человека: цепочки «открытый мандат шлюза ~~ закрытый мандат агента» для заказа и для оплаты (KB-SD-JWT, typ kb+sd-jwt, подпись ключом из cnf, sd_hash открытого звена, aud и nonce из ap2_checkout). Шлюз проверяет подписи, привязку к заказу и ограничения. Ответ — квитанция о заказе (или квитанции с ошибкой); квитанция об оплате — событием ap2.payment_receipt.',
    input: z.object({ confirmation: z.string(), checkout_mandate: z.string(), payment_mandate: z.string() }),
    async run(x) { return run(() => gw.ap2.pay(String(x.confirmation), String(x.checkout_mandate), String(x.payment_mandate))); },
  }];
}
