// Сделки агента: котировки и соглашения от имени человека. spec: 04
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  request, createEnvelope, verifyQuote, createOffer, verifyAcceptance, verifyAgreement, partiesOf, AoxError,
  openEscrow, submitFact, signFact, rolesOf, depositToEscrow, watchEscrows, watchLedger, type EscrowUpdate, type AccountUpdate, type StreamSubscription,
  MT_QUOTE_REQUEST, MT_QUOTE, MT_AGREEMENT_PROPOSE, MT_AGREEMENT_ACCEPT, MT_AGREEMENT_COMPLETE, MT_AGREEMENT_STORED,
  type EscrowPlan, type EscrowView, type Closure, type KeyPair, type Did, type Json, type Quote, type Offer, type Acceptance, type Agreement, type HashId, type Channel,
} from 'aox-core';

type ChannelFactory = (url: string) => Channel;

export interface ProposeInput {
  profile: string;
  roles: Record<string, Did>;
  terms: Json;
  quotes: Quote[];
  /** Адреса узлов сторон (кроме нас). */
  urls: Record<Did, string>;
  ttlMs?: number;
}

export type ProposeResult =
  | { ok: true; id: HashId; agreement: Agreement }
  | { ok: false; offer: Offer; refusals: { party: Did; reason: string }[] };

const fname = (id: string) => id.replace(':', '-');

export class AgentDeals {
  constructor(readonly dir: string, readonly keys: KeyPair, private readonly channel: ChannelFactory, private readonly onClosure: (c: Closure) => void = () => {}) { mkdirSync(this.aDir, { recursive: true }); }
  get aDir() { return join(this.dir, 'agreements'); }

  /** Котировка напрямую у узла. Проверяется подпись, что она от этого узла и выдана нам. */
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
    const offer = createOffer(this.keys, { profile: input.profile, roles: input.roles, terms: input.terms, quotes: input.quotes, ttlMs: input.ttlMs ?? 120_000 });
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
        if (e.length || a!.party !== party) refusals.push({ party, reason: e.join('; ') || 'согласие не от этой стороны' });
        else acceptances.push(a!);
      } catch (err) { refusals.push({ party, reason: err instanceof AoxError ? err.message : (err as Error).message }); }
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

  private plan(id: HashId): { a: Agreement; plan: EscrowPlan & { ledger_url: string } } {
    const a = this.agreement(id);
    if (!a) throw new Error('нет такого соглашения');
    const plan = (a.offer.terms as { payment?: EscrowPlan } | null)?.payment;
    if (!plan?.ledger_url) throw new Error('в соглашении нет леджера');
    return { a, plan: plan as EscrowPlan & { ledger_url: string } };
  }

  /** Заблокировать оплату по соглашению (мы — плательщик). */
  async fund(id: HashId): Promise<EscrowView> {
    const { a, plan } = this.plan(id);
    return openEscrow(this.channel(plan.ledger_url), this.keys, plan.ledger, a);
  }

  /** Сообщить леджеру факт исполнения (например, «получил» или «спор»). */
  async fact(id: HashId, event: string, data: Json = null, role?: string): Promise<EscrowView> {
    const { a, plan } = this.plan(id);
    const my = rolesOf(a.offer, this.keys.did);
    const r = role ?? (my.length === 1 ? my[0]! : undefined);
    if (!r || !my.includes(r)) throw new Error(`укажите роль: ${my.join(', ')}`);
    return submitFact(this.channel(plan.ledger_url), this.keys, plan.ledger, signFact(this.keys, { agreement: id, role: r, event, data }));
  }

  /** Внести залог в сделку (например, плату арбитру при открытии спора). */
  async deposit(id: HashId, amount: number): Promise<EscrowView> {
    const { plan } = this.plan(id);
    return depositToEscrow(this.channel(plan.ledger_url), this.keys, plan.ledger, id, amount);
  }

  /** Подписаться на леджер: свой баланс и все свои сделки — снимок, затем каждое изменение сразу. */
  async watchLedger(ledger: Did, url: string, on: { escrow?: (u: EscrowUpdate) => void; account?: (a: AccountUpdate) => void }): Promise<() => void> {
    const s = watchLedger(url, this.keys, ledger, { ...on, escrow: u => {
      // справка о закрытии — сохраняем для будущего отзыва (и при подписке: из снимков)
      if (u.escrow?.closure) this.onClosure(u.escrow.closure);
      on.escrow?.(u);
    } });
    await s.ready;
    return () => s.close();
  }

  /**
   * Подписаться на леджеры всех наших соглашений: изменения оплаты и факты других сторон
   * («передано», «доставлено», «выплачено») приходят сразу. Возвращает отписку.
   */
  async watch(onUpdate: (u: EscrowUpdate) => void): Promise<() => void> {
    const ledgers = new Map<Did, string>();
    for (const { agreement } of this.agreements()) {
      const p = (agreement.offer.terms as { payment?: EscrowPlan } | null)?.payment;
      if (p?.ledger_url) ledgers.set(p.ledger, p.ledger_url);
    }
    const subs: StreamSubscription[] = [];
    for (const [did, url] of ledgers) { const s = watchEscrows(url, this.keys, did, u => { if (u.escrow?.closure) this.onClosure(u.escrow.closure); onUpdate(u); }); subs.push(s); await s.ready; }
    return () => subs.forEach(s => s.close());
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
