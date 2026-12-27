// Пример узла оператора связи (ADR 0075, профиль telecom/v0): тарифы по скорости, договор с арбитром по жребию, залог
// под компенсации, подключение — профиль eSIM документом у абонента, точка замера скорости, записи расхода для пакетов и
// честного использования, простои в журнале, счёт каждого периода (плата, перерасход, компенсация), акт окончания и отзыв
// профиля. Оператор ничего не списывает сам: платит агент абонента. Сеть оператора в примере смоделирована: скорость и
// сигнал участка задаёт setNetwork.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, unseal, AccordError, verifyEnvelope, request, HttpChannel, type Envelope, verifyCredentialBundle, replyTo, createEnvelope, draftDocument, signDocument, selectDisclosures, documentDigest, hashId,
  MT_DOCUMENT_FETCH, MT_DOCUMENTS, type Did, type Json, type HashId, type TrustFeed, type ArbiterFeeCap, type Quote, type MessageHandler,
  type StreamHandler, type HeldDocument, type ProximityLink } from 'accord-core';
import { documentRevokeBody, type DealEvent } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, PAYOUT, MT, SIM_TYPE, DEFAULT_FEE_CAP, telecomPlan, periodPlan, samePlan, checkArbiter, hasAllowances, metered, periodStart, periodOf,
  signUsage, signProbe, signCell, EMERGENCY_CALL, allowanceOf, headroom, MB, actHash, type ConnectAct, ackOk, usageHash, measurementErrors, billOf, hoursWithout, compensationOf, overageOf, fairUseFrom,
  type TelecomPlan, type TelecomTiming, type OperatorQuoteTerms, type PeriodQuoteTerms, type TelecomPayment, type Money, type BundleT,
  type UsageRecord, type UsageAck, type Measurement, type Outage, type Bill } from './profile.ts';

export interface OperatorOptions {
  chains: Did[];
  trust?: TrustFeed;
  arbiters: Did[];
  arbiter_fee_cap?: ArbiterFeeCap;
  timing: Omit<TelecomTiming, 'period_ms'>;
  plans: TelecomPlan[];
  /** Допуск счётчика, базисные пункты (200 = 2 %). */
  tolerance_bp?: number;
  /** Поля паспорта, которые требует закон юрисдикции оператора. */
  requires?: string[];
  /** Залог под компенсации; не меньше платы за период. */
  operator_deposit?: (p: TelecomPlan) => Money;
  log?: (s: string) => void;
}
type Signed<T> = T & { sig: string };
interface DealFile {
  plan: string; subscriber: Did; device: Did; from: string; periods: number | null; area: string; cap: number; currency: string;
  paid: number[]; bills: Record<number, Bill>; usage: Signed<UsageRecord>[]; acks: Signed<UsageAck>[]; measurements: Measurement[];
  sim?: string; ended_at?: string; closing?: number; closed?: boolean;
  /** Акты интернета на дом: подписанный обеими сторонами и ожидающий встречи. */
  act?: ConnectAct; pending?: ConnectAct;
}
interface Net { down_mbps: number; up_mbps: number; signal: number }

