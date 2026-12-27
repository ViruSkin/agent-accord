// Пример: подписки и покупки цифрового (media/v0, ADR 0017) для ИИ-агентов через шлюз. ИИ находит сервис или вещь
// (accord_search по схеме media), подписывает человека — с его согласием «продлевать до отмены, не дороже X», — покупает
// или берёт напрокат, включает фильм или трек, читает канал, отменяет подписку. Продлевает агент сам в конце периода;
// подорожало — событие media.renewal_problem: спроси человека.
import { z } from 'zod';
import type { Json, Did } from 'accord-core';
import { subscribe, purchase, purchaseFor, cancelSubscription, play, readPosts, resumeSubscriptions, onRenewalProblem, fieldsOf, type ChainRef, type Service } from '../../../accord-agent/examples/media/media.ts';
import { ACCESS_TYPE } from '../../../accord-agent/examples/media/profile.ts';
import type { Gateway } from '../../src/gateway.ts';
import { askHuman, type HitBook, type Tool, type Sphere } from '../../src/tools.ts';

const started = new WeakSet<Gateway>();
/** Вместе со шлюзом: разовые триггеры продления подписок и вопросы человеку о продлении. */
export function startMedia(gw: Gateway) {
  if (started.has(gw)) return;
  started.add(gw);
  resumeSubscriptions(gw.agent);
  onRenewalProblem(e => gw.push('media.renewal_problem', e as unknown as Json));
}

export const mediaSphere = (o: { chain: ChainRef }): Sphere => ({
  name: 'media', title: 'Цифровые подписки и покупки', schemas: ['media'], start: startMedia, tools: mediaTools(o),
  about: 'Онлайн-кино, музыка, каналы: подписка с продлением по согласию, покупка навсегда и прокат, просмотр, посты, отмена.',
});

