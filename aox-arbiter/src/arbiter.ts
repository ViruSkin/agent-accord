// Фреймворк арбитра: принимает роль арбитра в соглашениях, ведёт дела по спорам, выносит решение
// подписанным фактом «ruling» — по нему леджер выплачивает сразу. spec: 06
// Арбитр — организация, поэтому он построен на фреймворке узла (aox-node): журнал, паспорт, сделки, подписка на леджер.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  replyTo, AoxError, rolesOf, MT_ARBITER_DISPUTE, MT_ARBITER_EVIDENCE, MT_ARBITER_CASE, MT_ARBITER_WATCH, RULING_EVENT, ARBITER_ROLE,
  tariffFee, lockStake, HttpChannel, request, createEnvelope, subscribeStream, type ArbiterTariff, type StakeReceipt,
  type Did, type HashId, type Json, type MessageHandler, type StreamHandler, type EscrowPlan, type Cond, type Offer, type ArbiterCase, type EscrowUpdate,
} from 'aox-core';
import { Node, type DealBehavior } from '../../aox-node/src/index.ts';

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

export class Arbiter {
  private listeners = new Set<(c: ArbiterCase) => void>();
  private constructor(readonly node: Node) {}

  static async init(dir: string, config: { public_url?: string | null; name?: string; tariff?: ArbiterTariff } = {}): Promise<Arbiter> {
    await Node.init(dir, { public_url: config.public_url ?? null, ...(config.name ? { name: config.name } : {}) });
    writeFileSync(join(dir, 'arbiter.json'), JSON.stringify({ tariff: config.tariff ?? { bp: 0, min: 0, max: 0, currency: 'RUB' } }, null, 2) + '\n');
    return Arbiter.open(dir);
  }

