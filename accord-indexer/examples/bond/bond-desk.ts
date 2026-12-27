// Пример: залог автора площадке с жалобой через арбитра (bond/v0) — сторона площадки. Площадка — индексатор со своими
// правилами (доска объявлений, новости): котирует залог, соглашается только на свой план, видит, заблокирован ли залог,
// принимает жалобы на записи и решает, открывать ли спор (своим залогом за арбитра). Решение арбитра приходит из сети.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AccordError, ProviderDeals, verifyQuote, pickArbiter, replyTo, request, createEnvelope, HttpChannel, MT_ARBITER_DISPUTE, MT_ARBITER_CASE,
  type Did, type Json, type HashId, type Quote, type DealBehavior, type MessageHandler,
} from 'accord-core';
import type { Indexer } from '../../src/index.ts';
import type { Party, DealEvent } from '../../../accord-chain/src/index.ts';
import { BOND_PROFILE, BOND_PAYOUT, MT_BOND_COMPLAINT, MT_BOND_COMPLAINT_OK, bondPlan, bondSeed, type BondRules, type BondQuoteTerms, type Complaint, type Money } from '../../../accord-agent/examples/bond/profile.ts';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const feeOf = (q: Quote) => ((q.terms as Record<string, Json>).fee as unknown as Money).amount;
type Payment = { mode?: string; chain?: Did; currency?: string; plan?: unknown; keys?: Record<string, Did>; pay_to?: Record<string, unknown> };

export interface BondDeskOptions {
  /** Сети, которым площадка доверяет. */
  chains: Did[];
  /** Площадка проверяет, за что залог (что в what); строка — отказ. */
  what?: (what: unknown, from: Did) => string | null;
  /** К какому залогу относится запись, на которую жалуются (null — залога за ней нет). */
  bondOf?: (about: string) => string | null;
  /** Правила площадки, которые автор видит до внесения залога. */
  rules?: Json;
  /** Каталог для своих данных внутри индексатора (несколько видов залога — разные каталоги). */
  name?: string;
}

export class BondDesk {
  readonly deals: ProviderDeals;
  private complaintListeners = new Set<(c: Complaint) => void>();
  private rulingListeners = new Set<(x: { bond: HashId; forfeited: boolean; complaint: Complaint | null }) => void>();
  constructor(readonly ix: Indexer, readonly party: Party, readonly rules: BondRules, readonly o: BondDeskOptions) {
    this.deals = new ProviderDeals(join(ix.dir, o.name ?? 'bond-deals'), ix.keys, this.behavior(), () => this.party);
    this.party.on(e => this.onEscrow(e));
  }
  private file(n: string) { return join(this.ix.dir, `${this.o.name ?? 'bond'}-${n}.json`); }
  private read<T>(n: string, d: T): T { return existsSync(this.file(n)) ? JSON.parse(readFileSync(this.file(n), 'utf8')) as T : d; }
  private write(n: string, v: unknown) { writeFileSync(this.file(n), JSON.stringify(v, null, 2)); }

  /** Залоги, которые автор потерял по решению арбитра. */
  forfeited(): string[] { return this.read<string[]>('forfeited', []); }
  isForfeited(id: string) { return this.forfeited().includes(id); }

  /** Залог сейчас стоит за автором: наша сделка с ним, строка заблокирована, не меньше правил. */
  ok(id: string, author: Did): boolean {
    const d = this.deals.deal(id as HashId);
    if (!d || d.status !== 'concluded' || d.agreement.offer.roles.author !== author || this.isForfeited(id)) return false;
    const v = this.party.deal(id);
    const line = v?.lines.find(l => l?.payout === BOND_PAYOUT.host && l.opening);
    return !!v && !v.closed && line?.state === 'locked' && line.opening!.cap >= this.rules.deposit.amount && line.opening!.currency === this.rules.deposit.currency;
  }
  /** Подождать, пока сеть покажет залог (автор публикует запись сразу после блокировки): по событию, не опросом. */
  wait(id: string, author: Did, ms = 10_000): Promise<boolean> {
    if (this.ok(id, author)) return Promise.resolve(true);
    return new Promise(res => {
      const t = setTimeout(() => { off(); res(this.ok(id, author)); }, ms);
      const off = this.party.on(e => { if (e.escrow === id && this.ok(id, author)) { clearTimeout(t); off(); res(true); } });
    });
  }
  /** Отпустить залог раньше срока (например, объявление закрыто как исполненное). */
  async release(id: HashId) { return this.party.fact(id, 'host', 'released', {}); }

