// Подписка на поиск (spec 03 §Подписка на поиск, ADR 0055): тарифы — запись accord.pricing в журнале индексатора,
// пропуск — на одноразовый ключ агента. Платит тот, кто ищет; регистрация участников и место в выдаче не продаются.
// Как принять оплату, решает индексатор (пример — сделка через эскроу сети: examples/search-pass).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  signSearchPass, pricingErrors, replyTo, AccordError, RT_PRICING, MT_INDEXER_PRICING, MT_INDEXER_PRICING_LIST, MT_INDEXER_PASS, MT_INDEXER_PASS_ISSUED,
  type Did, type Json, type MessageHandler, type Pricing, type SearchPass, type SearchPlan,
} from 'accord-core';
import type { Indexer, SearchGrant } from './indexer.ts';

interface Held { pass: SearchPass; used: number }

export class SearchAccess {
  /** Бесплатные поиски за последний час — по отправителю; только в памяти (это подарок, не обязательство). */
  private free = new Map<Did, number[]>();
  constructor(readonly ix: Indexer, readonly pricing: Pricing) {
    const e = pricingErrors(pricing);
    if (e.length) throw new Error(`тарифы: ${e.join('; ')}`);
  }
  private get file() { return join(this.ix.dir, 'search-passes.json'); }
  private held(): Record<string, Held> { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Held> : {}; }
  private save(h: Record<string, Held>) { writeFileSync(this.file, JSON.stringify(h)); }

  /** Опубликовать тарифы (если изменились) и пускать к поиску по ним. */
  async use(): Promise<void> {
    const last = (await this.ix.log.list()).filter(r => r.type === RT_PRICING).at(-1);
    if (JSON.stringify(last?.body) !== JSON.stringify(this.pricing)) await this.ix.log.append({ type: RT_PRICING, body: this.pricing as unknown as Json });
    this.ix.useSearchGate(from => this.grant(from));
  }
  plan(id: string): SearchPlan | null { return this.pricing.plans.find(p => p.id === id) ?? null; }

  /** Выдать пропуск на ключ владельца: оплачено — решает тот, кто принимает оплату. after — продление встык. */
  issue(holder: Did, planId: string, after?: string): SearchPass {
    const plan = this.plan(planId);
    if (!plan) throw new Error('нет такого тарифа');
    const h = this.held();
    if (h[holder]) return h[holder]!.pass;
    const start = Math.max(Date.now(), after ? Date.parse(after) || 0 : 0);
    const pass = signSearchPass(this.ix.keys, { holder, plan: plan.id, from: new Date(start).toISOString(), until: new Date(start + plan.period_ms).toISOString(), searches: plan.searches });
    h[holder] = { pass, used: 0 };
    this.save(h);
    return pass;
  }
  pass(holder: Did): (SearchPass & { used: number }) | null { const x = this.held()[holder]; return x ? { ...x.pass, used: x.used } : null; }

  /** Пустить к поиску: действующий пропуск этого ключа (с остатком поисков) или бесплатная квота. null — можно. */
  admit(from: Did, now = Date.now()): string | null { const g = this.grant(from, now); return typeof g === 'string' ? g : null; }

  /**
   * То же, со сроком: { until } — до какого момента действует допуск (конец пропуска; для бесплатной квоты — час).
   * Проверка и учёт расхода — в одном синхронном шаге: разовый поиск (каждая страница) и открытие подписки на запрос
   * списывают по одному поиску одинаково (spec 03 §Подписка на поиск).
   */
  grant(from: Did, now = Date.now()): SearchGrant {
    const h = this.held(), x = h[from];
    if (x) {
      const live = now >= Date.parse(x.pass.from) && now < Date.parse(x.pass.until);
      if (live && (x.pass.searches === null || x.used < x.pass.searches)) { x.used++; this.save(h); return { until: Date.parse(x.pass.until) }; }
    }
    const lim = this.pricing.free_per_hour;
    if (lim) {
      const recent = (this.free.get(from) ?? []).filter(t => t > now - 3_600_000);
      if (recent.length < lim) { recent.push(now); this.free.set(from, recent); return { until: now + 3_600_000 }; }
      this.free.set(from, recent);
    }
    return x ? 'пропуск истёк или поиски по нему кончились — нужна подписка' : 'поиск по подписке: тарифы — indexer.pricing';
  }

  handlers(): Record<string, MessageHandler> {
    return {
      [MT_INDEXER_PRICING]: async env => replyTo(this.ix.keys, env, { type: MT_INDEXER_PRICING_LIST, body: this.pricing as unknown as Json }),
      [MT_INDEXER_PASS]: async env => {
        const x = this.held()[env.from];
        if (!x) throw new AccordError('not_found', 'пропуска на этот ключ нет');
        return replyTo(this.ix.keys, env, { type: MT_INDEXER_PASS_ISSUED, body: { pass: x.pass, used: x.used } as unknown as Json });
      },
    };
  }
}
