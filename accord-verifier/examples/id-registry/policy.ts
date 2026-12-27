// Пример: реестр удостоверений личности. Проверяет документ, который выдают раз в жизни, и выдаёт паспорт человека
// с якорями по сферам (ADR 0012): организатор считает билеты на человека по якорю сферы events (`anchor`), площадка
// объявлений — лимиты по якорю сферы board (`anchor_board`), индексатор новостей — одна реакция и лимит комментариев
// на человека по якорю сферы news (`anchor_news`). Якоря разных сфер между собой не связать. Номер документа
// в паспорт не идёт.
import type { VerifierPolicy } from '../../src/index.ts';

type Doc = { country: string; number: string };
const isDoc = (d: unknown): d is Doc => !!d && typeof (d as Doc).country === 'string' && typeof (d as Doc).number === 'string';

export function idRegistryPolicy(): VerifierPolicy {
  return {
    name: 'Реестр удостоверений личности',
    kinds: ['person'],
    check: a => a.kind === 'person' && isDoc(a.claims.document) && typeof a.claims.name === 'string' ? { approve: true, days: 365 } : { reject: 'нужны name и document: { country, number }' },
    async derive(_kind, c, _now, ctx) {
      const d = c.document as Doc;
      return { name: c.name!, human: true, anchor: await ctx.anchor('events', d.country, d.number), anchor_board: await ctx.anchor('board', d.country, d.number), anchor_news: await ctx.anchor('news', d.country, d.number) };
    },
  };
}