  // ---------- жалобы ----------
  complaints(): Complaint[] { return this.read<Complaint[]>('complaints', []); }
  complaint(id: string) { return this.complaints().find(c => c.id === id) ?? null; }
  private saveComplaint(c: Complaint) { this.write('complaints', [...this.complaints().filter(x => x.id !== c.id), c]); }
  onComplaint(fn: (c: Complaint) => void): () => void { this.complaintListeners.add(fn); return () => this.complaintListeners.delete(fn); }
  /** Решение арбитра по залогу: forfeited — автор неправ, залог у площадки. */
  onRuling(fn: (x: { bond: HashId; forfeited: boolean; complaint: Complaint | null }) => void): () => void { this.rulingListeners.add(fn); return () => this.rulingListeners.delete(fn); }

  /** Не открывать спор: жалоба не стоит дела. */
  dismiss(id: string) { const c = this.complaint(id); if (!c) throw new Error('нет такой жалобы'); this.saveComplaint({ ...c, status: 'dismissed' }); }

  /**
   * Открыть спор по жалобе: площадка вносит плату арбитру своим залогом (проиграет — заплатит она), сообщает о споре
   * в сеть и отправляет арбитру заявление с жалобой. С этой минуты залог автора сам не вернётся — только по решению.
   */
  async dispute(complaintId: string, statement: string): Promise<void> {
    const c = this.complaint(complaintId);
    if (!c?.bond) throw new Error('за этой записью нет залога');
    const id = c.bond as HashId;
    const d = this.deals.deal(id);
    if (!d) throw new Error('нет нашей сделки залога');
    const offer = d.agreement.offer, p = (offer.terms as { payment: Payment }).payment;
    const aq = offer.quotes.find(q => q.issuer === offer.roles.arbiter)!;
    const dep = await this.party.deposit(id, 'host', p.currency!, [{ payout: BOND_PAYOUT.arbiter, cap: feeOf(aq), to: p.pay_to!.arbiter as never }]);
    if (!dep.ok) throw new Error(`плата арбитру не внесена: ${dep.error}`);
    const f = await this.party.fact(id, 'host', 'disputed', { complaint: c.id });
    if (!f.ok) throw new Error(`сеть не приняла спор: ${f.error}`);
    const arb = (await this.ix.trustView()).arbiterAccreditation(offer.roles.arbiter!);
    if (!arb) throw new Error('арбитр больше не аккредитован');
    await request(new HttpChannel(arb.url), this.ix.keys, createEnvelope(this.ix.keys, { to: offer.roles.arbiter!, type: MT_ARBITER_DISPUTE,
      body: { agreement: id, statement, data: { complaint: c } as unknown as Json } }), MT_ARBITER_CASE);
    this.saveComplaint({ ...c, status: 'disputed' });
  }

  private onEscrow(e: DealEvent) {
    if (e.kind !== 'fact') return;
    const f = e.change.fact as { event?: string; data?: { forfeit?: string[] } } | undefined;
    if (f?.event !== 'ruling' || !this.deals.deal(e.escrow as HashId)) return;
    const lost = Array.isArray(f.data?.forfeit) && f.data!.forfeit.includes('author');
    if (lost && !this.isForfeited(e.escrow)) this.write('forfeited', [...this.forfeited(), e.escrow]);
    const c = this.complaints().find(x => x.bond === e.escrow && x.status === 'disputed') ?? null;
    if (c) this.saveComplaint({ ...c, status: lost ? 'upheld' : 'rejected' });
    for (const fn of this.rulingListeners) { try { fn({ bond: e.escrow as HashId, forfeited: lost, complaint: c && { ...c, status: lost ? 'upheld' : 'rejected' } }); } catch { /* */ } }
  }

