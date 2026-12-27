// Сделки исполнителя: котировки, предложения, соглашения — у любого участника, который что-то предлагает
// (узел организации, шлюз человека-продавца). spec: 04
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signQuote, MT_QUOTE_REQUEST, MT_QUOTE, type Quote } from './quote.ts';
import { verifyOffer, acceptOffer, verifyAgreement, rolesOf, MT_AGREEMENT_PROPOSE, MT_AGREEMENT_ACCEPT, MT_AGREEMENT_COMPLETE, MT_AGREEMENT_STORED, type Offer, type Agreement, type UnsignedAcceptance } from './agreement.ts';
import { replyTo, type Envelope } from './envelope.ts';
import { AccordError, type MessageHandler } from './http.ts';
import type { Json, HashId } from './canonical.ts';
import type { KeyPair, Did } from './identity.ts';
import { verifyPower, type PowerCheck, type PowerFields } from './power.ts';

/** Что нужно от стороны в сети: привязать выданный в котировке ключ сделки к заключённой сделке. */
export interface DealKeys {
  bindKey(key: Did, escrow: string): boolean;
  /** Условия оплаты из соглашения: сделку в сети, открытую с другим планом или ключами, сторона не признаёт (spec 05 §Сеть). */
  expectTerms?(escrow: string, payment: { plan: Json; keys: Record<string, Did> }): void;
}

/** Поведение конкретного исполнителя (магазина, продавца-человека…). Отказ — бросить AccordError. */
/** E — событие сделки в сети, как его видит сторона (у каждой сети своё). */
export interface DealBehavior<E = unknown> {
  /** Составить условия по запросу котировки. */
  quote?(req: Envelope): Promise<{ profile: string; terms: Json; ttlMs: number }>;
  /** Проверить предложение перед согласием: роли узла, его котировки в предложении, условия. */
  accept?(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[]; principals?: Record<string, PowerFields> }): Promise<void>;
  /**
   * Сделки по доверенности (spec 04 §Сделка по доверенности): как проверять доверенности. Без него предложение, где
   * автор действует за другого, не принимается.
   */
  powers?: PowerCheck;
  /**
   * Мы соглашаемся как представитель (spec 04 §Сделка по доверенности): от чьего имени и доверенность — она войдёт в
   * наше согласие, автор проверит её до заключения. null — за себя. Вызывается после accept.
   */
  actingFor?(offer: Offer, ctx: { roles: string[]; myQuotes: Quote[] }): Promise<UnsignedAcceptance['principal'] | null> | UnsignedAcceptance['principal'] | null;
  /** Соглашение заключено: все стороны подписали. */
  concluded?(agreement: Agreement): Promise<void>;
  /** Событие сделки в сети (блокировка, наша строка, факт другой стороны, выплата) — в момент события. */
  escrow?(event: E): void | Promise<void>;
  /**
   * escrow переносит повтор события: после подключения к сети (перезапуска) ему приходит снимок открытых сделок —
   * то, что произошло, пока исполнителя не было.
   */
  replay?: boolean;
}

export type DealStatus = 'accepted' | 'concluded';
export interface StoredDeal { id: HashId; status: DealStatus; agreement: Agreement; updated_at: string }

const fname = (id: string) => id.replace(':', '-');

export class ProviderDeals {
  /** party — сторона в сети (может появиться позже, после подключения узла к сети). */
  constructor(readonly dir: string, readonly keys: KeyPair, readonly behavior: DealBehavior<any>, private readonly partyOf: () => DealKeys | null = () => null) {
    for (const d of [this.qDir, this.aDir]) mkdirSync(d, { recursive: true });
  }
  get qDir() { return join(this.dir, 'quotes'); }
  get aDir() { return join(this.dir, 'agreements'); }

