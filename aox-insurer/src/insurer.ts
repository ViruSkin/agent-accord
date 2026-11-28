// Фреймворк страховщика: берёт на себя риск стороны сделки за взнос. Обязательство обеспечено
// его собственным залогом в закрытом эскроу сделки (строка «возмещение»): её забирает застрахованный по
// факту независимой стороны (решению арбитра), поэтому платёжеспособность страховщика проверять не нужно.
// Покрытие и взнос запечатаны для покупателя, застрахованного и страховщика: курьер их не видит.
// Страховщик — организация: построен на фреймворке узла (aox-node). spec: 05 (выплаты из залога роли)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AoxError, percentFee, seal, unseal, isSealed, type PercentTariff, type Did, type Json, type Cond, type Offer, type HashId } from 'aox-core';
import type { DealEvent, PlanPublic, ShieldedAddress } from '../../aox-chain/src/index.ts';

interface ChainPayment { mode: string; plan: PlanPublic; keys: Record<string, Did>; pay_to: Record<string, ShieldedAddress>; currency: string }
const paymentOf = (offer: Offer) => (offer.terms as { payment?: ChainPayment } | null)?.payment;
interface Part { coverage: { amount: number; currency: string }; premium: { amount: number; currency: string } }
import { Node, type DealBehavior } from '../../aox-node/src/index.ts';

export const INSURER_ROLE = 'insurer';

/** Тариф: процент от покрытия (в сотых долях процента), не меньше min и не больше max. Взнос закрыт — его видят только стороны. */
export type InsurerTariff = PercentTariff;
export interface InsurerConfig { tariff: InsurerTariff; /** Наибольшее покрытие в одной сделке. */ max_coverage: number }

/** Возмещение освобождается только фактом другой стороны (не нашим и не застрахованного) — например, решением арбитра. */
function independentRelease(c: Cond, roles: Record<string, Did>, me: Did, insured: Did): boolean {
  if (!('fact' in c && 'by' in c) || typeof c.by !== 'string') return false;
  const d = roles[c.by];
  return !!d && d !== me && d !== insured;
}

export class Insurer {
  private constructor(readonly node: Node) {}

  static async init(dir: string, config: { public_url?: string | null; name?: string; tariff?: InsurerTariff; max_coverage?: number } = {}): Promise<Insurer> {
    await Node.init(dir, { public_url: config.public_url ?? null, ...(config.name ? { name: config.name } : {}) });
    writeFileSync(join(dir, 'insurer.json'), JSON.stringify({ tariff: config.tariff ?? { bp: 0, min: 0, max: 0, currency: 'RUB' }, max_coverage: config.max_coverage ?? 0 }, null, 2) + '\n');
    return Insurer.open(dir);
  }
  static async open(dir: string): Promise<Insurer> { return new Insurer(await Node.open(dir)); }
  get did(): Did { return this.node.did; }

