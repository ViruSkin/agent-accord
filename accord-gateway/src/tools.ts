// Инструменты шлюза для ИИ-агентов — общие, без знания сферы. Сферы добавляют свои (examples/).
import { z } from 'zod';
import type { Json, Did, MessageHandler } from 'accord-core';
import { describeHit, type Hit, type QueryTemplate } from '../../accord-agent/src/index.ts';
import type { Gateway } from './gateway.ts';
import { ap2Tools } from './ap2/ap2.ts';
import type { PaymentRequest } from './ap2/mandates.ts';

export interface Tool {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  run(args: Record<string, unknown>): Promise<Json>;
}

/**
 * Сфера — набор инструментов из примеров (второй слой: покупки, поездки, подписки…). Ядро шлюза о сферах не знает;
 * ИИ получает инструменты сферы, только когда она нужна, — описания всех сфер сразу не занимают его контекст.
 */
export interface Sphere {
  name: string;
  title: string;
  /** Одна строка для ИИ: что можно делать в этой сфере. */
  about: string;
  /** Схемы индексаторов: поиск по такой схеме открывает сферу сам. */
  schemas?: string[];
  /** Открыта сразу (например, документы человека нужны в нескольких сферах). */
  always?: boolean;
  /** Запуск вместе со шлюзом, открыта сфера или нет (например, разовые триггеры продления подписок). */
  start?(gw: Gateway): void;
  /** Сообщения, которые шлюз принимает от других участников по этой сфере (например, котировки, когда человек продаёт). */
  handlers?(gw: Gateway): Record<string, MessageHandler>;
  tools(gw: Gateway, book: HitBook): Tool[];
}

/** Сферы одного подключения ИИ: какие открыты, открыть. */
export interface SphereControl {
  list(): { name: string; title: string; about: string; open: boolean; schemas: string[] }[];
  /** Открыть сферу и вернуть её инструменты. */
  open(name: string): Tool[];
  /** Открыть сферы этой схемы; имена тех, что открылись сейчас. */
  openForSchema(schema: string): string[];
  /** Инструменты открытых сфер. */
  tools(): Tool[];
}

const toolCard = (t: Tool) => ({ name: t.name, title: t.title, description: t.description, input: z.toJSONSchema(t.input) as unknown as Json });

/** Найденное запоминается под короткими номерами, чтобы ИИ мог сослаться на позицию. */
export class HitBook {
  private hits = new Map<string, Hit>();
  private n = 0;
  put(h: Hit): string { const id = `h${++this.n}`; this.hits.set(id, h); return id; }
  get(id: string): Hit { const h = this.hits.get(id); if (!h) throw new Error(`нет находки ${id} — сначала accord_search`); return h; }
}

const filterSchema = z.object({
  path: z.string().describe('путь к полю по схеме, через точку; для свойств вариантов: variants.attributes.<имя>'),
  op: z.enum(['eq', 'in', 'range']),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  values: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  min: z.union([z.number(), z.string()]).optional(),
  max: z.union([z.number(), z.string()]).optional(),
  currency: z.string().optional(),
});

