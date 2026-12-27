// Шлюз: даёт любому внешнему ИИ-агенту действовать в Accord от имени человека.
// Ключи, паспорт и счёт человека остаются в шлюзе. ИИ просит — шлюз подписывает по правилам человека.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toB64u, type Did, type Json, type TrustedChain, type MeetingToken, type ProximityLink } from 'accord-core';
import { Agent } from '../../accord-agent/src/index.ts';
import { Ap2 } from './ap2/ap2.ts';
import type { PaymentRequest } from './ap2/mandates.ts';

/** Что человек разрешил и что о нём известно шлюзу. Не уходит к ИИ целиком. */
export interface Owner {
  /** Примерная точка для поиска рядом и для котировок доставки (не точный адрес). */
  zone: { lat_e6: number; lon_e6: number } | null;
  /** Точный адрес: уходит только перевозчику, в запечатанном виде. ИИ его не видит. */
  address: Record<string, Json> | null;
  /** Каждая оплата — только после подтверждения человеком (в концепте всегда да). */
  require_confirmation: true;
}

export interface GatewayEvent { seq: number; at: string; kind: string; data: Json }

export interface PendingConfirmation {
  id: string;
  title: string;
  details: Json;
  created_at: string;
  status: 'pending' | 'confirmed' | 'declined';
  /** Оплата: кому, сколько, за что. Есть — по ней можно платить по мандатам AP2 (ap2_checkout, ap2_pay). */
  payment?: PaymentRequest;
  /** Подтверждается только на устройстве человека — его подписью по удостоверению человека (ADR 0069), не на странице. */
  device?: true;
}

/** Подключение ИИ-агента: имя для человека и хеш ключа. */
export interface AiClient { id: string; name: string; hash: string; created_at: string; revoked_at: string | null }
const hashToken = (t: string) => new Bun.CryptoHasher('sha256').update(t).digest('hex');

export class Gateway {
  readonly agent: Agent;
  /** Ссылка для человека на страницу подтверждений. ИИ её не получает. */
  readonly ownerToken: string;
  private events: GatewayEvent[] = [];
  private waiters = new Set<(e: GatewayEvent) => void>();
  private pending = new Map<string, PendingConfirmation & { action: () => Promise<Json>; declined?: () => void }>();
  private ledgerStops: (() => void)[] = [];
  /** Адрес шлюза для других участников (задаёт служба при запуске): по нему забирают журнал человека и просят котировки. */
  url: string | null = null;
  /** Сети, чьим справкам о закрытии доверяем при подсчёте репутации (did сети и её валидаторы). */
  trustedChains: TrustedChain[] = [];
  /** AP2: мандаты, квитанции, оплата без человека в рамках открытых мандатов (ADR 0033). */
  readonly ap2: Ap2 = new Ap2(this);

  private constructor(readonly dir: string, agent: Agent, token: string) { this.agent = agent; this.ownerToken = token; }

  static paths(dir: string) { return { owner: join(dir, 'owner.json'), token: join(dir, 'owner-token'), clients: join(dir, 'clients.json'), spheres: join(dir, 'spheres-open.json') }; }

  static async init(dir: string, owner: Partial<Owner> = {}): Promise<Gateway> {
    await Agent.init(dir);
    writeFileSync(Gateway.paths(dir).owner, JSON.stringify({ zone: null, address: null, require_confirmation: true, ...owner }, null, 2) + '\n', { mode: 0o600 });
    return Gateway.open(dir);
  }

  static async open(dir: string): Promise<Gateway> {
    const agent = await Agent.open(dir);
    const tp = Gateway.paths(dir).token;
    if (!existsSync(tp)) writeFileSync(tp, toB64u(crypto.getRandomValues(new Uint8Array(24))) + '\n', { mode: 0o600 });
    return new Gateway(dir, agent, readFileSync(tp, 'utf8').trim());
  }

  owner(): Owner {
    const p = Gateway.paths(this.dir).owner;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Owner : { zone: null, address: null, require_confirmation: true };
  }
  setOwner(o: Partial<Owner>) { writeFileSync(Gateway.paths(this.dir).owner, JSON.stringify({ ...this.owner(), ...o, require_confirmation: true }, null, 2) + '\n', { mode: 0o600 }); }

  get did(): Did { return this.agent.did; }

  // ---------- подключения ИИ-агентов ----------
  // ИИ подключается только с ключом, который выдал человек. Шлюз хранит не ключ, а его хеш.
  // Список читается при каждом запросе: отзыв из командной строки действует со следующего запроса.

