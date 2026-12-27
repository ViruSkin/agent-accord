// Пример: обменник валют (профиль exchange/v0, ADR 0087). Пары — в каталоге индексатора, курс — только в котировке.
// Клиент блокирует свою валюту строкой обменнику; обменник, увидев открытие своей строки (валюта и сумма как в
// котировке), вносит залогом строку клиенту в своей валюте — с доказательством, что залог отвечает скрытому условию
// плана. Обе выплаты сеть освобождает разом; нет такого залога к сроку — каждому его внесённое назад. Сумму к выдаче обменник держит под
// котировку и сделку: больше, чем есть в валюте выдачи, не котирует.
import { AccordError, selectDisclosures, type Did, type Json, type HashId, type PresentationBody } from 'accord-core';
import { hex, randomField, type DealEvent, type ShieldedAddress, type TxResult } from '../../../accord-chain/src/index.ts';
import type { Node } from '../../src/node.ts';
import type { DealBehavior } from '../../src/deals.ts';
import { PROFILE, FX_CLAIM, PAYOUT, exchangePlan, exchangeCommit, samePlan, getAmount, type Pair, type Money, type ExchangeQuoteTerms, type ExchangePayment } from './profile.ts';

export interface ExchangerOptions {
  chains: Did[];
  pairs: Pair[];
  /** Срок залога обменника от блокировки клиента (план). */
  deposit_ms: number;
  /** Сколько держится курс котировки. */
  quote_ttl_ms?: number;
  log?: (s: string) => void;
}

export class Exchanger {
  /** Сумма к выдаче, которую мы держим: под котировку (до её срока) и под сделку (до закрытия). */
  private held = new Map<string, { get: Money; until: number }>();
  private depositing = new Set<string>();
  constructor(readonly node: Node, readonly opts: ExchangerOptions) {}
  get did(): Did { return this.node.did; }

  /** Новый курс пары: действует для следующих котировок; выданные держат свой до срока. */
  setRate(give: string, get: string, rate_e6: number) {
    const p = this.opts.pairs.find(x => x.give === give && x.get === get);
    if (!p) throw new Error(`пары ${give}→${get} нет`);
    p.rate_e6 = rate_e6;
  }

  private passport(): PresentationBody {
    const c = this.node.credentialState();
    if (!c?.credential || !c.disclosures) throw new Error('у обменника нет паспорта');
    return { credential: c.credential, disclosures: selectDisclosures(c.disclosures, ['legal_name', 'organization', FX_CLAIM]) };
  }
  private heldIn(currency: string) {
    const now = Date.now();
    let s = 0;
    for (const [k, h] of this.held) { if (h.until <= now) this.held.delete(k); else if (h.get.currency === currency) s += h.get.amount; }
    return s;
  }

  /**
   * Внести залог клиенту: сумма и валюта котировки с доказательством скрытого условия плана. Переопределяется только в
   * тестах — обменник, который вносит не то или ничего.
   */
  protected putDeposit(id: HashId, t: ExchangeQuoteTerms, to: ShieldedAddress): Promise<TxResult> | null {
    return this.node.deposit(id, 'exchanger', t.get.currency, [{ payout: PAYOUT.client, cap: t.get.amount, to }], { min: t.get.amount, salt: t.salt });
  }