export function coreTools(gw: Gateway, book: HitBook, spheres?: SphereControl): Tool[] {
  const a = gw.agent;
  return [
    {
      name: 'accord_whoami', title: 'Кто я в Accord',
      description: 'Идентичность человека (did), паспорт, подключённые индексаторы и узлы, задана ли его зона (примерное место) и адрес. Вызывай первым.',
      input: z.object({}),
      async run() {
        const c = a.credentialState(), o = gw.owner();
        return { did: a.did, passport: c ? c.status : 'нет', indexers: a.indexers().map(i => ({ did: i.did, url: i.url, schemas: i.schemas.map(s => s.name) })),
          own_nodes: a.nodes.list().filter(n => !n.dropped).map(n => ({ did: n.did, url: n.url, name: String(n.claims.legal_name ?? n.name) })),
          zone_set: !!o.zone, address_set: !!o.address, payments_need_human_confirmation: true } as unknown as Json;
      },
    },
    {
      name: 'accord_add_indexer', title: 'Подключить индексатор',
      description: 'Подключить индексатор по ссылке. Шлюз сам узнает его did и схемы данных.',
      input: z.object({ url: z.string().describe('ссылка на индексатор, например http://127.0.0.1:7300') }),
      async run(x) { const e = await a.addIndexer(String(x.url)); return { did: e.did, schemas: e.schemas.map(s => ({ name: s.name, version: s.version, record_types: Object.keys(s.body.record_types) })) } as unknown as Json; },
    },
    {
      name: 'accord_add_node', title: 'Добавить узел в свой список',
      description: 'Добавить узел организации по ссылке в свой список — без индексатора. Шлюз проверит паспорт организации по доверенным аккредиторам человека, возьмёт схемы и записи и подпишется на изменения. accord_search ищет и по своему списку.',
      input: z.object({ url: z.string().describe('ссылка на узел, например http://127.0.0.1:7400') }),
      async run(x) { const n = await a.nodes.add(String(x.url)); return { did: n.did, name: String(n.claims.legal_name ?? n.name), passport_until: n.credential.expires_at } as unknown as Json; },
    },
    {
      name: 'accord_schemas', title: 'Схемы данных индексаторов',
      description: 'Схемы подключённых индексаторов: типы записей, поля, по каким полям можно фильтровать (filter), искать текстом (search), оси вариантов. Нужны, чтобы составить запрос accord_search.',
      input: z.object({ name: z.string().optional().describe('имя схемы; без него — все') }),
      async run(x) {
        const out: Record<string, Json> = {};
        for (const s of a.nodes.schemas()) if (!x.name || s.name === x.name) out[s.name] = s.body as unknown as Json;
        for (const ix of a.indexers()) for (const s of ix.schemas) if (!x.name || s.name === x.name) out[s.name] = s.body as unknown as Json;
        return out;
      },
    },
    {
      name: 'accord_search', title: 'Поиск',
      description: 'Поиск у подключённых индексаторов и в своём списке узлов по схеме. Ответы проверяются (подписи, соответствие запросу). Находки — с короткими номерами (h1, h2…) для следующих шагов, с репутацией автора записи. near_me — в радиусе от зоны человека. Поиск по схеме сферы открывает её инструменты.',
      input: z.object({
        schema: z.string().describe('имя схемы из accord_schemas'),
        type: z.string().describe('тип записи из схемы'),
        filters: z.array(filterSchema).optional(),
        text: z.string().optional().describe('все слова должны встретиться в текстовых полях'),
        near_me_radius_m: z.number().int().positive().optional(),
        group: z.enum(['object', 'variant']).optional().describe('variant — по строке на каждый подходящий вариант'),
        sort: z.array(z.union([z.object({ by: z.literal('distance') }), z.object({ path: z.string(), dir: z.enum(['asc', 'desc']).optional(), currency: z.string().optional() })])).min(1).max(3).optional()
          .describe('порядок выдачи: поля с фильтром (деньги — с currency) или { by: "distance" } вместе с near_me_radius_m; при равенстве — по id. Порядок индексатора проверяется по самим записям'),
      }),
      async run(x) {
        const t: QueryTemplate = { schema: String(x.schema), type: String(x.type) };
        if (x.filters) t.filters = x.filters as QueryTemplate['filters'];
        if (x.text) t.text = String(x.text);
        if (x.group) t.group = x.group as 'object' | 'variant';
        if (x.sort) t.sort = x.sort as QueryTemplate['sort'];
        if (x.near_me_radius_m) {
          const z0 = gw.owner().zone;
          if (!z0) throw new Error('зона человека не задана — поиск рядом невозможен');
          t.near = { ...z0, radius_m: Number(x.near_me_radius_m) };
        }
        const { outcomes, hits } = await a.searchEverywhere(t);
        // репутацию авторов записей считаем сами — по отзывам с индексаторов, только со справками доверенных сетей
        const reps = new Map<string, unknown>();
        for (const h of hits) if (!reps.has(h.author)) {
          const r = await a.reputation(h.author, gw.trustedChains);
          reps.set(h.author, { reviewed_deals: r.reviewed_deals, rating: r.rating, disputed: r.disputed, refunded: r.refunded });
        }
        const opened = spheres?.openForSchema(t.schema) ?? [];
        return {
          indexers: outcomes.map(o => ({ indexer: o.indexer, found: o.total, problems: o.errors })),
          hits: hits.map(h => ({ id: book.put(h), summary: describeHit(h), author: h.author, author_claims: h.claims, author_reputation: reps.get(h.author), variants: h.variants, distance_m: h.distance_m, record: h.record.body })),
          ...(opened.length ? { spheres_opened: opened, note: 'открыты инструменты сфер — список инструментов обновлён (если клиент его не обновил — accord_open_sphere покажет их, вызов через accord_call)' } : {}),
        } as unknown as Json;
      },
    },
    {
      name: 'accord_deals', title: 'Сделки',
      description: 'Заключённые соглашения человека: id, профиль, стороны.',
      input: z.object({}),
      async run() { return a.deals.agreements().map(d => ({ id: d.id, profile: d.agreement.offer.profile, roles: d.agreement.offer.roles, terms: d.agreement.offer.terms })) as unknown as Json; },
    },
    {
      name: 'accord_report', title: 'Сообщить факт по сделке',
      description: 'Факт исполнения от имени человека по его сделке; словарь событий задаёт профиль сделки (accord_deals). Факт может сразу освободить выплату. Подтверждает человек.',
      input: z.object({ agreement: z.string(), event: z.string(), data: z.record(z.string(), z.any()).optional() }),
      async run(x) {
        const id = String(x.agreement), event = String(x.event), data = (x.data ?? {}) as Record<string, Json>;
        if (!a.deals.agreement(id as never)) throw new Error('нет такой сделки');
        return askHuman(gw, `Сообщить «${event}» по сделке ${id.slice(0, 18)}…`, { agreement: id, event, data }, async () => {
          const r = await a.deals.fact(id as never, event, data);
          if (!r.ok) throw new Error(r.error ?? 'сеть не приняла факт');
          return { accepted_in_block: r.height } as unknown as Json;
        });
      },
    },
    {
      name: 'accord_review', title: 'Отзыв о стороне сделки',
      description: 'После закрытия сделки — отзыв человека о стороне сделки (role — роль из соглашения): оценка 1–5 и текст. Отзыв привязан к сделке справкой сети, без сделки его не оставить. Публикуется от имени человека — подтверждает человек.',
      input: z.object({ agreement: z.string(), role: z.string(), rating: z.number().int().min(1).max(5), text: z.string() }),
      async run(x) {
        const input = { agreement: String(x.agreement), role: String(x.role), rating: Number(x.rating), text: String(x.text) };
        if (!a.party?.deal(input.agreement)?.closed) throw new Error('сделка ещё не закрыта в сети');
        return askHuman(gw, `Отзыв ${input.rating}★ о роли ${input.role}`, input as unknown as Json, async () => {
          const r = await a.review(input);
          return { written: r.record.seq, sent_to_indexers: r.sent.length } as unknown as Json;
        });
      },
    },
    {
      name: 'accord_reputation', title: 'Репутация участника',
      description: 'Репутация участника — считается здесь, по проверенным отзывам с индексаторов: число сделок с отзывами, средняя оценка, доли споров, возвратов и решений арбитра. Для арбитра — насколько его решения в пользу исполнителя (1 — всегда за исполнителя, 0 — всегда за человека).',
      input: z.object({ subject: z.string().describe('did участника') }),
      async run(x) { return (await a.reputation(String(x.subject) as Did, gw.trustedChains)) as unknown as Json; },
    },
    {
      name: 'accord_next_event', title: 'Дождаться события',
      description: 'Ждать следующее событие после номера after: решение человека, сделка, оплата, факты других сторон, выплаты, события сфер. Возвращается, как только событие произошло. Клиенту с подписками удобнее ресурс accord://events.',
      input: z.object({ after: z.number().int().min(0).optional().describe('номер последнего полученного события; 0 — с начала') }),
      async run(x) { return (await gw.nextEvent(Number(x.after ?? 0))) as unknown as Json; },
    },
    ...powerTools(gw),
    ...moneyTools(gw),
    ...voteTools(gw),
    ...ap2Tools(gw),
    ...(spheres ? sphereTools(spheres) : []),
  ];
}