export function mediaTools(o: { chain: ChainRef }) {
  return (gw: Gateway, book: HitBook): Tool[] => {
    startMedia(gw);
    const svcOf = (hit: string): Service => { const h = book.get(hit); if (!h.url) throw new Error('у сервиса неизвестен адрес'); return { did: h.author as Did, url: h.url }; };
    const price = (m: { amount: number; currency: string }) => `${m.amount / 100} ${m.currency}`;
    return [{
      name: 'media_subscribe', title: 'Оформить подписку',
      description: 'По находке media.service: подписка на план, деньги — в начале периода. Человек подтверждает цену и согласие: шлюз продлевает сам в конце каждого периода, пока цена не выше max_price (по умолчанию — текущая). Подорожало — событие media.renewal_problem.',
      input: z.object({ hit: z.string(), plan: z.string(), max_price: z.number().int().positive().optional().describe('потолок цены продления в минимальных единицах') }),
      async run(x) {
        const svc = svcOf(String(x.hit));
        const rec = book.get(String(x.hit)).record.body as { name: string; plans: { id: string; title: string; period_days: number; price: { amount: number; currency: string } }[] };
        const plan = rec.plans.find(p => p.id === x.plan);
        if (!plan) throw new Error(`у сервиса нет плана ${String(x.plan)}: ${rec.plans.map(p => p.id).join(', ')}`);
        const max = Number(x.max_price ?? plan.price.amount);
        return askHuman(gw, `Подписка «${plan.title}» в «${rec.name}»: ${price(plan.price)} за ${plan.period_days} дн.; продлевать до отмены, не дороже ${max / 100}`, { service: rec.name, plan: plan.id, price: plan.price, period_days: plan.period_days, renew_up_to: max } as unknown as Json, async () => {
          const r = await subscribe(gw.agent, svc, plan.id, { chain: o.chain, maxPrice: max });
          return { agreement: r.id, until: fieldsOf(r.access).until } as unknown as Json;
        }, { payee: { id: svc.did, name: rec.name }, amount: plan.price, items: [{ id: plan.id, title: plan.title, quantity: 1 }] });
      },
    }, {
      name: 'media_buy', title: 'Купить или взять напрокат',
      description: 'По находке media.item: купить навсегда или напрокат (rental_hours в записи). for_principal — купить за доверителя по доверенности человека (accord_powers): доступ получит доверитель; from_allowance — заплатить из его средств, а не деньгами человека.',
      input: z.object({ hit: z.string(), for_principal: z.string().optional(), from_allowance: z.string().optional() }),
      async run(x) {
        const h = book.get(String(x.hit)), rec = h.record.body as { code: string; title: string; price?: { amount: number; currency: string }; rental_hours?: number | null };
        if (!rec.price) throw new Error('эту вещь не продают отдельно — она по подписке');
        const svc = svcOf(String(x.hit));
        const forP = x.for_principal ? String(x.for_principal) as Did : null;
        if (x.from_allowance && !forP) throw new Error('из средств доверителя — только покупка за него (for_principal)');
        if (forP && !gw.agent.powerFor(forP, 'media/v0', 'buyer')) throw new Error('нет действующей доверенности от этого доверителя на покупки здесь');
        const who = forP ? ` — за доверителя ${forP.slice(0, 24)}…${x.from_allowance ? ', из его средств' : ''}` : '';
        return askHuman(gw, `${rec.rental_hours ? `Напрокат на ${rec.rental_hours} ч` : 'Купить навсегда'}: «${rec.title}» — ${price(rec.price)}${who}`, { item: rec.code, title: rec.title, price: rec.price, rental_hours: rec.rental_hours ?? null, for_principal: forP, from_allowance: (x.from_allowance as string | undefined) ?? null } as unknown as Json, async () => {
          if (forP) {
            const r = await purchaseFor(gw.agent, svc, { item: rec.code }, { chain: o.chain, principal: forP, holder: gw.agent.takeHolderFor(forP), ...(x.from_allowance ? { allowance: String(x.from_allowance) } : {}) });
            return { agreement: r.id, price: r.price, note: 'доступ выдан доверителю: он заберёт его у сервиса' } as unknown as Json;
          }
          const r = await purchase(gw.agent, svc, { item: rec.code }, { chain: o.chain });
          return { agreement: r.id, until: fieldsOf(r.access).until } as unknown as Json;
        }, { payee: { id: svc.did, name: String((h.claims as Record<string, unknown> | undefined)?.legal_name ?? svc.did) }, amount: rec.price, items: [{ id: rec.code, title: rec.title, quantity: 1 }] });
      },
    }, {
      name: 'media_play', title: 'Смотреть или слушать',
      description: 'Включить фильм или трек (находка media.item): шлюз покажет сервису код владения доступом, выписанный ему (пересланный чужой не сработает).',
      input: z.object({ hit: z.string() }),
      async run(x) {
        const rec = book.get(String(x.hit)).record.body as { code: string };
        return await play(gw.agent, svcOf(String(x.hit)), rec.code) as unknown as Json;
      },
    }, {
      name: 'media_posts', title: 'Читать канал',
      description: 'Посты канала (находка media.service вида channel): открываются те, что вышли до конца подписки человека.',
      input: z.object({ hit: z.string() }),
      async run(x) { return { posts: await readPosts(gw.agent, svcOf(String(x.hit))) } as unknown as Json; },
    }, {
      name: 'media_cancel', title: 'Отменить подписку',
      description: 'Отменить подписку (находка media.service): следующего периода не будет, оплаченный действует до конца.',
      input: z.object({ hit: z.string() }),
      async run(x) {
        const svc = svcOf(String(x.hit));
        return askHuman(gw, `Отменить подписку в «${(book.get(String(x.hit)).record.body as { name: string }).name}»`, { service: svc.did } as unknown as Json, async () => { cancelSubscription(gw.agent, svc.did); return { cancelled: true } as unknown as Json; });
      },
    }, {
      name: 'media_list', title: 'Мои подписки и покупки',
      description: 'Доступы человека: подписки (до какого числа), прокат, покупки.',
      input: z.object({}),
      async run() { return { access: gw.agent.documents.list(ACCESS_TYPE).map(h => fieldsOf(h)) } as unknown as Json; },
    }];
  };
}