  clients(): AiClient[] {
    const p = Gateway.paths(this.dir).clients;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as AiClient[] : [];
  }
  private saveClients(c: AiClient[]) { writeFileSync(Gateway.paths(this.dir).clients, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 }); }

  /** Выдать ключ подключения ИИ-агенту. Ключ показывается один раз. */
  addClient(name: string): { id: string; token: string } {
    const token = 'accord_' + toB64u(crypto.getRandomValues(new Uint8Array(32)));
    const id = toB64u(crypto.getRandomValues(new Uint8Array(6)));
    this.saveClients([...this.clients(), { id, name, hash: hashToken(token), created_at: new Date().toISOString(), revoked_at: null }]);
    return { id, token };
  }

  /** Отозвать ключ: этот ИИ больше не подключится. */
  revokeClient(id: string): void {
    const all = this.clients();
    const c = all.find(x => x.id === id);
    if (!c) throw new Error('нет такого подключения');
    c.revoked_at ??= new Date().toISOString();
    this.saveClients(all);
  }

  /** Чей это ключ: действующее подключение или null. */
  authenticate(token: string): AiClient | null {
    const h = hashToken(token);
    return this.clients().find(c => c.hash === h && !c.revoked_at) ?? null;
  }

  // ---------- открытые сферы каждого подключения ----------
  // Какие наборы инструментов сфер ИИ уже открыл: у каждого подключения свои, переживают перезапуск шлюза.

  private openAll(): Record<string, string[]> { const p = Gateway.paths(this.dir).spheres; return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Record<string, string[]> : {}; }
  openSpheres(client: string): string[] { return this.openAll()[client] ?? []; }
  /** Открыть сферу подключению; true — если она была закрыта. */
  openSphere(client: string, name: string): boolean {
    const all = this.openAll(), mine = all[client] ?? [];
    if (mine.includes(name)) return false;
    all[client] = [...mine, name];
    writeFileSync(Gateway.paths(this.dir).spheres, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
    return true;
  }

  // ---------- события для ИИ ----------

  private pushListeners = new Set<(e: GatewayEvent) => void>();
  /** Каждое новое событие — сразу (для рассылки подписчикам MCP). */
  onPush(fn: (e: GatewayEvent) => void): () => void { this.pushListeners.add(fn); return () => this.pushListeners.delete(fn); }

  /** Положить событие во входящие. Ждущие и подписчики получают его сразу. */
  push(kind: string, data: Json): GatewayEvent {
    const e: GatewayEvent = { seq: this.events.length + 1, at: new Date().toISOString(), kind, data };
    this.events.push(e);
    for (const w of [...this.waiters]) w(e);
    for (const fn of this.pushListeners) { try { fn(e); } catch { /* */ } }
    return e;
  }

  /** Последние события (для ресурса accord://events). */
  recentEvents(n = 50): GatewayEvent[] { return this.events.slice(-n); }

  /** Следующее событие после номера after. Если его ещё нет — ждать, пока появится (без опроса). */
  nextEvent(after = 0): Promise<GatewayEvent> {
    const ready = this.events.find(e => e.seq > after);
    if (ready) return Promise.resolve(ready);
    return new Promise(res => { const w = (e: GatewayEvent) => { if (e.seq > after) { this.waiters.delete(w); res(e); } }; this.waiters.add(w); });
  }

  lastSeq(): number { return this.events.length; }

  /** Подключиться к сети Accord: события сделок человека и его закрытый баланс — во входящие сразу. */
  async connectChain(chain: { did: Did; url: string; chain: string }): Promise<void> {
    const p = await this.agent.connectChain(chain);
    // валидаторы — по данным узла сети, к которому подключились
    if (!this.trustedChains.some(c => c.chain === chain.did)) this.trustedChains.push(await p.trustedChain());
    const balances = () => p.wallet.balances() as unknown as Json;
    this.push('account', { balances: balances() });
    this.ledgerStops.push(p.on(e => {
      this.push(`escrow.${e.kind}`, { agreement: e.escrow, change: (e.kind === 'fact' ? { event: (e.change.fact as { event?: string } | null)?.event ?? null } : { kind: e.kind }) as Json });
      if (e.kind === 'claimed' || e.kind === 'opened' || e.kind === 'deposit') void p.wallet.flush().then(() => this.push('account', { balances: balances() }));
    }));
  }

  // ---------- подтверждения человека ----------

  /**
   * Попросить человека подтвердить действие (например, оплату). ИИ не может подтвердить сам:
   * подтверждение — только со страницы шлюза по личной ссылке человека.
   */
  requestConfirmation(title: string, details: Json, action: () => Promise<Json>, declined?: () => void, payment?: PaymentRequest, o: { device?: true } = {}): PendingConfirmation {
    const id = toB64u(crypto.getRandomValues(new Uint8Array(9)));
    // устройство подключено — оплату подтверждает только оно (подпись закрытых мандатов), страница шлюза — нет
    const device = o.device ?? (payment && this.ap2.device() ? true : undefined);
    const p = { id, title, details, created_at: new Date().toISOString(), status: 'pending' as const, action, ...(declined ? { declined } : {}), ...(payment ? { payment } : {}), ...(device ? { device } : {}) };
    this.pending.set(id, p);
    this.push('confirmation.requested', { id, title, details, ...(payment ? { payment: payment as unknown as Json } : {}), ...(device ? { sign_on: 'device' } : {}) });
    if (payment && device && !o.device) void this.ap2.askDevice(id).catch(e => this.push('ap2.device_error', { id, error: (e as Error).message }));
    return { id, title, details, created_at: p.created_at, status: 'pending', ...(payment ? { payment } : {}), ...(device ? { device } : {}) };
  }

  /** Подтверждение по номеру (без действия). */
  confirmation(id: string): PendingConfirmation | null { const p = this.pending.get(id); if (!p) return null; const { action: _a, declined: _d, ...x } = p; return x; }

  confirmations(): PendingConfirmation[] { return [...this.pending.values()].map(({ action: _a, declined: _d, ...x }) => x); }

  /**
   * Решение по подтверждению. by: 'human' — человек на своей странице; 'mandate' — шлюз сам, по открытым мандатам AP2,
   * которые человек подписал заранее (ap2_pay уже проверил их ограничения); 'device' — подпись устройства человека по
   * его удостоверению (ADR 0069).
   */
  async decide(id: string, confirm: boolean, by: 'human' | 'mandate' | 'device' = 'human'): Promise<void> {
    const p = this.pending.get(id);
    if (!p || p.status !== 'pending') throw new Error('нет такого ожидающего подтверждения');
    if (by === 'human' && p.device) throw new Error('это подтверждается на устройстве человека');
    p.status = confirm ? 'confirmed' : 'declined';
    this.push(confirm ? 'confirmation.confirmed' : 'confirmation.declined', { id, title: p.title, by });
    if (!confirm) { p.declined?.(); return; }
    if (by === 'human' && p.payment) await this.ap2.humanConfirmed(id).catch(() => {});
    try { const result = await p.action(); this.push('action.done', { id, result }); if (p.payment) await this.ap2.settled(id, true); }
    catch (e) { this.push('action.failed', { id, error: (e as Error).message }); if (p.payment) await this.ap2.settled(id, false, (e as Error).message); }
  }

  // ---------- встреча по ближнему каналу ----------

  /**
   * Вызов встречи пришёл по ближнему каналу (Bluetooth LE, NFC) от стороны сделки, которая рядом (ADR 0026). Подписать
   * подтверждение может только человек — на своей странице; ИИ видит лишь, что встреча запрошена.
   */
  answerMeeting(link: ProximityLink): Promise<MeetingToken | null> {
    return this.agent.answerMeeting(link, r => {
      // встреча под акт (выдача, возврат): только под акт, который человек уже посмотрел и подписал у себя
      const act = r.about !== undefined ? this.acts.find(a => a.agreement === r.escrow && a.hash === r.about) : undefined;
      if (r.about !== undefined && !act) return false;
      return new Promise<boolean>(resolve => {
        this.requestConfirmation(`Встреча по сделке: рядом ${r.peerRole}${act ? ` — ${act.title}` : ''}`, { agreement: r.escrow, my_role: r.role, peer_role: r.peerRole, ...(r.about ? { act: r.about } : {}) } as unknown as Json,
          async () => { resolve(true); return 'встреча подтверждена'; }, () => resolve(false));
      });
    });
  }

  // ---------- подписанные акты ----------
  // Акты (выдачи, возврата), которые человек посмотрел и подписал: на встрече устройство подтверждает только их.
  private acts: { agreement: string; hash: string; title: string; at: string }[] = [];
  /** Человек подписал акт по сделке: встреча под этот акт будет подтверждена (после его согласия на месте). */
  approveAct(agreement: string, hash: string, title: string) { this.acts.unshift({ agreement, hash, title, at: new Date().toISOString() }); this.acts.splice(20); }
  signedActs() { return this.acts.map(a => ({ ...a })); }

  stop() { for (const s of this.ledgerStops) s(); this.ledgerStops = []; this.agent.disconnectChain(); }
}