/**
 * Доверенности и средства по доверенности (spec 04 §Сделка по доверенности, spec 12 §Трата по доверенности): выдать,
 * принять, отозвать; открыть средства, принять, закрыть. Всё, что говорит от имени человека или двигает деньги, —
 * с его подтверждением. Сделки за доверителя — инструменты сфер (параметр for_principal).
 */
function powerTools(gw: Gateway): Tool[] {
  const a = gw.agent;
  const day = 86_400_000;
  return [{
    name: 'accord_powers', title: 'Доверенности и средства',
    description: 'Доверенности, которые держит человек (он — представитель: от кого, на какие сферы и роли, до какого числа, остались ли ключи для покупок), которые он выдал, и средства по доверенности: открытые ему (сколько осталось) и открытые им.',
    input: z.object({}),
    async run() {
      return { held: a.powersHeld(), granted: a.powersGranted().map(h => ({ id: h.document.id, representative: h.document.holder, expires_at: h.document.expires_at })),
        allowances_held: a.allowancesHeld(), allowances_opened: a.allowancesOpened() } as unknown as Json;
    },
  }, {
    name: 'accord_power_grant', title: 'Выдать доверенность',
    description: 'Доверенность от имени человека представителю (did): сферы (profiles, имена без версии, "*" — любые), роли (например buyer, seller), срок в днях. Подписывает человек со своим паспортом. Результат — набор (доверенность, адрес для выплат, ключи для покупок): передай его представителю, у него — accord_power_accept.',
    input: z.object({ representative: z.string(), profiles: z.array(z.string()).min(1), roles: z.array(z.string()).min(1), days: z.number().int().positive().max(366) }),
    async run(x) {
      const rep = String(x.representative) as Did, scope = { profiles: (x.profiles as string[]), roles: (x.roles as string[]) };
      return askHuman(gw, `Доверенность для ${rep.slice(0, 24)}… на ${scope.profiles.join(', ')} в ролях ${scope.roles.join(', ')}, ${Number(x.days)} дн.`, { representative: rep, ...scope, days: Number(x.days) } as unknown as Json,
        async () => ({ kit: a.grantPowerKit(rep, scope, { ttlMs: Number(x.days) * day }) }) as unknown as Json);
    },
  }, {
    name: 'accord_power_accept', title: 'Принять доверенность',
    description: 'Принять набор доверенности, который прислал доверитель (результат его accord_power_grant). Принимается только выданная этому человеку.',
    input: z.object({ kit: z.record(z.string(), z.any()) }),
    async run(x) {
      if (!a.acceptPower(x.kit as never)) throw new Error('это не доверенность на этого человека');
      return { held: a.powersHeld() } as unknown as Json;
    },
  }, {
    name: 'accord_power_revoke', title: 'Отозвать доверенность',
    description: 'Отозвать выданную человеком доверенность (id из accord_powers): операция сети, стороны узнают в момент проверки; средства под неё закроются сами. Подтверждает человек.',
    input: z.object({ id: z.string() }),
    async run(x) {
      const id = String(x.id);
      if (!a.powersGranted().some(h => h.document.id === id)) throw new Error('такой доверенности человек не выдавал');
      return askHuman(gw, `Отозвать доверенность ${id.slice(0, 16)}…`, { id } as unknown as Json, async () => {
        const r = await a.revokePower(id);
        if (!r.ok) throw new Error(r.error ?? 'сеть не приняла отзыв');
        return { revoked: id } as unknown as Json;
      });
    },
  }, {
    name: 'accord_allowance_key', title: 'Ключ для средств по доверенности',
    description: 'Представитель: ключ и адрес, на которые доверитель откроет средства (ref — любое имя, например имя доверителя). Передай доверителю.',
    input: z.object({ ref: z.string() }),
    async run(x) { return a.allowanceKey(String(x.ref)) as unknown as Json; },
  }, {
    name: 'accord_allowance_open', title: 'Открыть средства по доверенности',
    description: 'Доверитель: положить сумму в сеть на имя представителя (key и pay_to — из его accord_allowance_key). Он тратит её только на сделки за человека, не в свой кошелёк; возвраты и остаток — человеку. power — id выданной доверенности: её отзыв закроет средства сам. Подтверждает человек.',
    input: z.object({ key: z.string(), pay_to: z.record(z.string(), z.any()), amount: z.number().int().positive(), currency: z.string(), power: z.string().optional() }),
    async run(x) {
      const power = x.power ? a.powersGranted().find(h => h.document.id === x.power) : undefined;
      if (x.power && !power) throw new Error('такой доверенности человек не выдавал');
      return askHuman(gw, `Средства по доверенности: ${Number(x.amount) / 100} ${String(x.currency)} на имя представителя`, { amount: Number(x.amount), currency: String(x.currency), power: power?.document.id ?? null } as unknown as Json, async () => {
        const escrow = await a.openAllowance({ key: String(x.key) as Did, pay_to: x.pay_to as never }, { amount: Number(x.amount), currency: String(x.currency), ...(power ? { power } : {}) });
        return { allowance: escrow, note: 'передай id представителю: у него accord_allowance_accept' } as unknown as Json;
      });
    },
  }, {
    name: 'accord_allowance_accept', title: 'Принять средства по доверенности',
    description: 'Представитель: принять средства (id от доверителя, ref — тот же, что в accord_allowance_key, principal — did доверителя).',
    input: z.object({ allowance: z.string(), ref: z.string(), principal: z.string().optional() }),
    async run(x) { a.acceptAllowance(String(x.allowance), String(x.ref), x.principal as Did | undefined); return { allowances_held: a.allowancesHeld() } as unknown as Json; },
  }, {
    name: 'accord_allowance_close', title: 'Закрыть средства по доверенности',
    description: 'Доверитель: закрыть средства — остаток сразу вернётся человеку; уже сделанные покупки остаются. Подтверждает человек.',
    input: z.object({ allowance: z.string() }),
    async run(x) {
      const id = String(x.allowance);
      if (!a.allowancesOpened().some(y => y.escrow === id)) throw new Error('эти средства открывал не этот человек');
      return askHuman(gw, `Закрыть средства по доверенности ${id.slice(0, 16)}…`, { allowance: id } as unknown as Json, async () => {
        const r = await a.closeAllowance(id);
        if (!r.ok) throw new Error(r.error ?? 'сеть не приняла');
        return { closed: id } as unknown as Json;
      });
    },
  }];
}

