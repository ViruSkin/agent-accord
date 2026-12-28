// Клиент сделок (spec 04): котировки, предложение соглашения и сбор согласий, оплата и факты по нему в сети. Общий для
// агента человека и узла организации — у кого есть ключи, папка и подключение к сети (узкий интерфейс DealParty).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request, AccordError } from './http.ts';
import { createEnvelope, type Channel } from './envelope.ts';
import { verifyQuote, MT_QUOTE_REQUEST, MT_QUOTE, type Quote } from './quote.ts';
import { createOffer, verifyAcceptance, verifyAgreement, partiesOf, rolesOf, MT_AGREEMENT_PROPOSE, MT_AGREEMENT_ACCEPT, MT_AGREEMENT_COMPLETE, MT_AGREEMENT_STORED, type Offer, type Acceptance, type Agreement } from './agreement.ts';
import { arbiterQuoteRequest, type DealTotal } from './arbitration.ts';
import { keySetOf, type KeyPair, type Did } from './identity.ts';
import { discover } from './discovery.ts';
import { verifyPower, type PowerCheck } from './power.ts';
import type { Json, HashId } from './canonical.ts';

/** Подключение к сети, которое нужно клиенту: блокировка, залог, факт, события (Party из accord-chain). */
export interface DealParty {
  lock(escrow: string, o: { plan: never; keys: Record<string, Did>; currency: string; lines: { cap: number; to: never }[]; cond?: { min: number; salt: string } }): Promise<unknown>;
  deposit(escrow: string, role: string, currency: string, lines: { payout: number; cap: number; to: never }[]): Promise<unknown>;
  fact(escrow: string, role: string, event: string, data?: Record<string, Json>, amounts?: Record<string, { value: number; to: Did[] }>): Promise<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(fn: (e: any) => void): () => unknown;
}
type R<P extends DealParty, K extends keyof DealParty> = Awaited<ReturnType<P[K]>>;
type Addr<P extends DealParty> = Parameters<P['lock']>[1]['lines'][number]['to'];

/** Оплата в условиях соглашения: закрытое эскроу сети Accord (суммы — в строках, не в плане). */
export interface ChainPaymentTerms<Plan = Json, Addr = Json> { mode: 'chain-escrow'; chain: Did; chain_url: string; currency: string; plan: Plan; keys: Record<string, Did>; pay_to: Record<string, Addr> }

type ChannelFactory = (url: string) => Channel;

export interface ProposeInput {
  profile: string;
  roles: Record<string, Did>;
  terms: Json;
  quotes: Quote[];
  /** Адреса узлов сторон (кроме нас). */
  urls: Record<Did, string>;
  ttlMs?: number;
  /** Наши роли, которые мы занимаем как представитель: роль → доверитель и доверенность (spec 04 §Сделка по доверенности). */
  principals?: Offer['principals'];
  /**
   * Как проверять доверенности сторон, которые соглашаются за другого (в их согласии — principal). Без него такое
   * согласие — отказ: сделку за чужое имя не заключаем вслепую.
   */
  powers?: PowerCheck;
  /** Сторона → от чьего имени она должна согласиться (например, так сказано в её котировке); иначе — отказ. */
  expectPrincipals?: Record<Did, Did>;
}

export type ProposeResult =
  | { ok: true; id: HashId; agreement: Agreement }
  | { ok: false; offer: Offer; refusals: { party: Did; reason: string }[] };

const fname = (id: string) => id.replace(':', '-');

export class DealClient<P extends DealParty = DealParty> {
  constructor(readonly dir: string, readonly keys: KeyPair, private readonly channel: ChannelFactory, private readonly party: P | null = null) { mkdirSync(this.aDir, { recursive: true }); }
  get aDir() { return join(this.dir, 'agreements'); }

  /** Котировка напрямую у узла. Проверяется подпись, что она от этого узла и выдана нам. */
  /**
   * Котировка арбитра: сумма сделки запечатана для нас и арбитра (spec 06). Ключи арбитра для запечатывания — из его
   * карточки, если мы с ним ещё не говорили.
   */
  async requestArbiterQuote(arbiter: Did, url: string, profile: string, total: DealTotal): Promise<Quote> {
    if (!keySetOf(arbiter)) { const info = await discover(url); if (info.did !== arbiter) throw new Error('по адресу арбитра — другой участник'); }
    return this.requestQuote(arbiter, url, await arbiterQuoteRequest(profile, total, arbiter, this.keys.did));
  }

  async requestQuote(node: Did, url: string, body: Json): Promise<Quote> {
    const res = await request(this.channel(url), this.keys, createEnvelope(this.keys, { to: node, type: MT_QUOTE_REQUEST, body }), MT_QUOTE);
    const v = verifyQuote((res.body as { quote?: unknown } | null)?.quote, { issuer: node, to: this.keys.did, now: new Date() });
    if (!v.ok) throw new Error(`котировка не прошла проверку: ${v.errors.join('; ')}`);
    return v.quote;
  }

