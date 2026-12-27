// Фреймворк арбитра: принимает роль арбитра в соглашениях, ведёт дела по спорам, выносит решение
// подписанным фактом «ruling» — по нему леджер выплачивает сразу. spec: 06
// Арбитр — организация, поэтому он построен на фреймворке узла (accord-node): журнал, паспорт, сделки, подписка на леджер.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  replyTo, AccordError, rolesOf, MT_ARBITER_DISPUTE, MT_ARBITER_EVIDENCE, MT_ARBITER_CASE, MT_ARBITER_WATCH, RULING_EVENT, ARBITER_ROLE,
  tariffFee, tariffErrors, arbiterRequestTotal, type DealTotal, HttpChannel, request, createEnvelope, subscribeStream, type ArbiterTariff,
  type Did, type HashId, type Json, type MessageHandler, type StreamHandler, type Cond, type Offer, type ArbiterCase, seal,
} from 'accord-core';
import type { DealEvent, PlanPublic, ShieldedAddress } from '../../accord-chain/src/index.ts';

/** Оплата в соглашении: закрытое эскроу сети Accord (план без сумм). */
interface ChainPayment { mode: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress>; currency: string }
const paymentOf = (offer: Offer) => (offer.terms as { payment?: ChainPayment } | null)?.payment;
import { Node, type DealBehavior } from '../../accord-node/src/index.ts';

const fname = (id: string) => id.replace(':', '-');

/** Есть ли в условии выплаты решение арбитра — иначе его решение ничего не изменит. */
function hasRuling(c: Cond): boolean {
  if ('fact' in c && 'by' in c) return c.fact === RULING_EVENT && c.by === ARBITER_ROLE;
  if ('all' in c) return c.all.some(hasRuling);
  if ('any' in c) return c.any.some(hasRuling);
  return false;
}

export interface Ruling {
  /** Сколько выплатить каждой роли и другие суммы из плана (например, indemnity — страховое возмещение); плата арбитру берётся из соглашения. */
  amounts: Record<string, number>;
  /** Чьи залоги удержать: проигравшая сторона оплачивает арбитра. */
  forfeit?: string[];
  reason: string;
}

export interface ArbiterConfig { tariff: ArbiterTariff }
/** Без тарифа — бесплатно при любой сумме. */
const FREE_TARIFF: ArbiterTariff = { currency: 'RUB', brackets: [{ upto: null, fee: 0 }] };

export class Arbiter {
  private listeners = new Set<(c: ArbiterCase) => void>();
  private constructor(readonly node: Node) {}

  static async init(dir: string, config: { public_url?: string | null; name?: string; tariff?: ArbiterTariff } = {}): Promise<Arbiter> {
    const tariff = config.tariff ?? FREE_TARIFF;
    const bad = tariffErrors(tariff);
    if (bad.length) throw new Error(`тариф: ${bad.join('; ')}`);
    await Node.init(dir, { public_url: config.public_url ?? null, ...(config.name ? { name: config.name } : {}) });
    writeFileSync(join(dir, 'arbiter.json'), JSON.stringify({ tariff }, null, 2) + '\n');
    return Arbiter.open(dir);
  }