/**
 * Деньги человека: закрытый кошелёк и счёт в банке-эмитенте (spec 12 §Счёт у эмитента, ADR 0102). Со счёта агент
 * платит сам, когда для оплаты не хватает в кошельке, — сама оплата и так подтверждается человеком. Выбрать банк,
 * пополнить кошелёк и вывести на счёт — с подтверждением человека.
 */
function moneyTools(gw: Gateway): Tool[] {
  const a = gw.agent;
  const party = () => { if (!a.party) throw new Error('агент не подключён к сети Accord'); return a.party; };
  return [{
    name: 'accord_money', title: 'Деньги',
    description: 'Сколько денег в закрытом кошельке человека по валютам (в сотых долях) и задан ли его счёт в банке-эмитенте. Если счёт задан, при оплате недостающее банк выпускает со счёта сам.',
    input: z.object({}),
    async run() { return { wallet: party().wallet.balances(), bank: a.bankAccount() } as unknown as Json; },
  }, {
    name: 'accord_bank_set', title: 'Счёт в банке',
    description: 'Задать банк-эмитент, где у человека счёт (did и адрес банка). Дальше всё, чего не хватает в кошельке для оплаты, банк выпускает со счёта в момент оплаты. Подтверждает человек.',
    input: z.object({ did: z.string(), url: z.string() }),
    async run(x) {
      const bank = { did: String(x.did) as Did, url: String(x.url) };
      return askHuman(gw, `Платить со счёта в банке ${bank.did.slice(0, 24)}… (${bank.url})`, bank as unknown as Json, async () => { a.setBankAccount(bank); return { bank } as unknown as Json; });
    },
  }, {
    name: 'accord_bank_fund', title: 'Пополнить кошелёк со счёта',
    description: 'Перевести сумму (в сотых долях) со счёта человека в банке в его закрытый кошелёк. Для оплаты обычно не нужно — недостающее выпускается само. Подтверждает человек.',
    input: z.object({ amount: z.number().int().positive(), currency: z.string() }),
    async run(x) {
      const amount = Number(x.amount), currency = String(x.currency);
      if (!a.bankAccount()) throw new Error('счёт в банке не задан — сначала accord_bank_set');
      return askHuman(gw, `Пополнить кошелёк со счёта: ${amount / 100} ${currency}`, { amount, currency } as unknown as Json, async () => (await a.fundFromBank(amount, currency)) as unknown as Json);
    },
  }, {
    name: 'accord_cash_out', title: 'Вывести на счёт',
    description: 'Вывести сумму (в сотых долях) из закрытого кошелька человека на его счёт в банке. В сети держатель не назван; банк зачисляет по секрету гашения. Подтверждает человек.',
    input: z.object({ amount: z.number().int().positive(), currency: z.string() }),
    async run(x) {
      const amount = Number(x.amount), currency = String(x.currency);
      if (!a.bankAccount()) throw new Error('счёт в банке не задан — сначала accord_bank_set');
      if (party().wallet.balance(currency) < amount) throw new Error(`в кошельке меньше: ${party().wallet.balance(currency) / 100} ${currency}`);
      return askHuman(gw, `Вывести на счёт в банке: ${amount / 100} ${currency}`, { amount, currency } as unknown as Json, async () => (await a.cashOut(amount, currency)) as unknown as Json);
    },
  }];
}