  config(): InsurerConfig {
    const p = join(this.node.dir, 'insurer.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as InsurerConfig : { tariff: { bp: 0, min: 0, max: 0, currency: 'RUB' }, max_coverage: 0 };
  }

  /** Условия из нашей котировки (запечатаны и для нас). */
  private async part(q: { terms: Json }): Promise<Part | null> {
    const s = (q.terms as { sealed?: unknown }).sealed;
    if (!isSealed(s)) return null;
    try { return await unseal(s, this.node.keys) as unknown as Part; } catch { return null; }
  }

  behavior(extra: DealBehavior = {}): DealBehavior {
    const me = this.did;
    const cfg = () => this.config();
    const node = this.node;
    const self = this;
    return {
      ...extra,
      // котировка: взнос за покрытие указанной суммы для указанного застрахованного
      async quote(req) {
        const c = cfg();
        const b = req.body as { coverage?: { amount?: number; currency?: string }; insured?: string } | null;
        if (!b?.coverage || !Number.isSafeInteger(b.coverage.amount) || b.coverage.currency !== c.tariff.currency || typeof b.insured !== 'string')
          throw new AoxError('bad_request', `{ coverage: { amount, currency: "${c.tariff.currency}" }, insured: did }`);
        if (b.coverage.amount! > c.max_coverage) throw new AoxError('forbidden', `покрытие больше ${c.max_coverage}`);
        const part = { coverage: b.coverage, premium: { amount: percentFee(c.tariff, b.coverage.amount!), currency: c.tariff.currency } };
        return { profile: 'insurer/v0', ttlMs: 10 * 60_000, terms: { sealed: await seal(part as unknown as Json, [...new Set([req.from, b.insured as Did, me])]) as unknown as Json, insured: b.insured, tariff: c.tariff as unknown as Json,
          deal_key: node.dealKey(`quote:${req.id}`), pay_to: node.payTo() as unknown as Json } };
      },
      async accept(offer: Offer, ctx) {
        if (!ctx.roles.includes(INSURER_ROLE) || ctx.roles.length !== 1) throw new AoxError('forbidden', 'мы в соглашениях только страховщик');
        const q = ctx.myQuotes[0];
        if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as unknown as { insured: Did; deal_key: Did; pay_to: ShieldedAddress };
        const part = await self.part(q);
        if (!part) throw new AoxError('forbidden', 'наша котировка не открывается');
        const insuredRole = Object.entries(offer.roles).find(([, d]) => d === qt.insured)?.[0];
        if (!insuredRole) throw new AoxError('forbidden', 'застрахованный — не сторона сделки');
        const p = paymentOf(offer);
        if (!p?.plan || p.currency !== part.premium.currency) throw new AoxError('forbidden', 'нет плана оплаты в нашей валюте');
        const premium = p.plan.payouts.find(x => x.to === INSURER_ROLE);
        if (!premium || premium.from_deposit !== insuredRole || premium.amount_from !== undefined) throw new AoxError('forbidden', 'в плане нет нашего взноса из залога застрахованного');
        const claims = p.plan.payouts.filter(x => x.from_deposit === INSURER_ROLE);
        if (!claims.length || claims.some(x => x.to !== insuredRole)) throw new AoxError('forbidden', 'возмещение — только застрахованному');
        if (!claims.every(x => independentRelease(x.release, offer.roles, me, qt.insured))) throw new AoxError('forbidden', 'возмещение — только по факту независимой стороны (решению арбитра)');
        if (p.keys?.[INSURER_ROLE] !== qt.deal_key || JSON.stringify(p.pay_to?.[INSURER_ROLE]) !== JSON.stringify(qt.pay_to)) throw new AoxError('forbidden', 'ключ или адрес страховщика — не из нашей котировки');
        if (extra.accept) await extra.accept(offer, ctx);
      },
      // оплата заблокирована — вносим залог в размере покрытия (строка «возмещение» застрахованному): обязательство обеспечено сразу
      escrow: async (e: DealEvent) => {
        const d = node.deals().deal(e.escrow as HashId);
        if (e.kind === 'opened' && d) {
          const offer = d.agreement.offer, p = paymentOf(offer);
          const q = offer.quotes.find(x => x.issuer === me);
          const part = q ? await self.part(q) : null;
          const insuredRole = Object.entries(offer.roles).find(([, x]) => x === (q?.terms as { insured?: Did } | undefined)?.insured)?.[0];
          const idx = p?.plan.payouts.findIndex(x => x.from_deposit === INSURER_ROLE) ?? -1;
          if (p && part && insuredRole && idx >= 0 && p.pay_to[insuredRole]) {
            try { await node.deposit(e.escrow as HashId, INSURER_ROLE, p.currency, [{ payout: idx, cap: part.coverage.amount, to: p.pay_to[insuredRole]! }]); }
            catch { /* не хватает средств — магазин не передаст товар, сделка вернётся к сроку */ }
          }
        }
        if (extra.escrow) return extra.escrow(e);
      },
    };
  }
}