  /** Тариф арбитра — корзины по сумме сделки: плату за конкретную сделку он называет в котировке. */
  config(): ArbiterConfig {
    const p = join(this.node.dir, 'arbiter.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as ArbiterConfig : { tariff: FREE_TARIFF };
  }
  static async open(dir: string): Promise<Arbiter> {
    const n = await Node.open(dir);
    mkdirSync(join(dir, 'cases'), { recursive: true });
    return new Arbiter(n);
  }
  get did(): Did { return this.node.did; }
  get casesDir() { return join(this.node.dir, 'cases'); }

  // ---------- аккредитация ----------

  accreditation(): { accreditor: Did; url: string; application_id: string; status: string; stake: { id: string } } | null {
    const p = join(this.node.dir, 'accreditation.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  }

  /** Заявка аккредитору: депозит-гарантия в сети Accord в его пользу (открытая операция) и заявка с адресом арбитра. */
  async applyForAccreditation(input: { accreditor: Did; url: string; stake: number; currency: string; name: string }) {
    const pub = this.node.config().public_url;
    if (!pub) throw new Error('не задан public_url арбитра');
    if (!this.node.party) throw new Error('арбитр не подключён к сети Accord');
    const r = await this.node.party.client.send('stake.lock', { beneficiary: input.accreditor, amount: input.stake, currency: input.currency, purpose: 'arbiter accreditation' });
    if (!r.ok) throw new Error(`депозит не заблокирован: ${r.error}`);
    const stake = { id: r.id };
    const res = await request(new HttpChannel(input.url), this.node.keys, createEnvelope(this.node.keys, { to: input.accreditor, type: 'accreditor.apply',
      body: { role: 'arbiter', name: input.name, url: pub, stake } as unknown as Json }), 'accreditor.application');
    const b = res.body as { id: string; status: string };
    const st = { accreditor: input.accreditor, url: input.url, application_id: b.id, status: b.status, stake };
    writeFileSync(join(this.node.dir, 'accreditation.json'), JSON.stringify(st, null, 2) + '\n');
    return st;
  }

  /** Дождаться решения аккредитора — приходит само (accreditor.watch). */
  awaitAccreditation(): Promise<string> {
    const cur = this.accreditation();
    if (!cur) return Promise.reject(new Error('заявка не подавалась'));
    return new Promise((resolve, reject) => {
      let done = false;
      const sub = subscribeStream(cur.url, this.node.keys, cur.accreditor, 'accreditor.watch', { id: cur.application_id }, {
        onEvent: env => {
          const s = (env.body as { status: string }).status;
          if (s === 'pending') return;
          writeFileSync(join(this.node.dir, 'accreditation.json'), JSON.stringify({ ...cur, status: s }, null, 2) + '\n');
          done = true; sub.close(); resolve(s);
        },
        onError: e => { if (!done) reject(e); },
        onClose: () => { if (!done) reject(new Error('соединение закрыто до решения')); },
      });
    });
  }

  // ---------- дела ----------

  case(id: HashId): ArbiterCase | null {
    const p = join(this.casesDir, `${fname(id)}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as ArbiterCase : null;
  }
  cases(): ArbiterCase[] { return readdirSync(this.casesDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(this.casesDir, f), 'utf8')) as ArbiterCase); }
  private save(c: ArbiterCase) { writeFileSync(join(this.casesDir, `${fname(c.agreement)}.json`), JSON.stringify(c, null, 2) + '\n', { mode: 0o600 }); this.emit(c.agreement); }

  /** Изменение дела — подписчикам сразу. Изменения из командной строки приходят через watchCases. */
  onCase(fn: (c: ArbiterCase) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(id: HashId | string) { const c = this.case(id as HashId); if (c) for (const fn of this.listeners) { try { fn(c); } catch { /* */ } } }

  /** Заключённая сделка, где мы арбитр, и роль запрашивающего в ней. */
  private deal(id: HashId, from: Did): { offer: Offer; roles: string[] } {
    const d = this.node.deals().deal(id);
    if (!d || d.status !== 'concluded') throw new AccordError('not_found', 'нет заключённой сделки с нами в роли арбитра');
    const roles = rolesOf(d.agreement.offer, from);
    if (!roles.length) throw new AccordError('forbidden', 'вы не сторона этой сделки');
    return { offer: d.agreement.offer, roles };
  }

  private blank(id: HashId): ArbiterCase { return { agreement: id, status: 'open', opened_by: null, statement: null, opened_at: null, evidence: [], ruling: null }; }

  dispute(from: Did, body: unknown): ArbiterCase {
    const b = body as { agreement?: HashId; statement?: string; data?: Json };
    if (typeof b?.agreement !== 'string' || typeof b.statement !== 'string' || !b.statement.trim()) throw new AccordError('bad_request', '{ agreement, statement }');
    this.deal(b.agreement, from);
    const c = this.case(b.agreement) ?? this.blank(b.agreement);
    if (c.status === 'ruled') throw new AccordError('conflict', 'решение по делу уже вынесено');
    if (!c.opened_by) Object.assign(c, { opened_by: from, statement: b.statement, opened_at: new Date().toISOString() });
    else c.evidence.push({ from, text: b.statement, data: b.data ?? null, at: new Date().toISOString() });
    this.save(c);
    return c;
  }

  evidence(from: Did, body: unknown): ArbiterCase {
    const b = body as { agreement?: HashId; text?: string; data?: Json };
    if (typeof b?.agreement !== 'string' || typeof b.text !== 'string') throw new AccordError('bad_request', '{ agreement, text }');
    this.deal(b.agreement, from);
    const c = this.case(b.agreement) ?? this.blank(b.agreement);
    if (c.status === 'ruled') throw new AccordError('conflict', 'решение по делу уже вынесено');
    c.evidence.push({ from, text: b.text, data: b.data ?? null, at: new Date().toISOString() });
    this.save(c);
    return c;
  }

  /**
   * Вынести решение: сколько выплатить каждой роли (в минимальных единицах). Остаток вернётся тому,
   * кто внёс строку. Решение — факт ruling в сети; суммы в нём — хеши, их открытия получают только те,
   * кого сумма касается (получатель выплаты и тот, кто её обеспечил).
   */
  async rule(id: HashId, r: Ruling) {
    const d = this.node.deals().deal(id);
    if (!d) throw new Error('нет такой сделки');
    if (this.case(id)?.status === 'ruled') throw new Error('решение по делу уже вынесено — оно окончательно');
    const offer = d.agreement.offer, plan = paymentOf(offer)?.plan;
    // поля решения — те, из которых план берёт суммы (выплаты ролям, возмещение и т. п.); кому открыть каждую сумму
    const allowed = new Map<string, Did[]>();
    for (const p of plan?.payouts ?? []) for (const s of p.amount_from === undefined ? [] : Array.isArray(p.amount_from) ? p.amount_from : [p.amount_from])
      if (s.fact === RULING_EVENT && s.by === ARBITER_ROLE) {
        const to = [offer.roles[p.to], offer.roles[p.from_deposit ?? plan!.payer]].filter((x): x is Did => !!x);
        allowed.set(s.field, [...new Set([...(allowed.get(s.field) ?? []), ...to])]);
      }
    for (const [role, amount] of Object.entries(r.amounts)) {
      if (!allowed.has(role)) throw new Error(`в плане оплаты нет суммы «${role}» из решения`);
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`${role}: сумма — целое ≥ 0`);
    }
    if (r.forfeit?.some(x => !(x in offer.roles))) throw new Error('forfeit: роли из соглашения');
    const data: Record<string, Json> = { reason: r.reason, forfeit: (r.forfeit ?? []) as Json };
    const amounts: Record<string, { value: number; to: Did[] }> = {};
    for (const [field, to] of allowed) amounts[field] = { value: r.amounts[field] ?? 0, to };   // не указано — не выплачивать
    const view = await this.node.fact(id, RULING_EVENT, data, ARBITER_ROLE, amounts);
    if (!view.ok) throw new Error(`решение не принято сетью: ${view.error}`);
    const ruling: Record<string, Json> = { ...data, ...r.amounts };
    const c = this.case(id) ?? this.blank(id);
    this.save({ ...c, status: 'ruled', ruling });
    return view;
  }

  // ---------- поведение в сделках и сообщения ----------

  /** Соглашаемся быть арбитром, только если решение арбитра действительно может изменить выплаты. */
  behavior(extra: DealBehavior = {}): DealBehavior {
    const tariff = () => this.config().tariff;
    const self = this;
    return {
      ...extra,
      // котировка арбитра — плата за дело для этой сделки по его тарифу (если спор случится)
      async quote(req) {
        const t = tariff();
        let total: DealTotal;
        try { total = await arbiterRequestTotal(req.body, self.node.keys); } catch (e) { throw new AccordError('bad_request', `сумма сделки: ${(e as Error).message}`); }
        if (total.currency !== t.currency) throw new AccordError('bad_request', `сумма сделки — в валюте ${t.currency}`);
        const fee = tariffFee(t, total.amount);
        if (fee === null) throw new AccordError('forbidden', 'сумма сделки выше нашего тарифа');
        // плата открыта (её сверяют все стороны) и одна на всю корзину — выдаёт только диапазон суммы;
        // сама сумма — только покупателю и нам
        return { profile: 'arbiter/v0', terms: { fee: { amount: fee, currency: t.currency }, total: await seal(total as unknown as Json, [req.from, self.node.did]) as unknown as Json, tariff: t as unknown as Json,
          deal_key: self.node.dealKey(`quote:${req.id}`), pay_to: self.node.payTo() as unknown as Json }, ttlMs: 10 * 60_000 };
      },
      async accept(offer, ctx) {
        if (!ctx.roles.includes(ARBITER_ROLE)) throw new AccordError('forbidden', 'мы в соглашениях только арбитр');
        const p = paymentOf(offer);
        if (!p?.plan || !p.plan.payouts.every(x => hasRuling(x.release))) throw new AccordError('forbidden', 'в плане оплаты решение арбитра должно освобождать каждую выплату');
        const q = ctx.myQuotes[0];
        if (!q) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as { fee: { amount: number; currency: string }; deal_key: Did; pay_to: ShieldedAddress };
        if (qt.fee.amount > 0 && (!p.plan.payouts.some(x => x.to === ARBITER_ROLE) || p.currency !== qt.fee.currency)) throw new AccordError('forbidden', 'в плане оплаты нет нашей платы');
        if (p.keys?.[ARBITER_ROLE] !== qt.deal_key || JSON.stringify(p.pay_to?.[ARBITER_ROLE]) !== JSON.stringify(qt.pay_to)) throw new AccordError('forbidden', 'ключ или адрес арбитра — не из нашей котировки');
        if (extra.accept) await extra.accept(offer, ctx);
      },
      escrow: (e: DealEvent) => {
        // спор, о котором сообщили в сеть, открывает дело, даже если заявления ещё нет
        const f = e.change.fact as { event?: string } | undefined;
        if (e.kind === 'fact' && /disput/.test(f?.event ?? '') && this.node.deals().deal(e.escrow as HashId) && !this.case(e.escrow as HashId)) this.save(this.blank(e.escrow as HashId));
        if (extra.escrow) return extra.escrow(e);
      },
    };
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_ARBITER_DISPUTE]: async env => replyTo(this.node.keys, env, { type: MT_ARBITER_CASE, body: this.dispute(env.from, env.body) as unknown as Json }),
      [MT_ARBITER_EVIDENCE]: async env => replyTo(this.node.keys, env, { type: MT_ARBITER_CASE, body: this.evidence(env.from, env.body) as unknown as Json }),
    };
  }

  /** Поток arbiter.watch: сторона сразу получает текущее состояние дела, затем каждое изменение. */
  streams(): Record<string, StreamHandler> {
    return {
      [MT_ARBITER_WATCH]: (env, send) => {
        const id = String((env.body as { agreement?: unknown } | null)?.agreement ?? '') as HashId;
        this.deal(id, env.from);
        send(MT_ARBITER_CASE, (this.case(id) ?? this.blank(id)) as unknown as Json);
        return this.onCase(c => { if (c.agreement === id) send(MT_ARBITER_CASE, c as unknown as Json); });
      },
    };
  }
}