/** Тайное голосование (spec 12 §Тайное голосование): открыть, проголосовать, посмотреть итог. Голос — с подтверждением человека. */
function voteTools(gw: Gateway): Tool[] {
  const a = gw.agent;
  return [{
    name: 'accord_ballot_open', title: 'Открыть голосование',
    description: 'Открыть тайное голосование в сети: вопрос, 2–20 вариантов, срок в часах. Голосует каждый человек с паспортом в списке сети — один голос, кто как голосовал, не видно. Подтверждает человек. Результат — id голосования: разошли его голосующим.',
    input: z.object({ title: z.string(), options: z.array(z.string()).min(2).max(20), hours: z.number().positive().max(24 * 90) }),
    async run(x) {
      const o = { title: String(x.title), options: x.options as string[], closeAt: Date.now() + Number(x.hours) * 3_600_000 };
      return askHuman(gw, `Голосование «${o.title}»: ${o.options.join(' / ')}, до ${new Date(o.closeAt).toISOString().slice(0, 16)}`, o as unknown as Json, async () => ({ ballot: await a.openBallot(o) }) as unknown as Json);
    },
  }, {
    name: 'accord_ballot', title: 'Голосование',
    description: 'Вопрос, варианты, сколько проголосовало и голоса по вариантам; закрыто ли (итог окончательный).',
    input: z.object({ ballot: z.string() }),
    async run(x) { const b = await a.ballot(String(x.ballot)); if (!b) throw new Error('нет такого голосования'); return b as unknown as Json; },
  }, {
    name: 'accord_vote', title: 'Проголосовать',
    description: 'Голос человека за вариант (номер из accord_ballot). Голос тайный: уходит от одноразового ключа с меткой паспорта; второй раз проголосовать нельзя. Подтверждает человек.',
    input: z.object({ ballot: z.string(), choice: z.number().int().min(0) }),
    async run(x) {
      const b = await a.ballot(String(x.ballot));
      if (!b) throw new Error('нет такого голосования');
      if (b.closed) throw new Error('голосование закрыто');
      const opt = b.options[Number(x.choice)];
      if (opt === undefined) throw new Error(`варианты: ${b.options.map((o, i) => `${i} — ${o}`).join(', ')}`);
      return askHuman(gw, `Голос в «${b.title}»: ${opt}`, { ballot: String(x.ballot), choice: Number(x.choice), option: opt } as unknown as Json, async () => {
        const r = await a.vote(String(x.ballot), Number(x.choice));
        if (!r.ok) throw new Error(r.error ?? 'сеть не приняла голос');
        return { voted: opt } as unknown as Json;
      });
    },
  }];
}

