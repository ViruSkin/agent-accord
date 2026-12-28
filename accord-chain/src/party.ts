// Сторона сделки в сети Accord: закрытый кошелёк, одноразовые ключи сделок, свои строки эскроу,
// факты со скрытыми суммами. «Забирает тот, кому положено»: как только сеть отметила строку
// «к выплате» (мы — получатель) или «к возврату» (мы её внесли), сторона сама её забирает.
// ADR 0009 п. 21, ADR 0010.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keyPairFromSeed, generateKeyPair, toB64u, fromB64u, signFact, canonicalString, hashId, type Did, type Json, type KeyPair, type Fact, type ClosureCert } from 'accord-core';
import { ChainClient, type TxResult } from './client.ts';
import { Wallet, commitAmount, type SumOpening, type LineOpening, type ShieldedAddress } from './wallet.ts';
import { decryptFor, encryptFor, type NoteCipher } from './notes.ts';
import { signTx } from './tx.ts';
import { newTicketSecret, signHiddenReview } from './review-hidden.ts';
import { hex, proveGroupSum } from './zk.ts';
import type { LineState, PlanPublic, TaxRate } from './state.ts';

export interface DealLine { index: number; payout: number; funder: string; cm: string; state: LineState; src_cm: string; opening: LineOpening | null;
  /** Строка ушла скрытым переносом (ADR 0095): лист в дереве записей, его номер, срок, назначение (commit). */
  hidden?: { leaf: string; pool_index: number; until: number; commit: string } }
export interface DealView { id: string; plan: PlanPublic; keys: Record<string, Did>; lines: DealLine[]; facts: Fact[]; closed: boolean; closure: Json | null;
  /** Залоги ролей: доказанная сетью нижняя граница суммы (сама сумма скрыта). */ deposits?: { role: string; min: number }[]; /** Время блокировки (от него считаются сроки плана). */ funded_at?: number }
/** Событие сделки для приложения стороны: изменение в сети и, если оно про строку, сама строка. */
export interface DealEvent { escrow: string; kind: string; change: Record<string, Json>; line?: DealLine }

const ZERO = hex(0n);
interface Saved { keys: Record<string, string>; bind: Record<string, string>;
  /** Условия оплаты из соглашения (канонический { plan, keys }): по ним сверяется открытие сделки в сети. */
  expect?: Record<string, string>; openings: Record<string, LineOpening[]>; amounts: Record<string, { value: number; blind: string }>;
  /** Билеты скрытого отзыва: сделка → секрет и о ком (spec 07 §Скрытый отзыв). */
  tickets?: Record<string, { secret: string; subject: Did; role: string }>;
  /** Наши строки, уведённые скрытым переносом и ещё не перенесённые: к сроку — назад себе (переживает перезапуск). */
  hidden?: Record<string, { escrow: string; opening: LineOpening; pool_index: number; until: number; commit: string }>;
  /** Строки, чей лист уже потрачен (перенесён или возвращён). */
  hidden_done?: Record<string, true>;
  /** Сделки, о закрытии которых мы знаем: при запуске их итог не спрашиваем. */
  closed?: Record<string, true> }

export class Party {
  private saved: Saved = { keys: {}, bind: {}, openings: {}, amounts: {} };
  private deals = new Map<string, DealView>();
  /** Сделки стороны (id эскроу): открытые и закрытые с подключения. */
  dealIds(): string[] { return [...this.deals.keys()]; }
  private listeners = new Set<(e: DealEvent) => void>();
  private claiming = new Set<string>();
  /** Доказательства одной стороны строятся по очереди. */
  private claimQueue: Promise<unknown> = Promise.resolve();
  private queue: Promise<void> = Promise.resolve();

  private constructor(readonly dir: string, readonly keys: KeyPair, readonly client: ChainClient, readonly wallet: Wallet) {}

  /**
   * Оплата со счёта в банке (spec 12 §Счёт в банке-эмитенте, ADR 0102): чего не хватает в кошельке для блокировки или
   * залога, сторона просит выпустить из своего счёта в банке-эмитенте прямо в момент операции. Не задано — платим из
   * кошелька как есть.
   */
  funding: ((need: number, currency: string) => Promise<void>) | null = null;
  /** Хватает ли в кошельке amount; нет — пополнить недостающее из банка и дождаться записи в кошельке. */
  private async ensure(amount: number, currency: string) {
    const have = this.wallet.balance(currency);
    if (have >= amount || !this.funding) return;
    await this.funding(amount - have, currency);
    await this.wallet.waitBalance(currency, amount);
  }

