// Фреймворк страховщика: берёт на себя риск стороны сделки за взнос. Обязательство обеспечено
// его собственным депозитом в эскроу сделки: возмещение леджер выплачивает из этого депозита по
// факту независимой стороны (решению арбитра), поэтому платёжеспособность страховщика проверять не нужно.
// Страховщик — организация: построен на фреймворке узла (aox-node). spec: 05 (выплаты из залога роли)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AoxError, tariffFee, type ArbiterTariff, type Did, type Json, type EscrowPlan, type Cond, type Offer, type EscrowUpdate } from 'aox-core';
import { Node, type DealBehavior } from '../../aox-node/src/index.ts';

export const INSURER_ROLE = 'insurer';

/** Тариф: процент от покрытия (в сотых долях процента), не меньше min и не больше max. */
export type InsurerTariff = ArbiterTariff;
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

  /** Сколько мы должны внести в сделку: сумма возмещений из нашего депозита. */
  static coverageOf(plan: EscrowPlan): number { return plan.payouts.filter(p => p.from_deposit === INSURER_ROLE).reduce((s, p) => s + p.cap, 0); }

  behavior(extra: DealBehavior = {}): DealBehavior {
    const me = this.did;
    const cfg = () => this.config();
    const node = this.node;
    return {
      ...extra,
      // котировка: взнос за покрытие указанной суммы для указанного застрахованного
      async quote(req) {
        const c = cfg();
        const b = req.body as { coverage?: { amount?: number; currency?: string }; insured?: string } | null;
        if (!b?.coverage || !Number.isSafeInteger(b.coverage.amount) || b.coverage.currency !== c.tariff.currency || typeof b.insured !== 'string')
          throw new AoxError('bad_request', `{ coverage: { amount, currency: "${c.tariff.currency}" }, insured: did }`);
        if (b.coverage.amount! > c.max_coverage) throw new AoxError('forbidden', `покрытие больше ${c.max_coverage}`);
        return { profile: 'insurer/v0', ttlMs: 10 * 60_000, terms: { coverage: b.coverage as Json, premium: { amount: tariffFee(c.tariff, b.coverage.amount!), currency: c.tariff.currency }, insured: b.insured, tariff: c.tariff as unknown as Json } };
      },
      async accept(offer: Offer, ctx) {
        if (!ctx.roles.includes(INSURER_ROLE) || ctx.roles.length !== 1) throw new AoxError('forbidden', 'мы в соглашениях только страховщик');
        const q = ctx.myQuotes[0];
        if (!q) throw new AoxError('forbidden', 'в предложении нет нашей котировки');
        const qt = q.terms as { coverage: { amount: number; currency: string }; premium: { amount: number; currency: string }; insured: Did };
        const insuredRole = Object.entries(offer.roles).find(([, d]) => d === qt.insured)?.[0];
        if (!insuredRole) throw new AoxError('forbidden', 'застрахованный — не сторона сделки');
        const plan = (offer.terms as { payment?: EscrowPlan } | null)?.payment;
        if (!plan || plan.currency !== qt.premium.currency) throw new AoxError('forbidden', 'нет плана оплаты в нашей валюте');
        const premium = plan.payouts.find(p => p.to === INSURER_ROLE);
        if (!premium || premium.cap !== qt.premium.amount || premium.amount_from !== undefined) throw new AoxError('forbidden', 'в плане нет нашего взноса по котировке');
        const claims = plan.payouts.filter(p => p.from_deposit === INSURER_ROLE);
        if (claims.some(p => p.to !== insuredRole)) throw new AoxError('forbidden', 'возмещение — только застрахованному');
        if (Insurer.coverageOf(plan) !== qt.coverage.amount) throw new AoxError('forbidden', 'покрытие в плане не совпадает с котировкой');
        if (!claims.every(p => independentRelease(p.release, offer.roles, me, qt.insured))) throw new AoxError('forbidden', 'возмещение — только по факту независимой стороны (решению арбитра)');
        if (extra.accept) await extra.accept(offer, ctx);
      },
      // оплата заблокирована — вносим депозит в размере покрытия: обязательство обеспечено сразу
      escrow: async (u: EscrowUpdate) => {
        const c = u.change;
        const plan = (node.deals().deal(u.escrow.id)?.agreement.offer.terms as { payment?: EscrowPlan } | null)?.payment;
        if (c.kind === 'opened' && plan && !u.escrow.deposits.some(d => d.role === INSURER_ROLE)) {
          const cov = Insurer.coverageOf(plan);
          if (cov > 0) { try { await node.deposit(u.escrow.id, cov, INSURER_ROLE); } catch { /* не хватает средств — сделка вернётся к сроку */ } }
        }
        if (extra.escrow) return extra.escrow(u);
      },
    };
  }
}