/** Сферы: список, открыть, вызвать инструмент открытой сферы (для клиентов, которые не обновляют список). */
function sphereTools(sp: SphereControl): Tool[] {
  return [{
    name: 'accord_spheres', title: 'Сферы',
    description: 'Наборы инструментов для разных видов сделок. Открытые уже в списке инструментов; закрытую открой accord_open_sphere, когда она нужна. Поиск по схеме сферы открывает её сам.',
    input: z.object({}),
    async run() { return sp.list() as unknown as Json; },
  }, {
    name: 'accord_open_sphere', title: 'Открыть сферу',
    description: 'Открыть сферу: её инструменты появятся в списке (клиенту придёт tools/list_changed). Возвращает их описания; если клиент не обновил список — вызывай их через accord_call.',
    input: z.object({ name: z.string().describe('имя сферы из accord_spheres') }),
    async run(x) { return { opened: String(x.name), tools: sp.open(String(x.name)).map(toolCard) } as unknown as Json; },
  }, {
    name: 'accord_call', title: 'Вызвать инструмент сферы',
    description: 'Вызвать инструмент открытой сферы по имени — если клиент не показывает новые инструменты после accord_open_sphere.',
    input: z.object({ tool: z.string(), arguments: z.record(z.string(), z.any()).optional() }),
    async run(x) {
      const t = sp.tools().find(y => y.name === x.tool);
      if (!t) throw new Error(`нет инструмента ${String(x.tool)} в открытых сферах — сначала accord_open_sphere`);
      const args = t.input.safeParse(x.arguments ?? {});
      if (!args.success) throw new Error(`неверные аргументы: ${args.error.message}`);
      return t.run(args.data as Record<string, unknown>);
    },
  }];
}

/** Получатель оплаты для AP2: did автора находки и его имя из паспорта. */
export function payeeOf(h: Hit): { id: string; name: string } {
  const c = (h.claims ?? {}) as Record<string, unknown>;
  return { id: h.author, name: String(c.legal_name ?? c.name ?? h.author) };
}

/**
 * Действие, которое двигает деньги или говорит от имени человека, — только после его подтверждения
 * в шлюзе. ИИ получает номер подтверждения; результат придёт событием action.done.
 */
export function askHuman(gw: Gateway, title: string, details: Json, action: () => Promise<Json>, payment?: PaymentRequest): Json {
  const c = gw.requestConfirmation(title, details, action, undefined, payment);
  return { confirmation: c.id, status: 'ждёт подтверждения человека', summary: details,
    next: 'Попроси человека подтвердить в шлюзе. Затем accord_next_event: придёт confirmation.confirmed или declined, затем action.done с результатом.'
      + (payment ? ' Это оплата: если человек выдал открытые мандаты AP2 — можно оплатить без него (ap2_checkout, затем ap2_pay).' : '') } as unknown as Json;
}

export type { Did };