  /** Подключиться к узлу сети: снимок кошелька и открытых сделок, дальше — по подписке. */
  /**
   * prepare — до снимка сделок: записать условия, которых ждём (expectTerms), и привязать ключи сделок, принятых без связи.
   * Иначе сделку, открытую в сети с чужим планом, пока нас не было, снимок принял бы раньше, чем мы узнали условия.
   */
  static async open(o: { dir: string; keys: KeyPair; url: string; chain: string; of?: Party; prepare?: (p: Party) => void }): Promise<Party> {
    mkdirSync(o.dir, { recursive: true });
    const client = await ChainClient.connect(o.url, o.keys, o.chain);
    const wallet = new Wallet(o.keys, o.of?.wallet ?? null);
    const p = new Party(o.dir, o.keys, client, wallet);
    const f = join(o.dir, 'party.json');
    if (existsSync(f)) p.saved = JSON.parse(readFileSync(f, 'utf8')) as Saved;
    o.prepare?.(p);
    client.on(e => { if (e.kind === 'pescrow') p.enqueue(e.id as string, e.change as Record<string, Json>); });
    await wallet.attach(client);
    for (const s of client.pescrows as { id: string; plan: PlanPublic; keys: Record<string, Did>; facts: { fact: Fact }[]; deposits?: { role: string; amount: number }[]; lines: { cm: string; payout: number; funder: string; state: LineState; src_cm: string; opening: NoteCipher | null; payer_opening?: NoteCipher | null }[] }[]) {
      p.enqueue(s.id, { kind: 'opened', plan: s.plan as never, keys: s.keys, lines: s.lines.map((l, index) => ({ index, payout: l.payout, funder: l.funder, cm: l.cm, opening: l.opening, ...(l.payer_opening ? { payer_opening: l.payer_opening } : {}) })) as never });
      s.facts.forEach(f => p.enqueue(s.id, { kind: 'fact', fact: f.fact as never, openings: {} }));
      (s.deposits ?? []).forEach(d => p.enqueue(s.id, { kind: 'deposit', role: d.role, min: d.amount, lines: [] }));
      s.lines.forEach((l, index) => { if (l.state !== 'locked') p.enqueue(s.id, { kind: l.state, index, cm: l.cm, src_cm: l.src_cm }); });
    }
    await p.queue;
    await p.recoverHidden();
    await p.recoverClosed();
    return p;
  }