  // ---------- сделка залога ----------
  behavior(): DealBehavior<unknown> {
    return {
      quote: async env => {
        const what = (env.body as { what?: unknown } | null)?.what ?? null;
        const bad = this.o.what?.(what, env.from);
        if (bad) throw new AccordError('forbidden', bad);
        const arbiters = (await this.ix.trustView()).accreditedArbiters().map(a => a.did);
        const terms: BondQuoteTerms = { what: what as Json, deposit: this.rules.deposit, term_ms: this.rules.term_ms, arbiters, arbiter_fee_max: this.rules.arbiter_fee_max,
          deal_key: this.party.dealKey(`bond:${env.id}`).did, pay_to: this.party.address, ...(this.o.rules !== undefined ? { rules: this.o.rules } : {}) };
        return { profile: BOND_PROFILE, terms: terms as unknown as Json, ttlMs: 10 * 60_000 };
      },
      accept: async (offer, { roles, myQuotes }) => {
        if (!same(roles, ['host']) || myQuotes.length !== 1 || offer.roles.author !== offer.author) throw new AccordError('forbidden', 'нужна наша котировка; автор — тот, кто предлагает');
        const q = myQuotes[0]!, t = q.terms as unknown as BondQuoteTerms;
        const ot = offer.terms as { what?: unknown; arbiter_quotes?: unknown; payment?: Payment };
        if (!same(ot.what, { bond: t.what })) throw new AccordError('forbidden', 'за что залог — не из нашей котировки');
        const p = ot.payment;
        if (p?.mode !== 'chain-escrow' || !this.o.chains.includes(p.chain as Did) || p.currency !== t.deposit.currency) throw new AccordError('forbidden', 'залог — через доверенную сеть, в валюте площадки');
        if (!same(p.plan, bondPlan(t.term_ms)) || p.keys?.host !== t.deal_key || !same(p.pay_to?.host, t.pay_to)) throw new AccordError('forbidden', 'план, ключ или адрес площадки не наши');
        // арбитр — жребием среди наших, чьи котировки приложил автор и чья плата не выше нашего потолка
        const quotes = (Array.isArray(ot.arbiter_quotes) ? ot.arbiter_quotes : []) as Quote[];
        const fees = new Map<Did, number>();
        for (const aq of quotes) { const v = verifyQuote(aq, { to: offer.author }); if (v.ok && t.arbiters.includes(aq.issuer)) fees.set(aq.issuer, feeOf(aq)); }
        const pick = pickArbiter([...fees].filter(([, f]) => f <= t.arbiter_fee_max).map(([d]) => d), bondSeed(q.id));
        if (!pick || offer.roles.arbiter !== pick) throw new AccordError('forbidden', 'арбитр должен быть выбран жребием среди общих');
        if (!offer.quotes.some(x => x.issuer === pick)) throw new AccordError('forbidden', 'нет котировки выбранного арбитра');
      },
    };
  }
  handlers(): Record<string, MessageHandler> {
    return {
      ...this.deals.handlers(),
      [MT_BOND_COMPLAINT]: async env => {
        const b = env.body as { about?: unknown; text?: unknown; evidence?: unknown } | null;
        if (typeof b?.about !== 'string' || typeof b.text !== 'string' || !b.text.trim() || !Array.isArray(b.evidence) || !b.evidence.every(x => typeof x === 'string'))
          throw new AccordError('bad_request', '{ about, text, evidence: [...] }');
        const c: Complaint = { id: crypto.randomUUID(), from: env.from, about: b.about, bond: this.o.bondOf?.(b.about) ?? null, text: b.text, evidence: b.evidence as string[], at: new Date().toISOString(), status: 'new' };
        this.saveComplaint(c);
        for (const fn of this.complaintListeners) { try { fn(c); } catch { /* */ } }
        return replyTo(this.ix.keys, env, { type: MT_BOND_COMPLAINT_OK, body: c as unknown as Json });
      },
    };
  }
}