  quote(id: string): Quote | null {
    const p = join(this.qDir, `${id}.json`);
    return /^[A-Za-z0-9_-]{22}$/.test(id) && existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as Quote : null;
  }
  deal(id: HashId): StoredDeal | null {
    const p = join(this.aDir, `${fname(id)}.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as StoredDeal : null;
  }
  deals(): StoredDeal[] {
    return readdirSync(this.aDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(this.aDir, f), 'utf8')) as StoredDeal);
  }
  /**
   * Сделки, принятые, пока стороны в сети не было (узел не был на связи): привязать ключи наших ролей и ждать их условий.
   * Вызывать при подключении к сети, до снимка сделок (Party.open prepare); повтор безвреден.
   */
  bindAll(p: DealKeys | null = this.partyOf()) {
    if (!p) return;
    for (const d of this.deals()) {
      const pay = (d.agreement.offer.terms as { payment?: { plan?: Json; keys?: Record<string, Did> } } | null)?.payment;
      if (!pay?.keys) continue;
      for (const r of rolesOf(d.agreement.offer, this.keys.did)) if (pay.keys[r]) p.bindKey(pay.keys[r]!, d.id);
      if (pay.plan !== undefined) p.expectTerms?.(d.id, { plan: pay.plan, keys: pay.keys });
    }
  }
  /** Соглашение, в которое уже вошла котировка, или null. */
  private usedBy(quoteId: string): string | null { const p = join(this.qDir, `${quoteId}.used`); return existsSync(p) ? readFileSync(p, 'utf8').trim() : null; }
  /** Котировки, которые сейчас принимаются (между проверкой и записью есть ожидание). */
  private claiming = new Map<string, string>();
  private save(d: StoredDeal) { writeFileSync(join(this.aDir, `${fname(d.id)}.json`), JSON.stringify(d, null, 2) + '\n', { mode: 0o600 }); }

  handlers(): Record<string, MessageHandler> {
    const h: Record<string, MessageHandler> = {
      [MT_AGREEMENT_PROPOSE]: async env => {
        const v = verifyOffer((env.body as { offer?: unknown } | null)?.offer);
        if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
        const offer = v.offer;
        if (env.from !== offer.author) throw new AccordError('forbidden', 'предложение присылает его автор');
        const roles = rolesOf(offer, this.keys.did);
        if (!roles.length) throw new AccordError('forbidden', 'мы не сторона этого предложения');
        // то же предложение ещё раз (обрыв связи) — прежнее согласие; заключённая сделка не сбрасывается (spec 04 §Обмен)
        const have = this.deal(v.id);
        if (have) {
          const acc = have.agreement.acceptances.find(a => a.party === this.keys.did);
          if (acc) return replyTo(this.keys, env, { type: MT_AGREEMENT_ACCEPT, body: { acceptance: acc } as unknown as Json });
        }
        const now = Date.now();
        const myQuotes = offer.quotes.filter(q => q.issuer === this.keys.did);
        for (const q of myQuotes) {
          const stored = this.quote(q.id);
          if (!stored || stored.sig !== q.sig) throw new AccordError('forbidden', `котировка ${q.id} не выдавалась нами`);
          if (Date.parse(q.expires_at) <= now) throw new AccordError('expired', `котировка ${q.id} истекла`);
          // котировка входит в одно соглашение: под один резерв второй сделки нет (spec 04 §Котировка)
          const used = this.usedBy(q.id);
          if ((used && used !== v.id) || (this.claiming.has(q.id) && this.claiming.get(q.id) !== v.id)) throw new AccordError('conflict', `котировка ${q.id} уже вошла в другое соглашение`);
        }
        // автор действует за другого: доверенность проверяем до всего остального, отзыв — по сети в этот момент
        const principals: Record<string, PowerFields> = {};
        for (const [role, p] of Object.entries(offer.principals ?? {})) {
          if (!this.behavior.powers) throw new AccordError('forbidden', 'сделки по доверенности не принимаем');
          const r = await verifyPower(p.power, { representative: offer.author, principal: p.principal, profile: offer.profile, role, check: this.behavior.powers });
          if (!r.ok) throw new AccordError('forbidden', r.errors.join('; '));
          principals[role] = r.fields;
        }
        for (const q of myQuotes) this.claiming.set(q.id, v.id);
        try {
          if (this.behavior.accept) await this.behavior.accept(offer, { roles, myQuotes, principals });
        } finally { for (const q of myQuotes) if (this.claiming.get(q.id) === v.id) this.claiming.delete(q.id); }
        for (const q of myQuotes) writeFileSync(join(this.qDir, `${q.id}.used`), v.id + '\n');
        // ключ сделки из нашей котировки теперь — ключ этой сделки в сети
        const keys = ((offer.terms as { payment?: { keys?: Record<string, Did> } } | null)?.payment?.keys) ?? {};
        for (const r of roles) if (keys[r]) this.partyOf()?.bindKey(keys[r]!, v.id);
        const pay = (offer.terms as { payment?: { plan?: Json; keys?: Record<string, Did> } } | null)?.payment;
        if (pay?.plan !== undefined && pay.keys) this.partyOf()?.expectTerms?.(v.id, { plan: pay.plan, keys: pay.keys });
        const acting = this.behavior.actingFor ? await this.behavior.actingFor(offer, { roles, myQuotes }) : null;
        const acceptance = acceptOffer(this.keys, offer, new Date(), acting ?? undefined);
        this.save({ id: v.id, status: 'accepted', agreement: { offer, acceptances: [acceptance] }, updated_at: new Date().toISOString() });
        return replyTo(this.keys, env, { type: MT_AGREEMENT_ACCEPT, body: { acceptance } as unknown as Json });
      },
      [MT_AGREEMENT_COMPLETE]: async env => {
        const a = (env.body as { agreement?: Agreement } | null)?.agreement;
        const v = verifyAgreement(a);
        if (!v.ok) throw new AccordError('bad_request', v.errors.join('; '));
        if (!v.complete) throw new AccordError('bad_request', 'не все стороны подписали');
        if (env.from !== v.offer.author) throw new AccordError('forbidden', 'о заключении сообщает автор предложения');
        const mine = this.deal(v.id);
        if (!mine) throw new AccordError('not_found', 'мы не давали согласия на это предложение');
        if (mine.status !== 'concluded') {
          this.save({ id: v.id, status: 'concluded', agreement: a!, updated_at: new Date().toISOString() });
          if (this.behavior.concluded) await this.behavior.concluded(a!);
        }
        return replyTo(this.keys, env, { type: MT_AGREEMENT_STORED, body: { id: v.id } });
      },
    };
    if (this.behavior.quote) h[MT_QUOTE_REQUEST] = async env => {
      const r = await this.behavior.quote!(env);
      const q = signQuote(this.keys, { to: env.from, profile: r.profile, request: env.body, terms: r.terms, ttlMs: r.ttlMs });
      writeFileSync(join(this.qDir, `${q.id}.json`), JSON.stringify(q, null, 2) + '\n');
      return replyTo(this.keys, env, { type: MT_QUOTE, body: { quote: q } as unknown as Json });
    };
    return h;
  }
}