  behavior(): DealBehavior {
    const ttl = this.opts.quote_ttl_ms ?? 60_000;
    return {
      quote: async req => {
        const b = (req.body ?? {}) as { give?: Money; get?: unknown };
        const give = b.give;
        if (!give || !Number.isSafeInteger(give.amount) || give.amount <= 0 || typeof give.currency !== 'string' || typeof b.get !== 'string') throw new AccordError('bad_request', '{ give: { amount, currency }, get: "валюта" }');
        const pair = this.opts.pairs.find(p => p.give === give.currency && p.get === b.get);
        if (!pair) throw new AccordError('not_found', `пары ${give.currency}→${String(b.get)} у нас нет`);
        if (give.amount < pair.min || give.amount > pair.max) throw new AccordError('limit', `сумма — от ${pair.min} до ${pair.max}`);
        const get: Money = { amount: getAmount(give.amount, pair.rate_e6), currency: pair.get };
        if (get.amount <= 0) throw new AccordError('limit', 'слишком мало для обмена');
        const have = this.node.party?.wallet.balance(pair.get) ?? 0;
        if (have - this.heldIn(pair.get) < get.amount) throw new AccordError('conflict', `сейчас не можем выдать столько ${pair.get}`);
        this.held.set(req.id, { get, until: Date.now() + ttl });
        const terms: ExchangeQuoteTerms = { give: { amount: give.amount, currency: give.currency }, get, rate_e6: pair.rate_e6, plan: { deposit_ms: this.opts.deposit_ms },
          salt: hex(randomField()), hold: req.id,
          credential: this.passport() as unknown as Json, deal_key: this.node.dealKey(`quote:${req.id}`), pay_to: this.node.payTo() };
        return { profile: PROFILE, terms: terms as unknown as Json, ttlMs: ttl };
      },
      accept: async (offer, ctx) => {
        const q = ctx.myQuotes[0];
        if (!q || !ctx.roles.includes('exchanger')) throw new AccordError('forbidden', 'в предложении нет нашей котировки');
        if (Object.keys(offer.roles).sort().join(',') !== 'client,exchanger') throw new AccordError('forbidden', 'в обмене роли client и exchanger');
        const t = q.terms as unknown as ExchangeQuoteTerms;
        const p = (offer.terms as Record<string, Json>).payment as unknown as ExchangePayment | undefined;
        if (!p || p.mode !== 'chain-escrow' || !this.opts.chains.includes(p.chain)) throw new AccordError('forbidden', 'оплата — через доверенную сеть');
        if (p.currency !== t.give.currency) throw new AccordError('forbidden', 'клиент платит в валюте котировки');
        if (!samePlan(p.plan, exchangePlan({ ...t.plan, commit: exchangeCommit(t.get, t.salt) }))) throw new AccordError('forbidden', `план оплаты не по профилю ${PROFILE}`);
        if (p.keys?.exchanger !== t.deal_key || !p.pay_to?.client) throw new AccordError('forbidden', 'ключ обменника — из нашей котировки, адрес клиента — в оплате');
        const h = this.held.get(t.hold);
        if (!h || h.until <= Date.now()) throw new AccordError('expired', 'курс котировки больше не держим');
      },
      concluded: async a => {
        const q = a.offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const t = q.terms as unknown as ExchangeQuoteTerms;
        // сумма к выдаче держится под сделку до её закрытия, а не до срока котировки
        this.held.delete(t.hold);
        this.held.set(`deal:${t.hold}`, { get: t.get, until: Number.MAX_SAFE_INTEGER });
      },
      escrow: async (e: DealEvent) => {
        const d = this.node.deals().deal(e.escrow as HashId);
        if (!d) return;
        const q = d.agreement.offer.quotes.find(x => x.issuer === this.did);
        if (!q) return;
        const t = q.terms as unknown as ExchangeQuoteTerms;
        if (e.kind === 'closed') { this.held.delete(`deal:${t.hold}`); return; }
        if (e.kind !== 'line' || e.line?.payout !== PAYOUT.exchanger || e.line.opening?.recipient.owner !== this.node.payTo().owner) return;
        const op = e.line.opening;
        if (op.currency !== t.give.currency || op.cap !== t.give.amount) { this.opts.log?.(`оплата по ${e.escrow} не та — залог не вносим`); return; }
        // повтор события (снимок после подключения): залог уже есть или вносится — второй раз не вносим
        if (this.node.hasLine(e.escrow, PAYOUT.client, 'exchanger') || this.depositing.has(e.escrow)) return;
        const p = (d.agreement.offer.terms as Record<string, Json>).payment as unknown as ExchangePayment;
        this.depositing.add(e.escrow);
        try {
          const r = await this.putDeposit(e.escrow as HashId, t, p.pay_to.client!);
          if (r) this.opts.log?.(r.ok ? `обмен ${e.escrow}: внесено ${t.get.amount} ${t.get.currency}` : `залог по ${e.escrow} не принят: ${r.error}`);
        } catch (err) { this.opts.log?.(`залог по ${e.escrow} не построен: ${(err as Error).message}`); }
        finally { this.depositing.delete(e.escrow); }
      },
      replay: true,
    };
  }
}

/** Карточка обменника и его пары — в каталог индексатора (схема exchange). Курса в каталоге нет. */
export async function publishPairs(x: Exchanger, indexer: Did, card: { name: string; description?: string }) {
  await x.node.publish(indexer, 'exchange', 'exchange.desk', card as unknown as Json);
  for (const p of x.opts.pairs) await x.node.publish(indexer, 'exchange', 'exchange.pair', { pair: `${p.give}-${p.get}`, give: p.give, get: p.get, min: p.min, max: p.max } as unknown as Json);
}