  get did(): Did { return this.keys.did; }
  get address(): ShieldedAddress { return this.wallet.address; }
  on(fn: (e: DealEvent) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  /**
   * Снимок открытых сделок — теми же событиями, что шли бы по подписке: открытие, наши строки, факты, состояния строк.
   * Подписчику после подключения (перезапуска) — то, что произошло, пока его не было; повтор он ДОЛЖЕН переносить.
   */
  replay(fn: (e: DealEvent) => void) {
    for (const d of this.deals.values()) {
      if (d.closed) continue;
      const ev = (kind: string, change: Record<string, Json>, line?: DealLine) => { try { fn({ escrow: d.id, kind, change, ...(line ? { line } : {}) } as DealEvent); } catch { /* */ } };
      ev('opened', { kind: 'opened', plan: d.plan as unknown as Json, keys: d.keys as unknown as Json });
      for (const l of d.lines) if (l?.opening) ev('line', { kind: 'line' }, l);
      for (const f of d.facts) ev('fact', { kind: 'fact', fact: f as unknown as Json });
      for (const x of d.deposits ?? []) ev('deposit', { kind: 'deposit', role: x.role, min: x.min, lines: [] });
      for (const l of d.lines) if (l && l.state !== 'locked') ev(l.state, { kind: l.state, index: l.index, cm: l.cm, src_cm: l.src_cm }, l);
    }
    // закрылись, пока нас не было: только итог
    for (const [escrow, closure] of this.missed) { try { fn({ escrow, kind: 'closed', change: { kind: 'closed', closure } } as DealEvent); } catch { /* */ } }
  }
  deal(escrow: string): DealView | undefined { return this.deals.get(escrow); }
  /** Наши строки в сделке: те, где мы получатель или где мы их внесли. */
  myLines(escrow: string): DealLine[] { return this.deals.get(escrow)?.lines.filter(l => l.opening) ?? []; }
  /** Открытие скрытой суммы, если оно нам известно. */
  amount(cm: string) { return this.saved.amounts[cm] ?? null; }

  private persist() { writeFileSync(join(this.dir, 'party.json'), JSON.stringify(this.saved, null, 2) + '\n', { mode: 0o600 }); }

  // ---------- одноразовые ключи сделок ----------
  /** Ключ сделки по ссылке (например, id котировки): новый или уже выданный. */
  dealKey(ref: string): KeyPair {
    let s = this.saved.keys[ref];
    if (!s) { s = toB64u(crypto.getRandomValues(new Uint8Array(32))); this.saved.keys[ref] = s; this.persist(); }
    return keyPairFromSeed(fromB64u(s));
  }
  /** Котировка стала сделкой: ключ по ссылке теперь ключ этой сделки. */
  bind(ref: string, escrow: string) { this.saved.bind[escrow] = ref; this.persist(); }
  /** Привязать к сделке ключ, который мы выдали раньше (по did ключа). false — ключ не наш. */
  bindKey(did: Did, escrow: string): boolean {
    for (const ref of Object.keys(this.saved.keys)) if (this.dealKey(ref).did === did) { this.bind(ref, escrow); return true; }
    return false;
  }
  /** Условия оплаты из соглашения: сделку, открытую в сети с другим планом или ключами, сторона не признаёт (spec 05 §Сеть). */
  expectTerms(escrow: string, payment: { plan: Json; keys: Record<string, Did> }) {
    const want = canonicalString({ plan: payment.plan, keys: payment.keys });
    (this.saved.expect ??= {})[escrow] = want;
    this.persist();
    // сделка уже пришла из сети, а условия мы узнали только сейчас: не по соглашению — забыть её
    const d = this.deals.get(escrow);
    if (d && canonicalString({ plan: d.plan as unknown as Json, keys: d.keys as unknown as Json }) !== want) {
      this.deals.delete(escrow);
      this.emit({ escrow, kind: 'mismatch', change: { kind: 'opened', plan: d.plan as unknown as Json, keys: d.keys as unknown as Json } });
    }
  }
  /** Секрет ключа роли сделки — чтобы выдать его устройству сотрудника (spec 01 §Сотрудники организации). */
  dealSeed(escrow: string): string {
    const ref = this.saved.bind[escrow];
    if (!ref) throw new Error('у нас нет ключа этой сделки');
    this.dealKey(ref);
    return this.saved.keys[ref]!;
  }
  keyFor(escrow: string): KeyPair {
    const ref = this.saved.bind[escrow];
    if (!ref) throw new Error('у нас нет ключа этой сделки');
    return this.dealKey(ref);
  }

  // ---------- деньги в сделку ----------
  /** Плательщик блокирует свои выплаты (строки получателям). Открытия едут получателям в самой операции. */
  /** cond — скрытое условие блокировки (сумма не меньше, валюта, соль): вес сделки в группе по сумме (spec 12 §Группы). */
  async lock(escrow: string, o: { plan: PlanPublic; keys: Record<string, Did>; currency: string; lines: { cap: number; to: ShieldedAddress }[]; cond?: { min: number; salt: string }; seal?: boolean }): Promise<TxResult> {
    await this.ensure(o.lines.reduce((s, l) => s + l.cap, 0), o.currency);
    const r = await this.wallet.lockEscrow(this.keyFor(escrow), { escrow, ...o });
    if (r.ok) this.keepOpenings(escrow, r.openings);
    return r;
  }
  /** Открытие нашей строки (для передачи получателю позже, например, при раскрытии заявки). */
  opening(escrow: string, line: number): LineOpening | null { return this.deals.get(escrow)?.lines[line]?.opening ?? null; }
  /**
   * Открытие строки, переданное нам позже (не в операции блокировки): сверить со строкой в сети и сохранить. Строку,
   * которую сеть уже отметила к выплате, — забрать.
   */
  learnOpening(escrow: string, op: LineOpening): boolean {
    const d = this.deals.get(escrow), l = d?.lines.find(x => x?.cm === op.cm);
    if (!d || !l || op.escrow !== escrow || !Wallet.checkOpening(op, l.cm)) return false;
    if (!l.opening) { l.opening = op; (this.saved.openings[escrow] ??= []).push(op); this.persist(); if (l.state !== 'locked' && l.state !== 'claimed') void this.autoClaim(d, l); }
    return true;
  }
  /** Залог роли: строки под выплаты, которые она обеспечивает. */
  /** cond — скрытое условие залога из плана (ADR 0087): сумма не меньше min, валюта залога, соль из соглашения. */
  async deposit(escrow: string, role: string, currency: string, lines: { payout: number; cap: number; to: ShieldedAddress }[], cond?: { min: number; salt: string }): Promise<TxResult> {
    await this.ensure(lines.reduce((s, l) => s + l.cap, 0), currency);
    const r = await this.wallet.depositEscrow(this.keyFor(escrow), { escrow, role, currency, lines, ...(cond ? { cond } : {}) });
    if (r.ok) this.keepOpenings(escrow, r.openings);
    return r;
  }
  /**
   * Перенести нашу строку исходной сделки в сделку назначения (ADR 0094): открыть её (план, ключи) или внести залог роли.
   * Подписывает наш ключ роли в сделке назначения (bind до вызова).
   */
  async move(from: { escrow: string; line: number }, to: { escrow: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string }, lines: { payout: number; cap: number; to: ShieldedAddress }[], cond?: { min: number; salt: string }): Promise<TxResult> {
    const d = this.deals.get(from.escrow), l = d?.lines[from.line];
    if (!l?.opening) throw new Error('у нас нет открытия этой строки');
    const r = await this.wallet.moveLine(this.keyFor(to.escrow), { from: { ...from, opening: l.opening }, to, lines, ...(cond ? { cond } : {}) });
    if (r.ok) { this.keepOpenings(to.escrow, r.openings); this.keepOpenings(from.escrow, [r.rem]); }
    return r;
  }
  /**
   * Трата по доверенности (ADR 0097): мы — получатель строки, выплата которой разрешает трату получателем; переносим её в
   * сделку назначения, названную фактом. Подписывает наш ключ в сделке назначения (bind до вызова). Деньги остаются
   * плательщика: возврат по строкам назначения и остатку придёт ему.
   */
  async spend(from: { escrow: string; line: number }, to: { escrow: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string }, lines: { payout: number; cap: number; to: ShieldedAddress }[], cond?: { min: number; salt: string }): Promise<TxResult> {
    const l = this.deals.get(from.escrow)?.lines[from.line];
    if (!l?.opening) throw new Error('у нас нет открытия этой строки');
    const r = await this.wallet.spendLine(this.keyFor(to.escrow), { from: { ...from, opening: l.opening }, to, lines, ...(cond ? { cond } : {}) });
    if (r.ok) { this.keepOpenings(to.escrow, r.openings); this.keepOpenings(from.escrow, [r.rem]); }
    return r;
  }
  /**
   * Скрытый перенос нашей строки (ADR 0095): факт исходной сделки увёл её в дерево записей; переносим в сделку
   * назначения, которую знаем от стороны (escrow, terms, salt — их хеш назвал факт). back — после срока: всё себе
   * (to = null: назначение знать не нужно).
   * Подписывает наш ключ в сделке назначения (bind до вызова); назад — одноразовый ключ.
   */
  async moveHidden(from: { escrow: string; line: number }, to: { escrow: string; terms: string; salt: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string } | null,
    lines: { payout: number; cap: number; to: ShieldedAddress }[], o: { cond?: { min: number; salt: string }; back?: boolean } = {}): Promise<TxResult> {
    const l = this.deals.get(from.escrow)?.lines[from.line];
    if (!l?.opening) throw new Error('у нас нет открытия этой строки');
    if (!l.hidden) throw new Error('строка не уведена скрытым переносом');
    const signer = o.back || !to ? generateKeyPair() : this.keyFor(to.escrow);
    const r = await this.wallet.moveHidden(signer, { opening: l.opening, leaf: { index: l.hidden.pool_index, until: l.hidden.until, commit: l.hidden.commit }, to, lines, ...(o.cond ? { cond: o.cond } : {}), ...(o.back ? { back: true } : {}) });
    if (r.ok && to && r.openings.length) this.keepOpenings(to.escrow, r.openings);
    if (r.ok || /потрачена/.test(r.error ?? '')) this.hiddenDone(l.opening.cm);
    return r;
  }
  // ---------- скрытый перенос: возврат к сроку (ADR 0095) ----------
  private backTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Наша строка ушла в дерево: запомнить и поставить разовый триггер на срок — не перенесли, значит назад себе. */
  private keepHidden(escrow: string, op: LineOpening, h: { pool_index: number; until: number; commit: string }) {
    if (op.payer.owner !== this.wallet.address.owner || this.saved.hidden_done?.[op.cm]) return;
    (this.saved.hidden ??= {})[op.cm] = { escrow, opening: op, ...h };
    this.persist();
    this.armBack(op.cm);
  }
  private armBack(cm: string, delay?: number) {
    const h = this.saved.hidden?.[cm];
    if (!h || this.closed) return;
    clearTimeout(this.backTimers.get(cm));
    this.backTimers.set(cm, setTimeout(() => void this.takeBack(cm), delay ?? Math.max(0, h.until - Date.now()) + 1500));
  }
  private hiddenDone(cm: string) {
    clearTimeout(this.backTimers.get(cm)); this.backTimers.delete(cm);
    delete this.saved.hidden?.[cm]; (this.saved.hidden_done ??= {})[cm] = true; this.persist();
  }
  private backTries = new Map<string, number>();
  private async takeBack(cm: string) {
    const h = this.saved.hidden?.[cm];
    if (!h) return;
    const r = await this.wallet.moveHidden(generateKeyPair(), { opening: h.opening, leaf: { index: h.pool_index, until: h.until, commit: h.commit }, to: null, lines: [], back: true })
      .catch(e => ({ ok: false, error: (e as Error).message }));
    if (r.ok || /потрачена/.test(r.error ?? '')) { this.hiddenDone(cm); if (r.ok) this.emit({ escrow: h.escrow, kind: 'taken_back', change: { cm } }); return; }
    // часы сети чуть позади наших: срок ещё не наступил по её времени — ещё раз, немного позже (не больше пяти раз)
    const n = (this.backTries.get(cm) ?? 0) + 1;
    this.backTries.set(cm, n);
    if (n < 5 && /после срока/.test(r.error ?? '')) this.armBack(cm, 2000 * n);
  }
  /**
   * После запуска: строки, уведённые, пока нас не было (сделка уже закрыта — события не будет), находим по хешам своих
   * строк одним запросом к сети; уже известные — снова ставим на срок.
   */
  /** Закрылись, пока нас не было: сделка → закрытие (событие «closed» отдаёт replay). */
  private missed = new Map<string, Json>();
  /**
   * После запуска: наши сделки, которых нет среди открытых и о закрытии которых мы не знаем, — их итог одним запросом
   * к сети (пачками по 100). Закрытые без нас приходят подписчику событием «closed» в replay.
   */
  private async recoverClosed() {
    const ids = [...new Set([...Object.keys(this.saved.bind), ...Object.keys(this.saved.openings)])].filter(id => !this.deals.has(id) && !this.saved.closed?.[id]);
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100);
      const u = new URL('/closed', this.client.url); u.searchParams.set('ids', part.join(','));
      const got = await fetch(u).then(r => r.json() as Promise<Record<string, Json | null>>).catch(() => ({} as Record<string, Json | null>));
      for (const id of part) { const c = got[id]; if (c) { this.missed.set(id, c); (this.saved.closed ??= {})[id] = true; } }
    }
    this.persist();
  }
  /** Итог сделки, закрывшейся, пока нас не было (null — не знаем). */
  missedClosure(escrow: string): Json | null { return this.missed.get(escrow) ?? null; }

  private async recoverHidden() {
    const mine = Object.entries(this.saved.openings).flatMap(([escrow, ops]) => ops.filter(o => o.payer.owner === this.wallet.address.owner && !this.saved.hidden?.[o.cm] && !this.saved.hidden_done?.[o.cm]).map(o => ({ escrow, o })));
    for (let i = 0; i < mine.length; i += 100) {
      const part = mine.slice(i, i + 100);
      const u = new URL('/hidden', this.client.url); u.searchParams.set('cm', part.map(x => x.o.cm).join(','));
      const got = await fetch(u).then(r => r.json() as Promise<Record<string, { commit: string; until: number; pool_index: number } | null>>).catch(() => ({} as Record<string, null>));
      for (const x of part) { const h = got[x.o.cm]; if (h) (this.saved.hidden ??= {})[x.o.cm] = { escrow: x.escrow, opening: x.o, ...h }; }
    }
    this.persist();
    for (const cm of Object.keys(this.saved.hidden ?? {})) this.armBack(cm);
  }

  private keepOpenings(escrow: string, ops: LineOpening[]) {
    (this.saved.openings[escrow] ??= []).push(...ops);
    this.persist();
    const d = this.deals.get(escrow);
    // сеть могла уже отметить строку «к выплате» или «к возврату», пока мы ждали итога своей операции
    if (d) for (const l of d.lines) if (l && !l.opening) { l.opening = ops.find(o => o.cm === l.cm) ?? null; if (l.opening && l.state !== 'locked' && l.state !== 'claimed') void this.autoClaim(d, l); }
  }

  /**
   * Факт сделки, подписанный ключом роли. amounts — скрытые суммы: в данные кладётся хеш, открытие
   * шифруется для тех, кому сумма нужна (получателю и плательщику). commit — хеш, который уже показали другой стороне в акте.
   */
  async fact(escrow: string, role: string, event: string, data: Record<string, Json> = {}, amounts: Record<string, { value: number; to: Did[]; commit?: SumOpening }> = {}): Promise<TxResult> {
    const key = this.keyFor(escrow);
    const openings: Record<string, NoteCipher[]> = {};
    const d = { ...data };
    for (const [field, a] of Object.entries(amounts)) {
      const c = a.commit ?? commitAmount(a.value);
      if (c.value !== a.value) throw new Error(`${field}: хеш — другой суммы`);
      d[field] = c.cm;
      this.saved.amounts[c.cm] = { value: c.value, blind: c.blind };
      openings[field] = await Promise.all([...new Set(a.to)].map(to => encryptFor({ cm: c.cm, value: c.value, blind: c.blind }, to)));
    }
    this.persist();
    const fact = signFact(key, { agreement: escrow as never, role, event, data: d as Json });
    return this.client.sendTx(signTx(key, { chain: this.client.chain, type: 'shield.escrow.fact', body: { fact, openings } as unknown as Json }));
  }

  // ---------- группы с порогом (spec 12 §Группы, ADR 0088) ----------

  /**
   * Открыть группу своим ключом (организатор — организация с паспортом: сеть видит, чья группа и сколько в ней сделок,
   * но не участников и не суммы). id — от нашего ключа и ref: повтор с тем же ref — та же группа. В момент decide_at
   * сеть решит итог.
   */
  async openGroup(ref: string, o: { min: number; max: number; decide_at: number; target?: number; currency?: string }): Promise<TxResult & { group: string }> {
    const group = Party.groupId(this.did, ref);
    const r = await this.client.sendTx(signTx(this.keys, { chain: this.client.chain, type: 'group.open', body: { group, ...o } as unknown as Json }));
    return { ...r, group };
  }
  static groupId(owner: Did, ref: string): string { return hashId({ group: ref, owner }); }
  /** Допустить сделку в группу (только организатор): после проверки оплаты. Операция — из запаса этой сделки. */
  joinGroup(group: string, escrow: string): Promise<TxResult> {
    return this.client.sendTx(signTx(this.keys, { chain: this.client.chain, type: 'group.join', body: { group, escrow } as unknown as Json }));
  }
  /**
   * Доказать сумму пачки группы (группа по сумме): взносы — сделки группы с наименьшей суммой и солью скрытого условия
   * их блокировки (до GROUP_N); сумма не меньше порога пачки floor. Сеть видит только хеши условий и порог.
   */
  async proveGroupSum(group: string, items: { escrow: string; min: number; salt: string }[], currency: string, floor: number, batch = 0): Promise<TxResult> {
    const { proof, inputs } = await proveGroupSum(items, currency, floor);
    return this.client.sendTx(signTx(this.keys, { chain: this.client.chain, type: 'group.sum', body: { group, batch, members: items.map(i => i.escrow), proof, inputs } as unknown as Json }));
  }

  // ---------- скрытый отзыв (spec 07 §Скрытый отзыв, ADR 0064) ----------

  /**
   * Внести билет по закрытой сделке: лист в дерево того, о ком будет отзыв. СЛЕДУЕТ делать при закрытии, а отзыв
   * писать позже: чем больше билетов в дереве к моменту отзыва, тем меньше по нему видно автора.
   * link — привязка ключа сделки той стороны (котировка с deal_key_proof или DealKeyBinding).
   */
  async ticket(escrow: string, o: { role: string; subjectRole: string; subject: Did; link: Json }): Promise<TxResult> {
    if (this.saved.tickets?.[escrow]) return { id: '' as never, ok: true, error: null, height: 0 };
    const key = this.keyFor(escrow), t = newTicketSecret();
    const r = await this.client.sendTx(signTx(key, { chain: this.client.chain, type: 'review.ticket', body: { escrow, role: o.role, subject_role: o.subjectRole, subject: o.subject, link: o.link, secret_hash: t.secret_hash } as unknown as Json }));
    if (r.ok) { (this.saved.tickets ??= {})[escrow] = { secret: t.secret, subject: o.subject, role: o.subjectRole }; this.persist(); }
    return r;
  }
  hasTicket(escrow: string): boolean { return !!this.saved.tickets?.[escrow]; }
  /** Скрытый отзыв по билету сделки: подписан свежим ключом, доказательство не называет сделку. */
  async hiddenReview(escrow: string, o: { rating: number; text: string; key: KeyPair; minSet?: number }) {
    const t = this.saved.tickets?.[escrow];
    if (!t) throw new Error('по этой сделке нет билета: сначала ticket()');
    return signHiddenReview(this.client.url, { secret: t.secret, subject: t.subject, rating: o.rating, text: o.text, key: o.key, ...(o.minSet !== undefined ? { minSet: o.minSet } : {}) });
  }

  // ---------- события сети ----------
  private enqueue(escrow: string, ch: Record<string, Json>) {
    this.queue = this.queue.then(() => this.apply(escrow, ch)).catch(() => { /* испорченное событие не ломает сторону */ });
  }

  private emit(e: DealEvent) { for (const fn of this.listeners) { try { fn(e); } catch { /* */ } } }

  private async apply(escrow: string, ch: Record<string, Json>) {
    let d = this.deals.get(escrow);
    const kind = ch.kind as string;
    const addLines = async (raw: { index: number; payout: number; funder: string; cm: string; opening: NoteCipher | null; payer_opening?: NoteCipher | null }[]) => {
      for (const l of raw) {
        if (!d || d.lines[l.index]) continue;
        let op = (this.saved.openings[escrow] ?? []).find(o => o.cm === l.cm) ?? null;
        // открытие — получателю; плательщику — когда строку создал не он (трата по доверенности, ADR 0097)
        for (const c of [l.opening, l.payer_opening]) {
          if (op || !c) continue;
          const x = await decryptFor<LineOpening>(c, this.keys);
          if (x && x.cm === l.cm && Wallet.checkOpening(x, l.cm)) { op = x; (this.saved.openings[escrow] ??= []).push(x); this.persist(); }
        }
        // пока ждали расшифровку, итог нашей же операции мог сохранить открытие этой строки
        op ??= (this.saved.openings[escrow] ?? []).find(o => o.cm === l.cm) ?? null;
        d.lines[l.index] = { index: l.index, payout: l.payout, funder: l.funder, cm: l.cm, state: 'locked', src_cm: ZERO, opening: op };
        if (op) this.emit({ escrow, kind: 'line', change: ch, line: d.lines[l.index]! });
      }
    };
    if (kind === 'opened') {
      if (d) return;
      // открыто не по соглашению (свой ключ на роли арбитра, другой план) — это не наша сделка: не исполняем
      const want = this.saved.expect?.[escrow];
      if (want !== undefined && canonicalString({ plan: ch.plan, keys: ch.keys }) !== want) { this.emit({ escrow, kind: 'mismatch', change: ch }); return; }
      d = { id: escrow, plan: ch.plan as unknown as PlanPublic, keys: ch.keys as Record<string, Did>, lines: [], facts: [], closed: false, closure: null, ...(typeof ch.funded_at === 'number' ? { funded_at: ch.funded_at } : {}) };
      this.deals.set(escrow, d);
      await addLines(ch.lines as never);
    } else if (!d) return;
    else if (kind === 'moved') {
      const l = d.lines[ch.index as number];
      if (l) l.state = 'claimed';
      await addLines(ch.lines as never);
    }
    else if (kind === 'hidden') {
      for (const x of (ch.lines ?? []) as unknown as { index: number; leaf: string; pool_index: number }[]) {
        const l = d.lines[x.index];
        if (!l) continue;
        l.state = 'claimed'; l.hidden = { leaf: x.leaf, pool_index: x.pool_index, until: Number(ch.until), commit: String(ch.commit) };
        if (l.opening) this.keepHidden(escrow, l.opening, l.hidden);
        this.emit({ escrow, kind, change: ch, line: l });
      }
      return;
    }
    else if (kind === 'deposit') { await addLines(ch.lines as never); (d.deposits ??= []).push({ role: String(ch.role), min: Number(ch.min ?? 0) }); }
    else if (kind === 'fact') {
      const f = ch.fact as unknown as Fact;
      if (!d.facts.some(x => x.sig === f.sig)) d.facts.push(f);
      for (const list of Object.values((ch.openings ?? {}) as unknown as Record<string, NoteCipher[]>)) for (const c of list) {
        const x = await decryptFor<{ cm: string; value: number; blind: string }>(c, this.keys);
        if (x && typeof x.cm === 'string') { this.saved.amounts[x.cm] = { value: x.value, blind: x.blind }; this.persist(); }
      }
      // скрытая сумма могла быть нужна, чтобы забрать уже разрешённую строку
      for (const l of d.lines) if (l?.state === 'released') void this.autoClaim(d, l);
    } else if (kind === 'released' || kind === 'refundable' || kind === 'claimed') {
      const l = d.lines[ch.index as number];
      if (l) { l.state = kind as LineState; if (typeof ch.src_cm === 'string') l.src_cm = ch.src_cm; }
      if (l && kind !== 'claimed') void this.autoClaim(d, l);
    } else if (kind === 'closed') { d.closed = true; d.closure = (ch.closure ?? null) as Json; (this.saved.closed ??= {})[escrow] = true; this.persist(); }
    this.emit({ escrow, kind, change: ch, ...(typeof ch.index === 'number' && d.lines[ch.index] ? { line: d.lines[ch.index]! } : {}) });
  }

  /**
   * Тайное голосование (ADR 0100): голос от одноразового ключа с меткой паспорта — один паспорт, один голос. Паспорт
   * должен быть внесён в список сети (enroll). Итог — событием сети в момент срока или /ballot.
   */
  async vote(ballot: string, choice: number): Promise<TxResult> { return this.client.sendTx(await this.wallet.voteTx(ballot, choice)); }

  /** Забрать свою строку: выплату — если мы получатель, возврат — если мы её внесли. */
  private async autoClaim(d: DealView, l: DealLine) {
    const op = l.opening;
    if (!op || this.claiming.has(l.cm)) return;
    const me = this.address.owner;
    let mode: 0 | 1 | null = null;
    if (l.state === 'released' && op.recipient.owner === me) mode = 0;
    if (l.state === 'refundable' && op.payer.owner === me) mode = 1;
    if (mode === null) return;
    let src: { value: number; blind: string } | undefined;
    if (mode === 0 && l.src_cm !== ZERO) { const a = this.saved.amounts[l.src_cm]; if (!a) return; src = a; }   // ждём открытия суммы
    this.claiming.add(l.cm);
    let key: KeyPair;
    try { key = this.keyFor(d.id); } catch { key = this.keys; }
    // облагаемая выплата (ADR 0099): таблица ставок — разовым запросом к сети в момент получения
    const taxed = !!d.plan.payouts[l.payout]?.tax;
    const run = async () => {
      const tax = taxed ? await fetch(new URL('/tax', this.client.url)).then(r => r.json() as Promise<TaxRate[]>) : undefined;
      return this.wallet.claimLine(key, { opening: op, line: l.index, mode: mode!, ...(src ? { src } : {}), ...(tax ? { tax } : {}) });
    };

    this.inFlight++;
    const job = this.claimQueue.then(async () => {
      const safe = () => run().catch(e => ({ ok: false, error: (e as Error).message }) as TxResult);
      let r = await safe();
      if (!r.ok && !/уже забрали/.test(r.error ?? '')) r = await safe();      // один повтор: сбой сети или узла
      if (!r.ok && !/уже забрали/.test(r.error ?? '')) { this.claiming.delete(l.cm); console.error(`строка ${l.index} сделки ${d.id.slice(7, 15)}: ${r.error}`); }
    });
    this.claimQueue = job.catch(() => {});
    await job.catch(() => {});
    this.inFlight--;
    for (const c of this.idleChecks) c();
  }

  /** Сеть, как её видит наш узел: did сети и текущие валидаторы (для проверки справок, spec 07). */
  async trustedChain(): Promise<{ chain: Did; validators: Did[] }> {
    const s = await (await fetch(new URL('/status', this.client.url))).json() as { ledger: Did; validators: Did[] };
    return { chain: s.ledger, validators: s.validators };
  }

  /** Справка о закрытии сделки — закрытие, подписанное валидаторами сети (для отзывов, spec 07). */
  async closureCert(escrow: string): Promise<ClosureCert> {
    const res = await fetch(new URL(`/closure?id=${encodeURIComponent(escrow)}`, this.client.url));
    if (!res.ok) throw new Error('сделка ещё не закрыта');
    return await res.json() as ClosureCert;
  }

  /** Сколько строк нам ещё положено забрать (разрешены, но не забраны) и сколько забираем сейчас. */
  pending(): number {
    const me = this.address.owner;
    let n = this.inFlight;
    for (const d of this.deals.values()) for (const l of d.lines) {
      if (!l?.opening || this.claiming.has(l.cm)) continue;
      if ((l.state === 'released' && l.opening.recipient.owner === me && (l.src_cm === ZERO || this.saved.amounts[l.src_cm])) || (l.state === 'refundable' && l.opening.payer.owner === me)) n++;
    }
    return n;
  }
  /** Дождаться, пока все положенные нам строки забраны и кошелёк увидел их записи (по событиям, без опроса). */
  idle(): Promise<void> {
    const done = async () => { await this.queue; await this.claimQueue; await this.wallet.flush(); return this.pending() === 0; };
    return new Promise(res => {
      const check = () => { void done().then(ok => { if (ok) { off(); res(); } }); };
      const off = this.on(check);
      this.idleChecks.add(check);
      const offAll = () => this.idleChecks.delete(check);
      void done().then(ok => { if (ok) { off(); offAll(); res(); } });
    });
  }
  private idleChecks = new Set<() => void>();
  private inFlight = 0;

  private closed = false;
  close() { this.closed = true; for (const t of this.backTimers.values()) clearTimeout(t); this.backTimers.clear(); this.client.close(); }

  // ---------- одноразовый кошелёк (spec 12 §Закрытые кошельки, ADR 0066) ----------
  /**
   * Одноразовый кошелёк на ключ keys: сделка с ним не называет ни did владельца, ни его адрес — в строках эскроу
   * плательщик этот кошелёк. Лимит операций и копии для аудита — владельца. Деньги в него — закрытым переводом.
   */
  oneTime(keys: KeyPair, ref: string): Promise<Party> {
    return Party.open({ dir: join(this.dir, 'one-time', ref.replace(/[^\w.-]/g, '_')), keys, url: this.client.url, chain: this.client.chain, of: this });
  }
  /** Перевести всё, что есть в этом кошельке, на адрес (например, остаток одноразового — владельцу). */
  async sweep(to: ShieldedAddress): Promise<void> {
    await this.idle();
    for (const [cur, v] of Object.entries(this.wallet.balances())) if (v > 0) {
      const r = await this.wallet.send(to, v, cur);
      if (!r.ok) throw new Error(`перевод остатка: ${r.error}`);
    }
  }
}

/**
 * Факт ключом роли, без скрытых сумм: так подаёт факт устройство сотрудника, получившее ключ роли от узла
 * организации (spec 01 §Сотрудники организации, ADR 0063). client — подключение к сети с ключом самого устройства.
 */
export function sendFact(client: ChainClient, key: KeyPair, f: { escrow: string; role: string; event: string; data?: Record<string, Json> }): Promise<TxResult> {
  const fact = signFact(key, { agreement: f.escrow as never, role: f.role, event: f.event, data: (f.data ?? {}) as Json });
  return client.sendTx(signTx(key, { chain: client.chain, type: 'shield.escrow.fact', body: { fact, openings: {} } as unknown as Json }));
}