  /**
   * Предложить соглашение: разослать сторонам, собрать согласия, при полном наборе —
   * сообщить всем о заключении. Если кто-то отказал — соглашения нет.
   */
  async propose(input: ProposeInput): Promise<ProposeResult> {
    const offer = createOffer(this.keys, { profile: input.profile, roles: input.roles, terms: input.terms, quotes: input.quotes, ttlMs: input.ttlMs ?? 120_000, ...(input.principals ? { principals: input.principals } : {}) });
    const others = partiesOf(offer).filter(d => d !== this.keys.did);
    const acceptances: Acceptance[] = [];
    const refusals: { party: Did; reason: string }[] = [];
    await Promise.all(others.map(async party => {
      const url = input.urls[party];
      if (!url) { refusals.push({ party, reason: 'неизвестен адрес' }); return; }
      try {
        const res = await request(this.channel(url), this.keys, createEnvelope(this.keys, { to: party, type: MT_AGREEMENT_PROPOSE, body: { offer } as unknown as Json }), MT_AGREEMENT_ACCEPT);
        const a = (res.body as { acceptance?: Acceptance } | null)?.acceptance;
        const e = verifyAcceptance(a, offer);
        if (e.length || a!.party !== party) { refusals.push({ party, reason: e.join('; ') || 'согласие не от этой стороны' }); return; }
        const want = input.expectPrincipals?.[party];
        if (want !== undefined && a!.principal?.principal !== want) { refusals.push({ party, reason: 'сторона согласилась не от того имени, что обещала' }); return; }
        if (a!.principal) {
          if (!input.powers) { refusals.push({ party, reason: 'сторона действует по доверенности, а проверять их мы не взялись' }); return; }
          for (const [role, d] of Object.entries(offer.roles)) {
            if (d !== party) continue;
            const r = await verifyPower(a!.principal.power, { representative: party, principal: a!.principal.principal, profile: offer.profile, role, check: input.powers });
            if (!r.ok) { refusals.push({ party, reason: r.errors.join('; ') }); return; }
          }
        }
        acceptances.push(a!);
      } catch (err) { refusals.push({ party, reason: err instanceof AccordError ? err.message : (err as Error).message }); }
    }));
    if (refusals.length) return { ok: false, offer, refusals };
    const agreement: Agreement = { offer, acceptances };
    const v = verifyAgreement(agreement);
    if (!v.ok || !v.complete) return { ok: false, offer, refusals: [{ party: this.keys.did, reason: 'соглашение не собралось' }] };
    this.save(v.id, agreement);
    await Promise.all(others.map(party => request(this.channel(input.urls[party]!), this.keys,
      createEnvelope(this.keys, { to: party, type: MT_AGREEMENT_COMPLETE, body: { agreement } as unknown as Json }), MT_AGREEMENT_STORED)));
    return { ok: true, id: v.id, agreement };
  }

  private payment(id: HashId): { a: Agreement; p: ChainPaymentTerms; party: P } {
    const a = this.agreement(id);
    if (!a) throw new Error('нет такого соглашения');
    const p = (a.offer.terms as { payment?: ChainPaymentTerms } | null)?.payment;
    if (p?.mode !== 'chain-escrow') throw new Error('в соглашении нет оплаты через сеть Accord');
    if (!this.party) throw new Error('нет подключения к сети Accord');
    return { a, p, party: this.party };
  }

  /**
   * Заблокировать оплату по соглашению (мы — плательщик): строки получателям. Суммы строк знает только
   * покупатель (и каждый получатель — свою), поэтому их передаёт тот, кто составлял сделку.
   */
  async fund(id: HashId, lines: { cap: number; to: Addr<P> }[], cond?: { min: number; salt: string }): Promise<R<P, 'lock'>> {
    const { p, party } = this.payment(id);
    return party.lock(id, { plan: p.plan as never, keys: p.keys, currency: p.currency, lines: lines as never, ...(cond ? { cond } : {}) }) as Promise<R<P, 'lock'>>;
  }

  /** Факт исполнения (например, «получил» или «спор»); amounts — скрытые суммы и кому их открыть. */
  async fact(id: HashId, event: string, data: Record<string, Json> = {}, role?: string, amounts: Record<string, { value: number; to: Did[]; commit?: { cm: string; value: number; blind: string } }> = {}): Promise<R<P, 'fact'>> {
    const { a, party } = this.payment(id);
    const my = rolesOf(a.offer, this.keys.did);
    const r = role ?? (my.length === 1 ? my[0]! : undefined);
    if (!r || !my.includes(r)) throw new Error(`укажите роль: ${my.join(', ')}`);
    return party.fact(id, r, event, data, amounts) as Promise<R<P, 'fact'>>;
  }

  /** Внести залог (например, плату арбитру при открытии спора): строки под выплаты, которые мы обеспечиваем. */
  async deposit(id: HashId, lines: { payout: number; cap: number; to: Addr<P> }[], role = 'buyer'): Promise<R<P, 'deposit'>> {
    const { p, party } = this.payment(id);
    return party.deposit(id, role, p.currency, lines as never) as Promise<R<P, 'deposit'>>;
  }

  /** События наших сделок в сети — в момент, когда они произошли. Возвращает отписку. */
  watch(fn: Parameters<P['on']>[0]): () => unknown {
    if (!this.party) throw new Error('нет подключения к сети Accord');
    return this.party.on(fn as never);
  }

  private save(id: HashId, a: Agreement) {
    writeFileSync(join(this.aDir, `${fname(id)}.json`), JSON.stringify({ id, agreement: a, saved_at: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  }
  agreement(id: HashId): Agreement | null {
    const p = join(this.aDir, `${fname(id)}.json`);
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { agreement: Agreement }).agreement : null;
  }
  agreements(): { id: HashId; agreement: Agreement }[] {
    return readdirSync(this.aDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(this.aDir, f), 'utf8')));
  }
}