  /** Тариф арбитра: плату за конкретную сделку он считает в котировке от суммы сделки. */
  config(): ArbiterConfig {
    const p = join(this.node.dir, 'arbiter.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as ArbiterConfig : { tariff: { bp: 0, min: 0, max: 0, currency: 'RUB' } };
  }
  static async open(dir: string): Promise<Arbiter> {
    const n = await Node.open(dir);
    mkdirSync(join(dir, 'cases'), { recursive: true });
    return new Arbiter(n);
  }
  get did(): Did { return this.node.did; }
  get casesDir() { return join(this.node.dir, 'cases'); }

  // ---------- аккредитация ----------

  accreditation(): { accreditor: Did; url: string; application_id: string; status: string; stake: StakeReceipt } | null {
    const p = join(this.node.dir, 'accreditation.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  }

  /** Заявка аккредитору: депозит в леджере в его пользу (расписка) и заявка с адресом арбитра. */
  async applyForAccreditation(input: { accreditor: Did; url: string; ledger: { did: Did; url: string }; stake: number; currency: string; name: string }) {
    const pub = this.node.config().public_url;
    if (!pub) throw new Error('не задан public_url арбитра');
    const stake = await lockStake(new HttpChannel(input.ledger.url), this.node.keys, input.ledger.did, { beneficiary: input.accreditor, amount: input.stake, currency: input.currency, purpose: 'arbiter accreditation' });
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
    if (!d || d.status !== 'concluded') throw new AoxError('not_found', 'нет заключённой сделки с нами в роли арбитра');
    const roles = rolesOf(d.agreement.offer, from);
    if (!roles.length) throw new AoxError('forbidden', 'вы не сторона этой сделки');
    return { offer: d.agreement.offer, roles };
  }

  private blank(id: HashId): ArbiterCase { return { agreement: id, status: 'open', opened_by: null, statement: null, opened_at: null, evidence: [], ruling: null }; }

  dispute(from: Did, body: unknown): ArbiterCase {
    const b = body as { agreement?: HashId; statement?: string; data?: Json };
    if (typeof b?.agreement !== 'string' || typeof b.statement !== 'string' || !b.statement.trim()) throw new AoxError('bad_request', '{ agreement, statement }');
    this.deal(b.agreement, from);
    const c = this.case(b.agreement) ?? this.blank(b.agreement);
    if (c.status === 'ruled') throw new AoxError('conflict', 'решение по делу уже вынесено');
    if (!c.opened_by) Object.assign(c, { opened_by: from, statement: b.statement, opened_at: new Date().toISOString() });
    else c.evidence.push({ from, text: b.statement, data: b.data ?? null, at: new Date().toISOString() });
    this.save(c);
    return c;
  }

  evidence(from: Did, body: unknown): ArbiterCase {
    const b = body as { agreement?: HashId; text?: string; data?: Json };
    if (typeof b?.agreement !== 'string' || typeof b.text !== 'string') throw new AoxError('bad_request', '{ agreement, text }');
    this.deal(b.agreement, from);
    const c = this.case(b.agreement) ?? this.blank(b.agreement);
    if (c.status === 'ruled') throw new AoxError('conflict', 'решение по делу уже вынесено');
    c.evidence.push({ from, text: b.text, data: b.data ?? null, at: new Date().toISOString() });
    this.save(c);
    return c;
  }

  /**
   * Вынести решение: сколько выплатить каждой роли (в минимальных единицах). Остаток леджер
   * вернёт плательщику. Решение — подписанный факт ruling; леджер применяет его сразу.
   */
  async rule(id: HashId, r: Ruling) {
    const d = this.node.deals().deal(id);
    if (!d) throw new Error('нет такой сделки');
    if (this.case(id)?.status === 'ruled') throw new Error('решение по делу уже вынесено — оно окончательно');
    const plan = (d.agreement.offer.terms as { payment?: EscrowPlan } | null)?.payment;
    // поля решения — те, из которых план берёт суммы (выплаты ролям, возмещение и т. п.)
    const allowed = new Set<string>();
    for (const p of plan?.payouts ?? []) for (const s of p.amount_from === undefined ? [] : Array.isArray(p.amount_from) ? p.amount_from : [p.amount_from])
      if (s.fact === RULING_EVENT && s.by === ARBITER_ROLE) allowed.add(s.field);
    for (const [role, amount] of Object.entries(r.amounts)) {
      if (!allowed.has(role)) throw new Error(`в плане оплаты нет суммы «${role}» из решения`);
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`${role}: сумма — целое ≥ 0`);
    }
    if (r.forfeit?.some(x => !(x in d.agreement.offer.roles))) throw new Error('forfeit: роли из соглашения');
    const data: Record<string, Json> = { ...r.amounts, reason: r.reason, forfeit: (r.forfeit ?? []) as Json };
    for (const role of allowed) if (!(role in data)) data[role] = 0;   // не указано — не выплачивать
    // плата арбитру — из соглашения: полная, если она там есть
    const own = plan?.payouts.find(p => p.to === ARBITER_ROLE);
    if (own) data[ARBITER_ROLE] = own.cap;
    const view = await this.node.fact(id, RULING_EVENT, data, ARBITER_ROLE);
    const c = this.case(id) ?? this.blank(id);
    this.save({ ...c, status: 'ruled', ruling: data });
    return view;
  }

  // ---------- поведение в сделках и сообщения ----------

  /** Соглашаемся быть арбитром, только если решение арбитра действительно может изменить выплаты. */
  behavior(extra: DealBehavior = {}): DealBehavior {
    const tariff = () => this.config().tariff;
    return {
      ...extra,
      // котировка арбитра — плата за дело для этой сделки по его тарифу (если спор случится)
      async quote(req) {
        const t = tariff();
        const total = (req.body as { total?: { amount?: number; currency?: string } } | null)?.total;
        if (!total || !Number.isSafeInteger(total.amount) || total.currency !== t.currency) throw new AoxError('bad_request', `нужна сумма сделки: { total: { amount, currency: "${t.currency}" } }`);
        return { profile: 'arbiter/v0', terms: { fee: { amount: tariffFee(t, total.amount!), currency: t.currency }, total: total as Json, tariff: t as unknown as Json }, ttlMs: 10 * 60_000 };
      },
      async accept(offer, ctx) {
        if (!ctx.roles.includes(ARBITER_ROLE)) throw new AoxError('forbidden', 'мы в соглашениях только арбитр');
        const plan = (offer.terms as { payment?: EscrowPlan } | null)?.payment;
        if (!plan || !plan.payouts.every(p => hasRuling(p.release))) throw new AoxError('forbidden', 'в плане оплаты решение арбитра должно освобождать каждую выплату');
        const q = ctx.myQuotes[0];
        if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        const f = (q.terms as { fee: { amount: number; currency: string } }).fee;
        const own = plan.payouts.find(p => p.to === ARBITER_ROLE);
        if (f.amount > 0 && (!own || own.cap !== f.amount || plan.currency !== f.currency)) throw new AoxError('forbidden', 'в плане оплаты нет нашей платы по котировке');
        if (extra.accept) await extra.accept(offer, ctx);
      },
      escrow: (u: EscrowUpdate) => {
        // спор, о котором сообщили в леджер, открывает дело, даже если заявления ещё нет
        const ch = u.change;
        if (ch.kind === 'fact' && /disput/.test(ch.fact.event) && !this.case(u.escrow.id)) this.save(this.blank(u.escrow.id));
        if (extra.escrow) return extra.escrow(u);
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