export class Operator {
  private sinks = new Map<string, Set<(type: string, body: Json) => void>>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private net = new Map<string, Net>();
  constructor(readonly node: Node, readonly opts: OperatorOptions) { mkdirSync(this.dDir, { recursive: true }); }
  get did(): Did { return this.node.did; }
  private get dDir() { return join(this.node.dir, 'telecom'); }
  private file(id: string) { return join(this.dDir, `${id.replace(':', '-')}.json`); }
  deal(id: string): DealFile | null { return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), 'utf8')) as DealFile : null; }
  private save(id: string, d: DealFile) { writeFileSync(this.file(id), JSON.stringify(d, null, 2) + '\n'); }
  private update(id: string, f: (d: DealFile) => DealFile) { const d = this.deal(id); if (d) this.save(id, f(d)); }
  plan(code: string) { const p = this.opts.plans.find(x => x.code === code); if (!p) throw new AccordError('not_found', 'нет такого тарифа'); return p; }
  timing(p: TelecomPlan): TelecomTiming { return { ...this.opts.timing, period_ms: p.period_ms }; }
  private passport(): BundleT {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new AccordError('internal', 'у оператора нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', 'telecom_license']) };
  }
  private get tolerance_bp() { return this.opts.tolerance_bp ?? 200; }

  // ---------- сеть (модель) и простои ----------

  /** Скорость и сигнал участка — то, что видит точка замера. По умолчанию — полная скорость тарифа, сигнал −80 дБм. */
  setNetwork(area: string, n: Partial<Net> | null) { if (n) this.net.set(area, { ...(this.net.get(area) ?? { down_mbps: Infinity, up_mbps: Infinity, signal: -80 }), ...n }); else this.net.delete(area); }
  private outagesFile() { return join(this.dDir, 'outages.json'); }
  outages(): Outage[] { return existsSync(this.outagesFile()) ? JSON.parse(readFileSync(this.outagesFile(), 'utf8')) : []; }
  /** Простой участков: запись в журнале оператора (открыто, без абонентов), подписчикам — сразу. */
  async outageStart(areas: string[]): Promise<string> {
    const o: Outage = { id: crypto.randomUUID(), areas, from: new Date().toISOString(), to: null };
    await this.saveOutage(o);
    return o.id;
  }
  async outageEnd(id: string) {
    const o = this.outages().find(x => x.id === id);
    if (!o || o.to) throw new Error('нет такого идущего простоя');
    await this.saveOutage({ ...o, to: new Date().toISOString() });
  }
  private async saveOutage(o: Outage) {
    writeFileSync(this.outagesFile(), JSON.stringify([...this.outages().filter(x => x.id !== o.id), o], null, 2));
    await this.node.note(MT.outage, o as unknown as Json);
    for (const set of this.sinks.values()) for (const s of set) s(MT.outage, { outage: o } as unknown as Json);
  }

  // ---------- расход (модель: трафик абонента) ----------

  /**
   * Абонент потратил amount байт трафика: записи порциями до 100 МБ, подписчику — сразу. Порог (пакет, лимит, честное
   * использование) — событием вместе с записью, которая его пересекла.
   */
  use(id: string, amount: number) {
    const d = this.deal(id);
    if (!d || d.closed) throw new Error('нет такого действующего договора');
    const plan = this.plan(d.plan);
    if (!metered(plan)) return [];
    const k = periodOf(d.from, this.timing(plan), Date.now());
    const out: Signed<UsageRecord>[] = [];
    const al = allowanceOf(plan), fu = plan.fair_use ? plan.fair_use.after_gb * 1e9 : undefined;
    for (let left = amount; left > 0; left -= 100 * MB) {
      // лимит перерасхода: сверх пакета — не дальше лимита; запись, дошедшая до него, — последняя (порог cap)
      const room = headroom(plan, { cap: d.cap, period: k, usage: d.usage });
      if (room === 0) break;
      const a = Math.min(left, 100 * MB, room ?? Infinity), prev = d.usage.at(-1);
      const total = d.usage.filter(r => r.period === k).reduce((s, r) => s + r.amount, 0) + a;
      const r = signUsage(this.node.keys, { agreement: id, period: k, seq: d.usage.length, amount: a, total, prev: prev ? usageHash(prev) : null, at: new Date().toISOString() });
      d.usage.push(r); out.push(r);
      this.push(id, MT.usage, { record: r } as unknown as Json);
      const crossed = (x: number | undefined, strict: boolean) => x !== undefined && (strict ? total > x && total - a <= x : total >= x && total - a < x);
      if (crossed(fu, false)) this.push(id, MT.threshold, { reached: 'fair_use', seq: r.seq });
      if (crossed(al, true)) this.push(id, MT.threshold, { reached: 'allowance', seq: r.seq });
      if (room !== null && a === room) { this.push(id, MT.threshold, { reached: 'cap', seq: r.seq }); break; }
    }
    this.save(id, d);
    return out;
  }
  /** Снижена ли скорость по честному использованию: только по записям (п. 4 ADR 0075). */
  throttled(id: string): boolean {
    const d = this.deal(id); if (!d) return false;
    const plan = this.plan(d.plan);
    return fairUseFrom(plan, d.usage, periodOf(d.from, this.timing(plan), Date.now())) !== null;
  }
  private push(id: string, type: string, body: Json) { for (const s of this.sinks.get(id) ?? []) s(type, body); }

  // ---------- счёт ----------

  /** Счёт за период k: плата, перерасход и компенсация за k−1 — по записям, ответам, замерам и простоям. */
  bill(id: string, k: number): Bill {
    const d = this.deal(id)!, plan = this.plan(d.plan);
    return billOf({ from: d.from, t: this.timing(plan), k, plan, area: d.area, cap: d.cap, tolerance_bp: this.tolerance_bp, outages: this.outages(), measurements: d.measurements, usage: d.usage, acks: d.acks });
  }

  behavior(): DealBehavior {
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { plan?: unknown; periods?: unknown; area?: unknown; telecom?: unknown; period?: unknown };
        if (typeof b.telecom === 'string') {
          const d = this.deal(b.telecom), k = Number(b.period);
          if (!d || d.subscriber !== req.from) throw new AccordError('forbidden', 'это не ваш договор');
          if (d.closed || d.ended_at) throw new AccordError('conflict', 'договор кончается или закончен');
          if (!Number.isSafeInteger(k) || k < 1 || (d.periods !== null && k >= d.periods) || d.paid.includes(k)) throw new AccordError('conflict', `за период ${k} платить не нужно`);
          if (Date.now() < periodStart(d.from, this.timing(this.plan(d.plan)), k)) throw new AccordError('conflict', 'период ещё не начался');
          const bill = this.bill(b.telecom, k);
          this.update(b.telecom, x => ({ ...x, bills: { ...x.bills, [k]: bill } }));
          const terms: PeriodQuoteTerms = { telecom: b.telecom, period: k, bill, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
          return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
        }
        const plan = this.plan(String(b.plan));
        const periods = b.periods === undefined || b.periods === null ? null : Number(b.periods);
        if (periods !== null && (!Number.isSafeInteger(periods) || periods < 1 || periods > 120)) throw new AccordError('bad_request', 'periods 1..120 или без срока');
        if (typeof b.area !== 'string' || !b.area) throw new AccordError('bad_request', 'нужен участок area');
        const price = { fee: plan.fee };
        const terms: OperatorQuoteTerms = {
          plan, from: new Date().toISOString(), periods: periods as number, area: b.area, price: await seal(price as unknown as Json, [req.from, this.did]) as unknown as Json,
          timing: this.timing(plan), requires: { fields: this.opts.requires ?? ['human', 'anchor'] }, tolerance_bp: this.tolerance_bp,
          probe: { url: String(this.node.config().public_url ?? ''), key: this.did }, credential: this.passport(),
          operator_deposit: this.opts.operator_deposit?.(plan) ?? plan.fee,
          subscriber_deposit: { amount: hasAllowances(plan) ? plan.max_cap ?? 0 : 0, currency: plan.fee.currency },
          arbiters: [...this.opts.arbiters], arbiter_fee_cap: this.opts.arbiter_fee_cap ?? DEFAULT_FEE_CAP, require_arbiter: true,
          deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo(),
        };
        if (periods === null) delete (terms as Partial<OperatorQuoteTerms>).periods;
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, ctx) => {
        if (!ctx.roles.includes('operator') || ctx.roles.length !== 1) throw new AccordError('forbidden', 'мы в связи только оператор');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const t = offer.terms as Record<string, Json>, p = t.payment as unknown as TelecomPayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть Accord');
        if ((q.terms as Record<string, Json>).telecom !== undefined) {
          const pq = q.terms as unknown as PeriodQuoteTerms;
          if (Object.keys(offer.roles).sort().join(',') !== 'operator,subscriber') throw new AccordError('forbidden', 'в платеже за период роли subscriber и operator');
          if (t.telecom !== pq.telecom || t.period !== pq.period) throw new AccordError('forbidden', 'платёж — не по нашей котировке');
          const d = this.deal(pq.telecom);
          if (!d || d.subscriber !== offer.roles.subscriber || d.paid.includes(pq.period)) throw new AccordError('conflict', 'этот период оплачивать не нужно');
          if (!samePlan(p.plan, periodPlan())) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
          if (p.keys?.operator !== pq.deal_key || JSON.stringify(p.pay_to?.operator) !== JSON.stringify(pq.pay_to)) throw new AccordError('forbidden', 'ключи и адреса — из котировки');
          return;
        }
        const qt = q.terms as unknown as OperatorQuoteTerms;
        if (Object.keys(offer.roles).sort().join(',') !== 'arbiter,operator,subscriber') throw new AccordError('forbidden', 'в договоре роли subscriber, operator и arbiter');
        try { checkArbiter(offer, q, this.opts.arbiters); } catch (e) { throw new AccordError('forbidden', (e as Error).message); }
        if (!samePlan(p.plan, telecomPlan(qt.timing, { overage: hasAllowances(qt.plan), home: qt.plan.kind === 'home' }))) throw new AccordError('forbidden', `план оплаты не соответствует профилю ${PROFILE}`);
        if (p.keys?.operator !== qt.deal_key || JSON.stringify(p.pay_to?.operator) !== JSON.stringify(qt.pay_to) || !p.keys?.arbiter || !p.pay_to?.arbiter || !p.pay_to?.subscriber) throw new AccordError('forbidden', 'ключи и адреса — из котировок');
        const cap = Number(t.cap ?? 0);
        if (!Number.isSafeInteger(cap) || cap < 0 || cap > (hasAllowances(qt.plan) ? qt.plan.max_cap ?? 0 : 0)) throw new AccordError('forbidden', 'лимит перерасхода — не больше max_cap тарифа');
        if (typeof t.device !== 'string') throw new AccordError('forbidden', 'нужен ключ устройства device');
        // регистрация по закону: паспорт с раскрытием только требуемых полей, запечатан для нас
        const cred = await unseal(t.subscriber_credential as never, this.node.keys).catch(() => null) as unknown as BundleT | null;
        if (!this.opts.trust) throw new AccordError('forbidden', 'нечем проверить паспорт абонента');
        const v = verifyCredentialBundle(cred, offer.roles.subscriber!, this.opts.trust.view);
        if (!v.ok) throw new AccordError('forbidden', `паспорт абонента: ${v.errors.join('; ')}`);
        for (const f of qt.requires.fields) if (v.claims[f] === undefined) throw new AccordError('forbidden', `паспорт: по закону нужно поле ${f}`);
      },
      escrow: async (e: DealEvent) => {
        const dl = this.node.deals().deal(e.escrow as HashId);
        if (!dl) return;
        const offer = dl.agreement.offer, t = offer.terms as Record<string, Json>, p = t.payment as unknown as TelecomPayment;
        const q = offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const mine = e.kind === 'line' && e.line?.payout === PAYOUT.fee && e.line.opening?.recipient.owner === this.node.payTo().owner;
        if (typeof t.telecom === 'string') {
          if (!mine) return;
          const d = this.deal(t.telecom), k = Number(t.period);
          if (!d || e.line!.opening!.cap !== d.bills[k]?.total) { this.opts.log?.(`платёж ${e.escrow} не по счёту периода`); return; }
          this.update(t.telecom, x => ({ ...x, paid: [...new Set([...x.paid, k])].sort((a, b) => a - b) }));
          this.opts.log?.(`договор ${t.telecom}: оплачен период ${k + 1}`);
          return;
        }
        if (e.kind === 'fact') {
          const f = e.change.fact as { event?: string; role?: string; at?: string } | null;
          if (f?.event === 'ended' && f.role === 'subscriber') this.ended(e.escrow as HashId, f.at ?? new Date().toISOString());
          return;
        }
        if (!mine) return;
        const qt = q.terms as unknown as OperatorQuoteTerms;
        if (e.line!.opening!.cap !== qt.plan.fee.amount) { this.opts.log?.(`плата по ${e.escrow} не та — не подключаем`); return; }
        this.save(e.escrow, { plan: qt.plan.code, subscriber: offer.roles.subscriber!, device: String(t.device) as Did, from: qt.from, periods: qt.periods ?? null, area: qt.area,
          cap: Number(t.cap ?? 0), currency: qt.plan.fee.currency, paid: [0], bills: {}, usage: [], acks: [], measurements: [], });
        const aq = (t.arbiter_quotes as unknown as Quote[]).find(x => x.issuer === offer.roles.arbiter)!;
        const fee = ((aq.terms as Record<string, Json>).fee as unknown as Money).amount;
        const r = await this.node.deposit(e.escrow as HashId, 'operator', p.currency, [
          { payout: PAYOUT.compensation, cap: qt.operator_deposit.amount, to: p.pay_to.subscriber! },
          { payout: PAYOUT.arbiter, cap: fee, to: p.pay_to.arbiter! }]).catch(err => ({ ok: false, error: (err as Error).message }));
        if (!r.ok) { this.opts.log?.(`залог оператора не внесён: ${(r as { error?: string }).error}`); return; }
        // мобильная связь — профиль eSIM сразу; интернет на дом — после акта мастера со встречей абонента
        if (qt.plan.kind === 'mobile') await this.activate(e.escrow as HashId);
        else this.opts.log?.(`договор ${e.escrow}: ждёт подключения мастером`);
      },
    };
  }

  /** Подключение: профиль eSIM — документ у абонента, данные активации запечатаны для устройства; факт activated. */
  private async activate(id: HashId) {
    const d = this.deal(id)!;
    const activation = await seal({ iccid: '89' + hashId({ id }).slice(7, 25), smdp: 'smdp.' + this.did.slice(-8) + '.example', code: crypto.randomUUID() } as unknown as Json, [d.device]);
    const { document, disclosures } = draftDocument({ type: SIM_TYPE, holder: d.subscriber, fields: { plan: d.plan, agreement: id, activation: activation as unknown as Json }, ttlMs: 10 * 365 * 86_400_000, decoys: 2 });
    const held: HeldDocument = { document: signDocument(this.node.keys, document), disclosures, signers: [] };
    writeFileSync(join(this.dDir, `sim-${id.replace(':', '-')}.json`), JSON.stringify(held));
    const r = await this.node.fact(id, 'activated', { about: documentDigest(held.document) }, 'operator');
    if (r.ok) { this.update(id, x => ({ ...x, sim: held.document.id })); this.armEnd(id); }
    this.opts.log?.(r.ok ? `договор ${id}: подключён, профиль eSIM выдан` : `подключение не записано: ${r.error}`);
  }
  /** Интернет на дом: акт мастера — фото подключения; абонент смотрит его и подтверждает встречу под этот акт. */
  connectAct(id: HashId, o: { photos: string[] }): ConnectAct {
    const d = this.deal(id);
    if (!d) throw new Error('договор не оплачен');
    if (this.plan(d.plan).kind !== 'home') throw new Error('акт подключения — только для интернета на дом');
    const act: ConnectAct = { kind: 'connect', area: d.area, photos: o.photos, at: new Date().toISOString() };
    this.save(id, { ...d, pending: act });
    return act;
  }
  /** Подключить: встреча с абонентом по ближнему каналу под акт (ADR 0026); с этого момента первый период — оператору. */
  async connect(id: HashId, act: ConnectAct, link: ProximityLink) {
    const cosign = await this.node.meet(id, link, { with: 'subscriber', role: 'operator', about: actHash(act) });
    const r = await this.node.fact(id, 'activated', { about: actHash(act), cosign: cosign as unknown as Json }, 'operator');
    if (r.ok) { this.update(id, x => { const { pending: _p, ...rest } = x; return { ...rest, act }; }); this.armEnd(id); }
    return r;
  }
  private sims(holder: Did): HeldDocument[] {
    const out: HeldDocument[] = [];
    for (const f of (existsSync(this.dDir) ? readdirSync(this.dDir) : []).filter(n => n.startsWith('sim-'))) {
      const h = JSON.parse(readFileSync(join(this.dDir, f), 'utf8')) as HeldDocument;
      if (h.document.holder === holder) out.push(h);
    }
    return out;
  }

  // ---------- окончание ----------

  /** Абонент прекратил договор: он кончается в конце текущего периода — разовый триггер ровно тогда. */
  private ended(id: HashId, at: string) {
    const d = this.deal(id);
    if (!d || d.ended_at) return;
    this.update(id, x => ({ ...x, ended_at: at }));
    this.armEnd(id);
  }
  /** Разовый триггер конца договора: конец периода, в котором абонент прекратил, или конец срока. */
  private armEnd(id: HashId) {
    const d = this.deal(id);
    if (!d || d.closed) return;
    const t = this.timing(this.plan(d.plan));
    const k = d.ended_at ? periodOf(d.from, t, d.ended_at) : d.periods !== null ? d.periods - 1 : null;
    if (k === null) return;
    const old = this.timers.get(id); if (old) clearTimeout(old);
    const left = periodStart(d.from, t, k + 1) - Date.now();
    this.timers.set(id, setTimeout(() => { this.timers.delete(id); void this.close(id, k); }, Math.max(0, left)));
  }
  /** Акт окончания: компенсация и перерасход за последний период — скрытыми суммами; затем отзыв профиля eSIM. */
  async close(id: HashId, k: number) {
    const d = this.deal(id);
    if (!d || d.closed) return;
    const plan = this.plan(d.plan), t = this.timing(plan);
    const hours = hoursWithout({ from: d.from, t, k, plan, area: d.area, outages: this.outages(), measurements: d.measurements, usage: d.usage });
    const compensation = compensationOf(plan, hours.length), overage = overageOf(plan, { cap: d.cap, tolerance_bp: this.tolerance_bp, period: k, usage: d.usage, acks: d.acks });
    const both = [d.subscriber, this.did];
    const r = await this.node.fact(id, 'closing', { period: k, hours }, 'operator',
      { compensation: { value: compensation, to: both }, ...(hasAllowances(plan) ? { overage: { value: overage, to: both } } : {}) });
    if (!r.ok) { this.opts.log?.(`акт окончания не записан: ${r.error}`); return; }
    this.update(id, x => ({ ...x, closing: k, closed: true }));
    if (d.sim) {
      const h = JSON.parse(readFileSync(join(this.dDir, `sim-${id.replace(':', '-')}.json`), 'utf8')) as HeldDocument;
      const rv = await this.node.party!.client.send('document.revoke', documentRevokeBody(h.document));
      this.opts.log?.(rv.ok ? `договор ${id}: профиль eSIM отозван` : `отзыв профиля: ${rv.error}`);
    }
    for (const s of this.sinks.get(id) ?? []) s('telecom.closed', { agreement: id });
  }
  stop() { for (const t of this.timers.values()) clearTimeout(t); this.timers.clear(); }
  /** Спор — к арбитру. */
  dispute(id: HashId, reason: string) { return this.node.fact(id, 'disputed', { reason }); }

  // ---------- сообщения и поток ----------

  private own(id: string, from: Did) {
    const d = this.deal(id);
    if (!d || d.subscriber !== from) throw new AccordError('forbidden', 'это не ваш договор');
    return d;
  }
  // ---------- экстренный вызов ----------

  private readonly emergency = new Map<Did, { did: Did; name: string; url: string; areas: string[] }>();
  /** Экстренная служба участков: только организация с утверждением agency: emergency в паспорте. */
  addEmergency(s: { did: Did; url: string; credential: BundleT; areas: string[] }) {
    if (!this.opts.trust) throw new Error('нет доверия: паспорт службы не проверить');
    const v = verifyCredentialBundle(s.credential, s.did, this.opts.trust.view);
    if (!v.ok) throw new Error(`паспорт службы: ${v.errors.join('; ')}`);
    if (v.claims.agency !== 'emergency') throw new Error('это не экстренная служба');
    this.emergency.set(s.did, { did: s.did, name: String(v.claims.legal_name ?? ''), url: s.url, areas: [...s.areas] });
  }
  private servicesOf(area: string) { return [...this.emergency.values()].filter(s => s.areas.includes(area)); }

  handlers(): Record<string, MessageHandler> {
    return {
      // экстренный вызов — без договора, паспорта и платы, с любого ключа; но только к экстренной службе участка
      [MT.emergencyServices]: async env => {
        const area = String((env.body as { area?: unknown } | null)?.area ?? '');
        return replyTo(this.node.keys, env, { type: MT.emergencyServices, body: { services: this.servicesOf(area).map(s => ({ did: s.did, name: s.name })) } });
      },
      [MT.emergency]: async env => {
        const b = (env.body ?? {}) as { area?: unknown; call?: unknown };
        const area = String(b.area ?? '');
        const v = verifyEnvelope(b.call);
        if (!v.ok) throw new AccordError('bad_request', `вызов: ${v.errors.join('; ')}`);
        const call = v.envelope;
        if (call.from !== env.from || call.type !== EMERGENCY_CALL) throw new AccordError('bad_request', 'вызов — конверт emergency.call от того же ключа');
        const svc = this.servicesOf(area).find(s => s.did === call.to);
        if (!svc) throw new AccordError('forbidden', 'без договора — только к экстренной службе участка');
        const cell = signCell(this.node.keys, { operator: this.did, caller: call.from, call: call.id, area, at: new Date().toISOString() });
        this.opts.log?.(`экстренный вызов ${call.id} → ${svc.name}`);
        const r = await request(new HttpChannel(svc.url), this.node.keys,
          createEnvelope(this.node.keys, { to: svc.did, type: EMERGENCY_CALL, body: { call: call as unknown as Json, cell: cell as unknown as Json } }));
        return replyTo(this.node.keys, env, { type: MT.emergency, body: { answer: r as unknown as Json } });
      },
      // интернет на дом: абонент забирает акт, который ему предстоит подтвердить встречей
      'telecom.act': async env => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '');
        const d = this.own(id, env.from);
        return replyTo(this.node.keys, env, { type: 'telecom.act', body: { pending: (d.pending ?? null) as unknown as Json, act: (d.act ?? null) as unknown as Json } });
      },
      [MT_DOCUMENT_FETCH]: async env => replyTo(this.node.keys, env, { type: MT_DOCUMENTS,
        body: { sealed: await seal({ documents: this.sims(env.from) as unknown as Json }, [env.from]) } as unknown as Json }),
      // точка замера: что видела сама; сигнал и участок — со стороны оператора. Поток — тот же путь, что у всего трафика
      [MT.probe]: async env => {
        const b = (env.body ?? {}) as { agreement?: string; nonce?: string; dir?: string };
        const d = this.deal(String(b.agreement));
        if (!d || (env.from !== d.device && env.from !== d.subscriber)) throw new AccordError('forbidden', 'замер — только с устройства из договора');
        if (b.dir !== 'down' && b.dir !== 'up' || typeof b.nonce !== 'string') throw new AccordError('bad_request', '{ agreement, nonce, dir: down | up }');
        const plan = this.plan(d.plan), n = this.net.get(d.area);
        let mbps = Math.min(b.dir === 'down' ? plan.speed.down_mbps : plan.speed.up_mbps, b.dir === 'down' ? n?.down_mbps ?? Infinity : n?.up_mbps ?? Infinity);
        if (b.dir === 'down' && plan.fair_use && this.throttled(String(b.agreement))) mbps = Math.min(mbps, plan.fair_use.down_mbps);
        const ms = 10_000, bytes = Math.round(mbps * 1e6 / 8 * ms / 1000);
        const result = signProbe(this.node.keys, { agreement: String(b.agreement), nonce: b.nonce, dir: b.dir, bytes, ms, mbps, signal: n?.signal ?? -80, area: d.area, at: new Date().toISOString() });
        return replyTo(this.node.keys, env, { type: MT.probeResult, body: { result } as unknown as Json });
      },
      // замеры обеих сторон: свои подписи проверяем, принятые идут в счёт
      [MT.claim]: async env => {
        const b = (env.body ?? {}) as { agreement?: string; results?: Measurement[] };
        const id = String(b.agreement), d = this.own(id, env.from);
        const accepted: string[] = [];
        for (const m of b.results ?? []) {
          if (measurementErrors(m, { probe: this.did, device: d.device, agreement: id }).length) continue;
          const h = hashId(m.result as unknown as Json);
          if (!d.measurements.some(x => hashId(x.result as unknown as Json) === h)) d.measurements.push(m);
          accepted.push(h);
        }
        this.save(id, d);
        return replyTo(this.node.keys, env, { type: MT.claimed, body: { accepted } });
      },
      [MT.ack]: async env => {
        const b = (env.body ?? {}) as { agreement?: string; acks?: Signed<UsageAck>[] };
        const id = String(b.agreement), d = this.own(id, env.from);
        let n = 0;
        for (const a of b.acks ?? []) {
          const r = d.usage[a.seq];
          if (!r || a.record !== usageHash(r) || !ackOk(d.subscriber, a) || d.acks.some(x => x.seq === a.seq)) continue;
          d.acks.push(a); n++;
        }
        this.save(id, d);
        return replyTo(this.node.keys, env, { type: MT.acked, body: { accepted: n } });
      },
      // лимит перерасхода — решение человека, действует сразу; не больше max_cap
      [MT.cap]: async env => {
        const b = (env.body ?? {}) as { agreement?: string; cap?: number };
        const id = String(b.agreement), d = this.own(id, env.from), plan = this.plan(d.plan);
        const cap = Number(b.cap);
        if (!Number.isSafeInteger(cap) || cap < 0 || cap > (plan.max_cap ?? 0)) throw new AccordError('bad_request', 'лимит — от 0 до max_cap тарифа');
        this.save(id, { ...d, cap });
        return replyTo(this.node.keys, env, { type: MT.capSet, body: { cap } });
      },
    };
  }
  /** Поток абонента: записи расхода с after, простои, пороги — сразу, как появились; опроса нет. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT.watch]: (env, send) => {
        const b = (env.body ?? {}) as { agreement?: string; after?: number };
        const id = String(b.agreement), d = this.deal(id);
        if (!d || d.subscriber !== env.from) { send('accord.error', { code: 'forbidden', message: 'это не ваш договор' }); return; }
        let set = this.sinks.get(id); if (!set) this.sinks.set(id, set = new Set());
        set.add(send);
        send('telecom.watching', { agreement: id });
        for (const r of d.usage.slice(Math.max(0, Number(b.after ?? -1) + 1))) send(MT.usage, { record: r } as unknown as Json);
        for (const o of this.outages()) send(MT.outage, { outage: o } as unknown as Json);
        return () => { set!.delete(send); };
      },
    };
  }
}

/** Опубликовать карточку оператора и тарифы в каталоге индексатора (схема telecom). */
export async function publishPlans(o: Operator, indexer: Did, card: { name: string; country: string; kind: 'mobile' | 'home' }) {
  await o.node.publish(indexer, 'telecom', 'telecom.operator', card as unknown as Json);
  for (const p of o.opts.plans) await o.node.publish(indexer, 'telecom', 'telecom.plan', {
    code: p.code, kind: p.kind, zone: p.zone, period_days: Math.max(1, Math.round(p.period_ms / 86_400_000)), fee: p.fee,
    down_mbps: p.speed.down_mbps, up_mbps: p.speed.up_mbps, priority: p.priority, min_down_mbps: p.guarantee.min_down_mbps,
    unlimited: !hasAllowances(p), ...(p.fair_use ? { fair_use_gb: p.fair_use.after_gb } : {}),
  } as unknown as Json);
}
