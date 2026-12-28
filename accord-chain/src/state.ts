// Состояние сети Accord и его детерминированные переходы. ADR 0009, spec 05
// Один и тот же набор блоков даёт одно и то же состояние на любом узле: только целые числа,
// время — только часы сети (время блока), никаких Date.now() и случайностей.
import {
  verifyAgreement, planErrors, isAssetCode, issuerRoleOf, factSigningBytes, HASH_ID_RE, type AmountSource, type Offer, type Fact,
   planTotal, verifyFact, evalCond, groupRefs, type GroupOutcomes, payoutAmount, forfeitedRoles, amountFieldErrors, namesAmount, cosignedSumsErrors, rolesOf, isDid, hashId,
  credentialSigningBytes, disclosureDigest, fromB64u, verifyBytes, sigRotationTimes, meetingErrors, linkedRoleKey, auditSealedErrors, auditTagErrors, type AuditTag, type AuditSealed, type KeySet,
  type Did, type HashId, type Json, type Agreement, type EscrowPlan, type ReceivedFact, type Cond, type EscrowChange, type Credential, type Disclosure,
} from 'accord-core';
import { txErrors, txId, rateMessage, type Tx } from './tx.ts';
import { memberTreeOf, keepMemberTree, MemberTree } from './members.ts';
import { appendLeaf, merklePath, GROUP_N, assetField, fieldOf, hex, isFieldHex, unhex, escrowField, memberLeaf, ZEROS, DEPTH, EPOCH_MS, type PublicInputs, type LockInputs, type ClaimInputs, type RateInputs, type MoveInputs, type MoveOutInputs, moveLeaf, taxCommitment, TAX_ROWS, type TaxRow, voteScope, voteMessage, type PersonInputs } from './zk.ts';
import { isNoteCipher, type NoteCipher } from './notes.ts';
import { equivocationOf, type Equivocation } from './equivocation.ts';
import { trackState } from './merkle.ts';

export interface Limit { burst: number; per_min: number }

/**
 * Органы аудита юрисдикции (spec 11, ADR 0023): каждая закрытая операция несёт копию, которую открывают только k из
 * них вместе и только по ордеру. Ключи органов — здесь же: кошелёк шифрует их долями без лишних запросов.
 */
/** Орган аудита; url — где человек получает ключ метки (spec 11 §Поиск по человеку). */
/** tax — налоговый орган: ставит ставки налога в сделке по валютам юрисдикции (ADR 0099). */
export interface AuditMember { did: Did; name: string; keyset: KeySet; url?: string; tax?: boolean }
/**
 * Голосование (ADR 0100): организатор, вопрос, варианты, срок. tally — голоса по вариантам (видны сразу); nfs — метки
 * паспортов, которые уже проголосовали (по метке человека не узнать). closed — срок вышел, итог окончательный.
 */
export interface Ballot { organizer: Did; title: string; options: string[]; opened_at: number; close_at: number; tally: number[]; nfs: Record<string, true>; closed: boolean }
/** Ставка налога в сделке (ADR 0099): валюта, базисные пункты, казна (закрытый адрес), кто поставил и когда. */
export interface TaxRate extends TaxRow { treasury: Did; by: Did; at: number }
/** Юрисдикция (spec 11 §Юрисдикции): её органы, порог и валюты, чьи эмитенты под ней. */
export interface Jurisdiction { code: string; members: AuditMember[]; k: number; currencies: string[] }
export interface AuditConfig { jurisdictions: Jurisdiction[] }
/** Копия операции для аудита: что за операция, по какой сделке, её открытые обязательства (cm) и запечатанное содержимое. */
/** sealed и tag — по юрисдикциям: копию каждой юрисдикции открывают только её органы. */
export interface AuditCopy { tx: HashId; type: string; escrow: string | null; cms: string[]; sealed: Record<string, AuditSealed>; at: number; tag: Record<string, AuditTag> }

export interface Genesis {
  v: 0;
  chain: string;
  /** Органы аудита; нет — копий для аудита сеть не требует. */
  audit?: AuditConfig;
  /** did, которым соглашения называют эту сеть в плане оплаты (plan.ledger). */
  ledger: Did;
  time: number;
  /** Аккредиторы: им доверяет сеть, их операции не ограничены лимитом. */
  accreditors: Did[];
  /** Начальные аккредитации: первые узлы, эмитенты, верификаторы. */
  accreditations: { subject: Did; roles: string[]; until: number }[];
  params: {
    tx_ttl_ms: number;
    /** Насколько время блока может опережать часы узла. */
    max_drift_ms: number;
    /** Лимит операций: без паспорта, по умолчанию для человека и для организации. Паспорт может задать свой (утверждение ops). */
    limits: { none: Limit; person: Limit; organization: Limit };
  };
}

export const DEFAULT_PARAMS: Genesis['params'] = {
  tx_ttl_ms: 10 * 60_000,
  max_drift_ms: 2_000,
  limits: { none: { burst: 2, per_min: 2 }, person: { burst: 10, per_min: 10 }, organization: { burst: 120, per_min: 600 } },
};

export interface Escrow {
  id: HashId;
  agreement: Agreement;
  plan: EscrowPlan;
  payer: Did;
  locked: number;
  funded_at: number;
  facts: ReceivedFact[];
  paid: Record<string, { amount: number; at: number }>;
  cancelled: Record<string, number>;
  deposits: { role: string; party: Did; amount: number; at: number; returned: number | null }[];
  refunded: number;
  state: 'locked' | 'settled' | 'refunded';
  /** Справка о закрытии: роли и исход без цен (раздел 07). Подтверждает её блок сети. */
  closure: Json | null;
}

/** Открытая часть плана закрытого эскроу: условия и роли, без сумм. Суммы — в строках (хешах). */
export interface PlanPublic {
  payer: string;
  payouts: { to: string; release: Cond; cancel?: Cond; amount_from?: AmountSource | AmountSource[];
    /** Выплата облагается налогом в сделке (ADR 0099): получатель забирает её схемой claimtax — налог уходит казне. */
    tax?: boolean;
    /** Выплату обеспечивает залог этой роли (страховой взнос — магазин, возмещение — страховщик). */
    from_deposit?: string;
    /** Выплату обеспечивает залог любой стороны (плата арбитру — кто открыл спор). */
    from_deposits?: boolean;
    /**
     * Перенос строки (ADR 0094): после факта `fact` роли `by` плательщик строки МОЖЕТ перенести её (целиком или часть) в
     * сделку из `data.moves` этого факта — `[{ escrow, terms }]`, где terms = hashId({ plan, keys }) сделки назначения.
     */
    move?: { fact: string; by: string;
      /**
       * Скрытый перенос (ADR 0095): факт называет назначение только хешем — `data.moves: [{ commit }]`,
       * commit = moveCommit(сделка, terms, соль); строки выплаты сразу уходят из сделки записями дерева записей, плательщик
       * переносит их в течение within мс, не называя исходную сделку; не перенёс — забирает себе.
       */
      hidden?: { within: number };
      /**
       * Трата по доверенности (ADR 0097): переносит не плательщик, а получатель строки (`shield.escrow.spend`, схема
       * spend). Деньги остаются плательщика: строки назначения и остаток — его, возврат придёт ему.
       */
      delegate?: boolean };
    /**
     * Общая сделка (ADR 0094): выплату обеспечивают строки, перенесённые из других сделок любым плательщиком (по факту
     * исходной сделки); при выплате получателю идут все её строки, при отмене — все назад своим плательщикам.
     */
    pool?: boolean }[];
  refund_all: Cond;
  /** Поле решения со списком ролей, чей залог идёт на выплату (проигравшая сторона платит арбитру). */
  forfeit_from?: AmountSource;
  dispute_event?: string;
  settlement_event?: string;
}
export type LineState = 'locked' | 'released' | 'refundable' | 'claimed';
/** opening — открытие строки, зашифрованное для получателя (без его имени); его везёт операция блокировки или залога. */
/** pay — запись выплаты получателю, когда строку забрали по выплате (mode 0): по ней получатель доказывает свой оборот (spec 11 §Отчёт об оборотах). */
/** payer_opening — открытие строки для плательщика, когда строку создал не он (трата по доверенности, ADR 0097). */
export interface PLine { payout: number; funder: string; cm: string; state: LineState; src_cm: string; at: number | null; mode: 0 | 1 | null; opening: NoteCipher | null; pay: string | null; payer_opening?: NoteCipher | null }
/** Закрытое эскроу: сеть видит условия, одноразовые ключи ролей, хеши строк и факты; не видит сумм и людей. */
export interface PEscrow {
  id: string;
  plan: PlanPublic;
  /** Одноразовые ключи ролей этой сделки — не did участников. */
  keys: Record<string, Did>;
  funded_at: number;
  facts: ReceivedFact[];
  /** Строки плательщика и залогов. Остаток и возврат строки — тому, кто её внёс. */
  lines: PLine[];
  /** Залоги: роль, открытая нижняя граница суммы и скрытое условие, которому залог отвечает (для условия deposited). */
  deposits: { role: string; amount: number; at: number; cond?: string }[];
  /** Скрытое условие блокировки плательщика (не ноль): по нему сделка получает вес в группе по сумме. */
  lock_cond?: string;
  /** Чем закончилась каждая выплата плана. */
  done: Record<string, 'released' | 'cancelled' | 'refunded' | 'moved'>;
  state: 'locked' | 'closed';
  closure: Json | null;
  /** Сколько операций ключи ролей уже сделали по этой сделке. */
  ops: number;
}

/** Запас операций одноразовых ключей одной закрытой сделки: факты, залоги, получение строк. */
export const PESCROW_OPS = 32;
const NO_LINE = 99;
const funderOf = (plan: PlanPublic, i: number): string => { const po = plan.payouts[i]!; return po.from_deposit ?? (po.from_deposits || po.pool ? '*' : plan.payer); };

export interface Stake { id: string; party: Did; beneficiary: Did; amount: number; currency: string; purpose: string; at: number; state: 'locked' | 'released' | 'slashed' }

export interface State {
  chain: string;
  /** Смены ключей участников, известные сети: did → время каждой смены по порядку (spec 12 §Смена ключей). */
  key_rotations?: Record<Did, string[]>;
  audit?: AuditConfig | null;
  /** Копии закрытых операций для аудита: id операции → копия. */
  audits?: Record<string, AuditCopy>;
  ledger: Did;
  height: number;
  time: number;
  last: HashId | null;
  params: Genesis['params'];
  accreditors: Did[];
  accreditations: Record<string, { roles: string[]; until: number; by: Did | null }>;
  /** Паспорт, привязанный к счёту: по нему считается лимит операций. */
  passports: Record<string, { key: string; issuer: Did; kind: string; limit: Limit; expires: number }>;
  revoked: Record<string, true>;
  /** Запас операций, в тысячных долях операции. Ключ — паспорт или счёт без паспорта. */
  buckets: Record<string, { milli: number; at: number }>;
  /** Принятые операции до конца их срока: повтор отвергается. */
  seen: Record<string, number>;
  balances: Record<string, Record<string, number>>;
  /** Позиция эмитента по валюте: выпущено минус погашено у него (с поправкой на клиринг). */
  issuers: Record<string, Record<string, { position: number; issued: number; redeemed: number }>>;
  reserves: Record<string, Record<string, { amount: number; until: number; by: Did; at: number }>>;
  /** Гашение: из закрытого кошелька держатель не назван — эмитенту он предъявляет claim вне сети. */
  redemptions: Record<string, { holder: Did | null; claim: string | null; issuer: Did; currency: string; amount: number; at: number; paid_at: number | null }>;
  escrows: Record<string, Escrow>;
  stakes: Record<string, Stake>;
  /** Доказанные двойные голоса валидаторов: «валидатор:высота:раунд:шаг» → когда и кто доказал (spec 12 §Двойной голос). */
  equivocations?: Record<string, { validator: Did; height: number; round: number; kind: string; at: number; by: Did; slashed: number }>;
  /** Закрытые кошельки: дерево записей (хранится только край), известные корни, метки траты. */
  pescrows: Record<string, PEscrow>;
  /**
   * Группы с порогом (spec 12 §Группы, ADR 0088): организатор (одноразовый ключ owner) открывает группу и допускает в неё
   * закрытые сделки, чей план на неё ссылается; в момент decide_at сеть считает допущенные и не возвращённые сделки:
   * не меньше min — reached, иначе failed. Поле появляется с первой группой.
   */
  groups?: Record<string, Group>;
  /** Список участников с паспортом для анонимного лимита: дерево листов H(H(secret), quota). */
  /**
   * Хранятся все листы: при отзыве или истечении паспорта лист обнуляется, корень пересчитывается,
   * и действительным остаётся только новый корень — старые доказательства больше не проходят.
   */
  /** roots: действующие корни → минута, когда корень последний раз был текущим (старше прошлой минуты — забываются). */
  members: { leaves: string[]; root: string; roots: Record<string, number> };
  /**
   * Билеты скрытого отзыва (spec 07 §Скрытый отзыв, ADR 0064): у каждого участника своё дерево листов H(H(secret), 0),
   * лист вносит сторона закрытой сделки с ним. Поля появляются с первым билетом.
   * ticket_trees: участник → { size, root }; ticket_leaves: участник → номер → лист;
   * ticket_roots: участник → корень → время (все бывшие корни: дерево только растёт); ticketed: «сделка роль» → время.
   */
  ticket_trees?: Record<string, { size: number; root: string }>;
  ticket_leaves?: Record<string, Record<string, string>>;
  ticket_roots?: Record<string, Record<string, number>>;
  ticketed?: Record<string, number>;
  /**
   * Передача позиции эмитента правопреемнику (spec 12 §Деньги эмитентов, ADR 0068): решение аккредитора сети,
   * исполняется согласием правопреемника. id операции решения → решение.
   */
  successions?: Record<string, { issuer: Did; successor: Did; currency: string; amount: number; by: Did; at: number; done_at: number | null }>;
  /** Паспорта, внесённые в список (один паспорт — один лист): номер листа и срок паспорта. */
  enrolled: Record<string, { index: number; expires: number }>;
  /** Метки операций по минутам: повтор — превышение лимита. */
  rate: Record<string, Record<string, true>>;
  /** Погашения документов у владельца (ADR 0014): метка → когда и кто погасил. Сеть не знает ни документа, ни владельца. */
  uses: Record<string, { at: number; by: Did }>;
  /** Передаваемые документы (ADR 0016): метка → текущий владелец (одноразовый ключ), сколько передач было и можно. */
  holdings?: Record<string, { holder: Did; hops: number; max: number; issuer: Did; at: number }>;
  /** Отзывы документов (ADR 0039): метка статуса → кто отозвал → когда. Действует отзыв подписавшего документ — это проверяет тот, у кого документ. */
  doc_revoked?: Record<string, Record<string, number>>;
  /** Налог в сделке (ADR 0099): ставки юрисдикций по валютам — таблица, хеш которой — открытый вход схемы claimtax. */
  tax?: { rates: TaxRate[] };
  /** Тайное голосование (ADR 0100): голосования по id — варианты, срок, итог и метки проголосовавших паспортов. */
  ballots?: Record<string, Ballot>;
  /** Скрытый перенос (ADR 0095): строка → номер её листа в дереве записей, срок, назначение (commit). */
  hidden_lines?: Record<string, { commit: string; until: number; pool_index: number }>;
  pool: { size: number; frontier: string[]; root: string; roots: Record<string, true>; nullifiers: Record<string, true>;
    /** Сколько денег в закрытых кошельках по валютам: вход и выход открыты, поэтому сумма известна (как «турникет»). */
    supply: Record<string, number> };
}

/** Событие для подписчиков: кому оно (to) и что случилось. */
export type ChainEvent =
  | { kind: 'tx'; id: HashId; from: Did; type: string; ok: boolean; error: string | null; to: Did[]; all?: true }
  | { kind: 'member'; index: number; leaf: string; to: Did[]; all: true }
  | { kind: 'account'; to: Did[] }
  | { kind: 'escrow'; id: HashId; change: EscrowChange; to: Did[] }
  | { kind: 'redemption'; id: string; state: 'pending' | 'paid'; to: Did[] }
  | { kind: 'succession'; id: string; state: 'proposed' | 'done'; to: Did[] }
  | { kind: 'stake'; id: string; state: Stake['state']; to: Did[] }
  /** Новые закрытые записи и метки траты — всем подписчикам: кошелёк сам узнаёт свои записи. */
  /** События закрытых сделок — всем подписчикам: в них только одноразовые ключи и хеши, без сумм и людей. */
  | { kind: 'pescrow'; id: string; change: Record<string, Json>; to: Did[]; all: true }
  | { kind: 'pool'; outputs: { index: number; cm: string; note: NoteCipher | null }[]; nullifiers: string[]; to: Did[]; all: true }
  /** Отзыв документа — всем подписчикам: в событии только метка (по ней узнаёт лишь тот, у кого документ) и кто отозвал. */
  | { kind: 'document'; tag: string; state: 'revoked'; by: Did; to: Did[]; all: true }
  /** Итог голосования в момент срока — всем (ADR 0100). */
  | { kind: 'ballot'; ballot: string; title: string; options: string[]; tally: number[]; to: Did[]; all: true };

export class TxError extends Error { constructor(readonly code: string, msg: string) { super(msg); } }
const fail = (code: string, msg: string): never => { throw new TxError(code, msg); };

export function genesisState(g: Genesis): State {
  const accreditations: State['accreditations'] = {};
  for (const a of g.accreditations) accreditations[a.subject] = { roles: [...a.roles].sort(), until: a.until, by: null };
  return { chain: g.chain, audit: g.audit ?? null, audits: {}, ledger: g.ledger, height: 0, time: g.time, last: null, params: g.params, accreditors: [...g.accreditors],
    accreditations, passports: {}, revoked: {}, buckets: {}, seen: {}, balances: {}, issuers: {}, reserves: {}, redemptions: {}, escrows: {}, stakes: {}, equivocations: {}, pescrows: {},
    members: { leaves: [], root: hex(ZEROS[DEPTH]!), roots: { [hex(ZEROS[DEPTH]!)]: 0 } }, enrolled: {}, rate: {}, uses: {},
    pool: { size: 0, frontier: ZEROS.slice(0, DEPTH).map(hex), root: hex(ZEROS[DEPTH]!), roots: { [hex(ZEROS[DEPTH]!)]: true }, nullifiers: {}, supply: {} } };
}

/** Корень состояния (spec 12 §Корень состояния): разреженное дерево Меркла по листьям состояния. */
export { stateRoot as stateHash } from './merkle.ts';

/** Смены ключей участника, записанные в состоянии сети, — для проверки подписей одинаково у всех узлов. */
export function keyHistoryOf(s: Pick<State, 'key_rotations'>, did: Did): { gen: number; supersededAt(n: number): string | null } {
  const t = s.key_rotations?.[did] ?? [];
  return { gen: t.length, supersededAt: n => t[n] ?? null };
}

export const hasRole = (s: State, did: string, role: string, at = s.time): boolean => {
  const a = s.accreditations[did];
  return !!a && a.until > at && a.roles.includes(role);
};

/** Узлы, подтверждающие блоки: аккредитованные с ролью validator, по порядку did. */
export const validatorsOf = (s: State): Did[] => Object.keys(s.accreditations).filter(d => hasRole(s, d, 'validator')).sort() as Did[];

const posInt = (n: unknown, what: string): number => (Number.isSafeInteger(n) && (n as number) > 0 ? n as number : fail('bad_request', `${what}: целое > 0`));
/** Код актива: валюта ISO 4217 или ISIN ценной бумаги (spec 12 §Ценные бумаги, ADR 0091). */
const cur = (c: unknown): string => (isAssetCode(c) ? c : fail('bad_request', 'currency: код ISO 4217 или ISIN'));
/** Выпускает ли did актив c: деньги — аккредитованный эмитент, бумаги — аккредитованный депозитарий. */
const issuesAsset = (s: State, did: string, c: string, at: number) => hasRole(s, did, issuerRoleOf(c), at);

/**
 * Переходы состояния. Объект живёт, пока применяется один блок: собирает события для подписчиков.
 * Каждая операция сначала всё проверяет, потом меняет состояние: неудачная операция ничего не меняет,
 * кроме расхода лимита.
 */
export class Machine {
  readonly events: ChainEvent[] = [];
  /**
   * proofOk — проверено ли доказательство операции (проверка асинхронная, узел делает её заранее,
   * до исполнения блока). Без проверяющего закрытые операции отвергаются.
   */
  /** Состояние под учётом записей: корень потом пересчитывается только по задетым листьям (spec 12 §Корень состояния). */
  readonly s: State;
  constructor(private readonly raw: State, readonly time: number, private proofOk: (id: HashId) => boolean = () => false) { this.s = trackState(raw); }
  /** Записать лист списка анонимного лимита: пересчёт только его ветви (members.ts). */
  private setMember(index: number, leaf: string) {
    const m = this.s.members;
    const t = memberTreeOf(this.raw, m).set(index, unhex(leaf));
    if (index === m.leaves.length) m.leaves.push(leaf); else m.leaves[index] = leaf;
    m.root = hex(t.root);
    keepMemberTree(this.raw, t);
  }

  private emit(e: ChainEvent) { this.events.push(e); }

  // ---------- деньги ----------
  bal(did: string, c: string) { return this.s.balances[did]?.[c] ?? 0; }
  private move(from: string | null, to: string | null, amount: number, c: string) {
    if (!Number.isSafeInteger(amount) || amount < 0) fail('bad_request', 'сумма: целое ≥ 0');
    if (amount === 0) return;
    if (from) {
      const have = this.bal(from, c);
      if (have < amount) fail('insufficient_funds', `недостаточно средств: есть ${have}, нужно ${amount} ${c}`);
      const b = (this.s.balances[from] ??= {}); b[c] = have - amount;
      if (b[c] === 0) delete b[c];
    }
    if (to) { const b = (this.s.balances[to] ??= {}); b[c] = (b[c] ?? 0) + amount; }
    const who = [from, to].filter((x): x is string => !!x) as Did[];
    if (who.length) this.emit({ kind: 'account', to: who });
  }

  // ---------- лимит операций ----------
  limitOf(did: Did): { key: string; limit: Limit } | null {
    if (this.s.accreditors.includes(did)) return null;                 // аккредитор без лимита
    const p = this.s.passports[did];
    // паспорт даёт лимит, пока его верификатор аккредитован: сняли аккредитацию — паспорта больше не в счёт
    if (p && p.expires > this.time && !this.s.revoked[p.key] && hasRole(this.s, p.issuer, 'verifier', this.time)) return { key: p.key, limit: p.limit };
    // аккредитованная организация (узел, эмитент, верификатор) проверена аккредитором — лимит организации
    const a = this.s.accreditations[did];
    if (a && a.until > this.time) return { key: did, limit: this.s.params.limits.organization };
    // орган юрисдикции из генезиса (суд, налоговая) — лимит организации
    if (this.s.audit?.jurisdictions.some(j => j.members.some(m => m.did === did))) return { key: did, limit: this.s.params.limits.organization };
    return { key: did, limit: this.s.params.limits.none };
  }
  /** Списать одну операцию из запаса. Запас восполняется равномерно; считается в момент операции. */
  charge(did: Did): boolean {
    const l = this.limitOf(did);
    if (!l) return true;
    const cap = l.limit.burst * 1000;
    const b = this.s.buckets[l.key] ?? { milli: cap, at: this.time };
    const refill = Math.floor(Math.max(0, this.time - b.at) * l.limit.per_min * 1000 / 60_000);
    const milli = Math.min(cap, b.milli + refill);
    if (milli < 1000) return false;
    this.s.buckets[l.key] = { milli: milli - 1000, at: this.time };
    return true;
  }

  /**
   * Ключ роли закрытой сделки тратит запас этой сделки, а не лимит ключа: у одноразовых ключей нет
   * паспорта, а сделке нужно несколько фактов и получений. true — операция оплачена запасом сделки.
   */
  private chargeDeal(tx: Tx): boolean {
    // допуск сделки в группу и доказательство суммы (организатор — своим ключом): из запаса сделки, которую допускает
    // (у доказательства — первой из его сделок)
    if (tx.type === 'group.join' || tx.type === 'group.sum') {
      const raw = tx.body as { group?: unknown; escrow?: unknown; members?: unknown } | null;
      const b = { group: raw?.group, escrow: tx.type === 'group.sum' ? (Array.isArray(raw?.members) ? raw!.members[0] : undefined) : raw?.escrow };
      const g = typeof b?.group === 'string' ? this.s.groups?.[b.group] : undefined;
      const e = typeof b?.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
      if (!g || !e || g.owner !== tx.from || !planGroups(e.plan).includes(b!.group as string) || e.ops >= PESCROW_OPS) return false;
      e.ops++;
      return true;
    }
    // перенос строки — операция исходной сделки (её плательщик доказывает право схемой move)
    if (tx.type === 'shield.escrow.move') {
      const src = (tx.body as { from?: { escrow?: unknown } } | null)?.from?.escrow;
      const e = typeof src === 'string' ? this.s.pescrows[src] : undefined;
      if (!e || e.ops >= PESCROW_OPS) return false;
      e.ops++;
      return true;
    }
    // скрытый перенос — операция сделки назначения, если она уже открыта (исходную сеть не знает)
    if (tx.type === 'shield.move.out') {
      const d = (tx.body as { escrow?: unknown } | null)?.escrow;
      const e = typeof d === 'string' ? this.s.pescrows[d] : undefined;
      if (!e || e.ops >= PESCROW_OPS) return false;
      e.ops++;
      return true;
    }
    if (tx.type !== 'shield.escrow.fact' && tx.type !== 'shield.escrow.claim' && tx.type !== 'shield.escrow.deposit' && tx.type !== 'review.ticket') return false;
    const b = tx.body as { escrow?: unknown; fact?: { agreement?: unknown } } | null;
    const id = tx.type === 'shield.escrow.fact' ? b?.fact?.agreement : b?.escrow;
    const e = typeof id === 'string' ? this.s.pescrows[id] : undefined;
    if (!e || !Object.values(e.keys).includes(tx.from) || e.ops >= PESCROW_OPS) return false;
    e.ops++;
    return true;
  }

  /**
   * Анонимный лимит: доказательство «мой паспорт в списке, это моя k-я операция в этой минуте, k < лимита».
   * Метка повторилась — лимит исчерпан. null — операция оплачена.
   */
  private chargeAnon(tx: Tx, id: HashId): string | null {
    const rl = (tx.body as { rl?: { proof?: unknown; inputs?: RateInputs } }).rl!;
    const p = rl.inputs as RateInputs;
    if (typeof rl.proof !== 'string' || !p || !isFieldHex(p.root) || !isFieldHex(p.nf) || !isFieldHex(p.msg) || !Number.isSafeInteger(p.epoch)) return 'rl: { proof, inputs }';
    const epoch = Math.floor(this.time / EPOCH_MS);
    if (p.epoch !== epoch && p.epoch !== epoch - 1) return 'rl: доказательство не этой минуты';
    if (!Object.hasOwn(this.s.members.roots, p.root)) return 'rl: неизвестный список участников';
    if (unhex(p.msg) !== fieldOf(rateMessage(tx))) return 'rl: доказательство от другой операции';
    if (!this.proofOk(id)) return 'rl: доказательство не проходит';
    const used = (this.s.rate[String(p.epoch)] ??= {});
    if (used[p.nf]) return 'rate_limited';
    used[p.nf] = true;
    return null;
  }

  /** Убрать паспорт из анонимного списка: лист — ноль, корень пересчитан, прежние корни недействительны. */
  private dropMember(key: string) {
    const en = this.s.enrolled[key];
    const m = this.s.members;
    if (!en || m.leaves[en.index] === hex(0n)) return;
    this.setMember(en.index, hex(0n));
    m.roots = { [m.root]: Math.floor(this.time / EPOCH_MS) };
    this.emit({ kind: 'member', index: en.index, leaf: hex(0n), to: [], all: true });
  }

  /** Проверить паспорт владельца: подпись, аккредитация верификатора, срок, отзыв; лимит из утверждения ops. */
  private passportOf(from: Did, b: Record<string, unknown>): { key: string; issuer: Did; kind: string; limit: Limit; expires: number } {
    const c = b.credential as Credential, ds = (b.disclosures ?? []) as Disclosure[];
    if (!c || typeof c !== 'object' || !Array.isArray(ds)) fail('bad_request', '{ credential, disclosures }');
    let sig: Uint8Array = new Uint8Array();
    try { sig = fromB64u(c.sig); } catch { fail('bad_request', 'паспорт: sig'); }
    // подпись — набором ключей верификатора, действовавшим на момент выдачи (spec 01 §Подписи прежним набором)
    if (typeof c.issued_at !== 'string' || !verifyBytes(c.issuer, sig, credentialSigningBytes(c), { at: c.issued_at, history: keyHistoryOf(this.s, c.issuer) })) fail('bad_request', 'паспорт: подпись не сходится');
    if (c.subject !== from) fail('forbidden', 'паспорт предъявляет только его владелец');
    if (!hasRole(this.s, c.issuer, 'verifier', this.time)) fail('forbidden', 'паспорт выдал неаккредитованный верификатор');
    const exp = Date.parse(c.expires_at);
    if (!(exp > this.time)) fail('bad_request', 'паспорт просрочен');
    const key = `${c.issuer}#${c.id}`;
    if (this.s.revoked[key]) fail('forbidden', 'паспорт отозван');
    let limit = c.kind === 'organization' || c.kind === 'vehicle' ? this.s.params.limits.organization : this.s.params.limits.person;
    for (const d of ds) {
      if (!c.digests.includes(disclosureDigest(d))) fail('bad_request', `утверждение ${d.name} не из паспорта`);
      if (d.name === 'ops') {
        const o = d.value as Record<string, unknown> | null;
        limit = { burst: posInt(o?.burst, 'ops.burst'), per_min: posInt(o?.per_min, 'ops.per_min') };
      }
    }
    return { key, issuer: c.issuer, kind: c.kind, limit, expires: exp };
  }

  // ---------- блок ----------
  /** Начало блока: забыть истёкшие операции, исполнить сроки эскроу по времени блока. */
  begin() {
    for (const [id, exp] of Object.entries(this.s.seen)) if (exp <= this.time) delete this.s.seen[id];
    const epoch = Math.floor(this.time / EPOCH_MS);
    for (const k of Object.keys(this.s.rate)) if (Number(k) < epoch - 1) delete this.s.rate[k];
    // корни списка, переставшие быть текущими раньше прошлой минуты, забываются: доказательства принимаются только этой и прошлой минуты
    const mm = this.s.members;
    for (const [r, e] of Object.entries(mm.roots)) if (r !== mm.root && e < epoch - 1) delete mm.roots[r];
    // истёкшие паспорта выходят из анонимного списка по времени блока
    // и паспорта верификатора, который больше не аккредитован (ключ — «верификатор#id»)
    for (const [key, en] of Object.entries(this.s.enrolled)) if (en.expires <= this.time || !hasRole(this.s, key.slice(0, key.indexOf('#')), 'verifier', this.time)) this.dropMember(key);
    for (const e of Object.values(this.s.escrows)) if (e.state === 'locked') this.evaluate(e);
    this.decideGroups();
    // голосования: в момент срока итог окончательный — всем
    for (const [id, bl] of Object.entries(this.s.ballots ?? {})) if (!bl.closed && bl.close_at <= this.time) {
      bl.closed = true;
      this.emit({ kind: 'ballot', ballot: id, title: bl.title, options: bl.options, tally: bl.tally, to: [bl.organizer], all: true });
    }
    for (const e of Object.values(this.s.pescrows)) if (e.state === 'locked') this.evaluateP(e);
  }

  /** Применить операцию. Результат всегда записывается в блок: успех или причина отказа. */
  apply(tx: Tx): { ok: boolean; error: string | null; code: string | null } {
    const id = txId(tx);
    const errs = txErrors(tx, this.s.chain, keyHistoryOf(this.s, tx.from));
    // подпись новым набором — сеть узнаёт о смене ключей: дальше подписи прежним набором не принимаются
    if (!errs.length) { const e = this.learnKeys(tx.from, tx.sig); if (e) errs.push(e); }
    // итог анонимной операции и операций закрытых сделок (их подписывают одноразовые ключи) — всем
    const anon = !!(tx.body as { rl?: unknown } | null)?.rl;
    const broadcast = anon || (typeof tx.type === 'string' && (tx.type.startsWith('shield.escrow.') || tx.type === 'shield.move.out' || tx.type === 'review.ticket' || tx.type.startsWith('group.') || tx.type === 'vote.cast'));
    const done = (ok: boolean, code: string | null, error: string | null) => {
      // итог анонимной операции — всем: отправитель не назван, узнать свой итог он может только так
      this.emit({ kind: 'tx', id, from: tx.from, type: tx.type, ok, error, to: [tx.from], ...(broadcast ? { all: true as const } : {}) });
      return { ok, error, code };
    };
    if (errs.length) return done(false, 'bad_request', errs.join('; '));
    if (this.s.seen[id] !== undefined) return done(false, 'duplicate', 'операция уже принята');
    // срок строгий: в момент at + ttl запись о принятой операции уже забыта (begin), значит, и сама операция уже не годна
    if (tx.at > this.time + this.s.params.max_drift_ms || this.time - tx.at >= this.s.params.tx_ttl_ms) return done(false, 'expired', 'операция вне срока действия');
    if (anon) { const err = this.chargeAnon(tx, id); if (err) return done(false, err === 'rate_limited' ? 'rate_limited' : 'bad_request', err === 'rate_limited' ? 'превышен лимит операций паспорта' : err); }
    // голос подписывает одноразовый ключ: его ограничивает метка паспорта (один голос), а не лимит ключа
    else if (tx.type !== 'vote.cast' && !this.chargeDeal(tx) && !this.charge(tx.from)) return done(false, 'rate_limited', 'превышен лимит операций паспорта');
    this.s.seen[id] = tx.at + this.s.params.tx_ttl_ms;
    try {
      this.handle(tx, id);
      return done(true, null, null);
    } catch (e) {
      if (e instanceof TxError) return done(false, e.code, e.message);
      return done(false, 'internal', (e as Error).message);
    }
  }

  /** Запомнить смены ключей из подписи; история не должна расходиться с уже известной сети. */
  private learnKeys(did: Did, sig: string): string | null {
    let times: string[] | null;
    try { times = sigRotationTimes(fromB64u(sig)); } catch { times = null; }
    if (!times) return 'tx: подпись';
    const known = this.s.key_rotations?.[did] ?? [];
    for (let i = 0; i < Math.min(times.length, known.length); i++) if (times[i] !== known[i]) return 'tx: история смен ключей расходится с известной сети';
    if (times.length > known.length) (this.s.key_rotations ??= {})[did] = times;
    return null;
  }

  private handle(tx: Tx, id: HashId) {
    const b = (tx.body ?? {}) as Record<string, unknown>;
    const from = tx.from;
    switch (tx.type) {
      // объявить сети смену ключей (spec 12 §Смена ключей): саму смену сеть узнала из подписи этой операции
      case 'keys.rotate': return;
      // ----- аккредитация -----
      case 'accredit': {
        if (!this.s.accreditors.includes(from)) fail('forbidden', 'аккредитует только аккредитор сети');
        if (!isDid(b.subject) || !Array.isArray(b.roles) || !b.roles.every(r => typeof r === 'string') || !Number.isSafeInteger(b.until)) fail('bad_request', '{ subject, roles, until }');
        this.s.accreditations[b.subject as string] = { roles: [...new Set(b.roles as string[])].sort(), until: b.until as number, by: from };
        return;
      }
      case 'unaccredit': {
        if (!this.s.accreditors.includes(from)) fail('forbidden', 'отзывает только аккредитор сети');
        if (!isDid(b.subject) || !this.s.accreditations[b.subject as string]) fail('not_found', 'нет такой аккредитации');
        delete this.s.accreditations[b.subject as string];
        return;
      }
      // ----- погашение документа у владельца (ADR 0014) -----
      case 'document.use': {
        // метка n-го погашения; after — метка предыдущего и интервал: гасить по порядку и не раньше срока
        const tag = b.tag, after = b.after as { tag?: unknown; ms?: unknown } | undefined;
        if (typeof tag !== 'string' || !HASH_ID_RE.test(tag)) fail('bad_request', '{ tag, after?: { tag, ms } }');
        if (after !== undefined && (typeof after?.tag !== 'string' || !HASH_ID_RE.test(after.tag) || !Number.isSafeInteger(after.ms) || (after.ms as number) < 0)) fail('bad_request', 'after: { tag, ms }');
        this.s.uses ??= {};
        if (this.s.uses[tag as string]) fail('conflict', 'уже погашено');
        if (after) {
          const prev = this.s.uses[after.tag as string];
          if (!prev) fail('conflict', 'предыдущее погашение не найдено: гасить по порядку');
          if (this.time - prev!.at < (after.ms as number)) fail('too_early', 'рано: интервал между погашениями не прошёл');
        }
        this.s.uses[tag as string] = { at: this.time, by: from };
        return;
      }
      // ----- передаваемый документ (ADR 0016) -----
      case 'document.register': {
        // выдавший регистрирует документ сразу при выдаче: первая запись по метке побеждает, повтор — отказ
        const { tag, holder, transfers } = b as { tag?: unknown; holder?: unknown; transfers?: unknown };
        if (typeof tag !== 'string' || !HASH_ID_RE.test(tag) || !isDid(holder) || !Number.isSafeInteger(transfers) || (transfers as number) < 1) fail('bad_request', '{ tag, holder, transfers ≥ 1 }');
        this.s.holdings ??= {};
        // ключ — выдавший и метка: чужая запись по той же метке не занимает места выдавшего (читающий смотрит у подписанта)
        const key = `${from}#${tag as string}`;
        if (this.s.holdings[key]) fail('conflict', 'документ уже зарегистрирован');
        this.s.holdings[key] = { holder: holder as Did, hops: 0, max: transfers as number, issuer: from, at: this.time };
        return;
      }
      case 'document.transfer': {
        // передать может только тот, кто держит документ сейчас, и не больше разрешённого числа раз
        const { tag, issuer, to } = b as { tag?: unknown; issuer?: unknown; to?: unknown };
        if (typeof tag !== 'string' || !HASH_ID_RE.test(tag) || !isDid(issuer) || !isDid(to)) fail('bad_request', '{ tag, issuer, to }');
        const key = `${issuer as string}#${tag as string}`;
        const h = this.s.holdings?.[key];
        if (!h) fail('not_found', 'документ не зарегистрирован');
        if (h!.holder !== from) fail('forbidden', 'передать может только текущий владелец');
        if (h!.hops >= h!.max) fail('forbidden', 'передавать дальше нельзя');
        if (to === from) fail('bad_request', 'передача самому себе');
        this.s.holdings![key] = { ...h!, holder: to as Did, hops: h!.hops + 1, at: this.time };
        return;
      }
      // ----- отзыв документа (ADR 0039) -----
      // ----- тайное голосование (ADR 0100) -----
      case 'vote.open': {
        const b = tx.body as { ballot?: unknown; title?: unknown; options?: unknown; close_at?: unknown };
        if (typeof b.ballot !== 'string' || !HASH_ID_RE.test(b.ballot)) fail('bad_request', 'ballot: id');
        if (this.s.ballots?.[b.ballot as string]) fail('conflict', 'такое голосование уже есть');
        if (typeof b.title !== 'string' || !b.title || b.title.length > 300) fail('bad_request', 'title: строка до 300');
        if (!Array.isArray(b.options) || b.options.length < 2 || b.options.length > 20 || !b.options.every(o => typeof o === 'string' && o && o.length <= 200) || new Set(b.options).size !== b.options.length) fail('bad_request', 'options: 2…20 разных строк');
        if (!Number.isSafeInteger(b.close_at) || (b.close_at as number) <= this.time) fail('bad_request', 'close_at: время после нынешнего');
        (this.s.ballots ??= {})[b.ballot as string] = { organizer: tx.from, title: b.title as string, options: b.options as string[], opened_at: this.time, close_at: b.close_at as number, tally: (b.options as string[]).map(() => 0), nfs: {}, closed: false };
        return;
      }
      case 'vote.cast': {
        // голос — от одноразового ключа; право голоса — метка паспорта (схема person): один паспорт — один голос
        const b = tx.body as { ballot?: unknown; choice?: unknown; proof?: unknown; inputs?: PersonInputs };
        const bl = typeof b.ballot === 'string' ? this.s.ballots?.[b.ballot] : undefined;
        if (!bl) fail('not_found', 'нет такого голосования');
        if (bl!.closed || bl!.close_at <= this.time) fail('conflict', 'голосование закрыто');
        if (!Number.isInteger(b.choice) || (b.choice as number) < 0 || (b.choice as number) >= bl!.options.length) fail('bad_request', 'choice: номер варианта');
        const p = b.inputs;
        if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !isFieldHex(p.nf) || !isFieldHex(p.msg)) fail('bad_request', '{ proof, inputs: { root, scope, nf, msg } }');
        if (p!.scope !== voteScope(b.ballot as string) || p!.msg !== voteMessage(b.ballot as string, b.choice as number)) fail('bad_request', 'метка не к этому голосованию или не к этому выбору');
        if (p!.root !== this.s.members.root && this.s.members.roots[p!.root] === undefined) fail('bad_request', 'список паспортов устарел');
        if (bl!.nfs[p!.nf]) fail('conflict', 'этот паспорт уже голосовал');
        if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
        bl!.nfs[p!.nf] = true; bl!.tally[b.choice as number]! += 1;
        return;
      }
      // ----- налог в сделке (ADR 0099) -----
      case 'tax.rate': {
        const b = tx.body as { currency?: unknown; bp?: unknown; treasury?: { did?: unknown; owner?: unknown } };
        const jur = this.s.audit?.jurisdictions.find(j => j.currencies.includes(b.currency as string));
        if (typeof b.currency !== 'string' || !jur) fail('bad_request', 'currency: валюта юрисдикции с органами аудита');
        if (!jur!.members.some(m => m.tax && m.did === tx.from)) fail('forbidden', `ставку ставит налоговый орган юрисдикции ${jur!.code}`);
        if (!Number.isInteger(b.bp) || (b.bp as number) < 0 || (b.bp as number) > 10_000) fail('bad_request', 'bp: 0…10000 (базисные пункты)');
        if (!b.treasury || !isDid(b.treasury.did) || !isFieldHex(b.treasury.owner)) fail('bad_request', 'treasury: { did, owner } — закрытый адрес казны');
        const rates = (this.s.tax ??= { rates: [] }).rates;
        const i = rates.findIndex(r => r.currency === b.currency);
        const r: TaxRate = { currency: b.currency as string, bp: b.bp as number, owner: b.treasury!.owner as string, treasury: b.treasury!.did as Did, by: tx.from, at: this.time };
        if (i >= 0) rates[i] = r; else if (rates.length >= TAX_ROWS) fail('conflict', `ставок в сети не больше ${TAX_ROWS}`); else rates.push(r);
        return;
      }
      case 'document.revoke': {
        // сеть не знает документа: запоминает, кто отозвал по метке. Чужой отзыв ничего не значит — проверяющий
        // считает отзывом только отзыв одного из подписавших документ. Повтор от того же — отказ.
        const tag = b.tag;
        if (typeof tag !== 'string' || !HASH_ID_RE.test(tag)) fail('bad_request', '{ tag }');
        this.s.doc_revoked ??= {};
        const m = (this.s.doc_revoked[tag as string] ??= {});
        if (m[from] !== undefined) fail('conflict', 'уже отозван');
        m[from] = this.time;
        this.emit({ kind: 'document', tag: tag as string, state: 'revoked', by: from, to: [], all: true });
        return;
      }
      // ----- паспорт и лимит -----
      case 'passport.bind': {
        this.s.passports[from] = this.passportOf(from, b);
        return;
      }
      case 'review.ticket': {
        // билет скрытого отзыва (spec 07 §Скрытый отзыв, ADR 0064): сторона закрытой сделки вносит лист в дерево того,
        // о ком отзыв; кто из сторон — видно только по одноразовому ключу роли
        const e = typeof b.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
        if (!e) fail('not_found', 'нет такого закрытого эскроу');
        if (e!.state !== 'closed') fail('conflict', 'сделка ещё не закрыта');
        const role = b.role, srole = b.subject_role, subject = b.subject;
        if (typeof role !== 'string' || e!.keys[role] !== from) fail('forbidden', 'билет подписан не ключом этой роли');
        if (typeof srole !== 'string' || srole === role || !e!.keys[srole]) fail('bad_request', 'subject_role: другая роль этой сделки');
        if (!isDid(subject) || linkedRoleKey(b.link, subject, srole as string, e!.id) !== e!.keys[srole as string]) fail('forbidden', 'тот, о ком отзыв, не связан с ключом этой роли');
        if (!isFieldHex(b.secret_hash)) fail('bad_request', 'secret_hash: поле');
        const tk = `${e!.id} ${role}`;
        if (this.s.ticketed?.[tk] !== undefined) fail('conflict', 'билет этой роли по сделке уже есть');
        (this.s.ticketed ??= {})[tk] = this.time;
        const s = subject as string, leaves = ((this.s.ticket_leaves ??= {})[s] ??= {});
        const size = this.s.ticket_trees?.[s]?.size ?? 0, leaf = hex(memberLeaf(unhex(b.secret_hash as string), 0));
        leaves[String(size)] = leaf;
        const root = hex(MemberTree.of(Array.from({ length: size + 1 }, (_, i) => unhex(leaves[String(i)]!))).root);
        (this.s.ticket_trees ??= {})[s] = { size: size + 1, root };
        ((this.s.ticket_roots ??= {})[s] ??= {})[root] = this.time;
        return;
      }
      case 'passport.enroll': {
        // внести паспорт в список для анонимных операций: лист H(secret_hash, лимит в минуту)
        const p = this.passportOf(from, b);
        if (!isFieldHex(b.secret_hash)) fail('bad_request', 'secret_hash: поле');
        if (this.s.enrolled[p.key]) fail('conflict', 'этот паспорт уже в списке');
        this.s.passports[from] = p;
        const m = this.s.members, leaf = hex(memberLeaf(unhex(b.secret_hash as string), p.limit.per_min));
        this.s.enrolled[p.key] = { index: m.leaves.length, expires: p.expires };
        this.emit({ kind: 'member', index: m.leaves.length, leaf, to: [], all: true });
        const ep = Math.floor(this.time / EPOCH_MS);
        m.roots[m.root] = ep;                // прежний корень был текущим до этой минуты
        this.setMember(m.leaves.length, leaf); m.roots[m.root] = ep;
        return;
      }
      case 'passport.revoke': {
        if (typeof b.id !== 'string') fail('bad_request', '{ id }');
        if (!hasRole(this.s, from, 'verifier', this.time)) fail('forbidden', 'отзывает верификатор');
        const key = `${from}#${b.id as string}`;
        this.s.revoked[key] = true;
        this.dropMember(key);
        return;
      }
      // ----- эмитенты -----
      case 'reserve.attest': {
        if (!hasRole(this.s, from, 'verifier', this.time)) fail('forbidden', 'резерв подтверждает аккредитованный верификатор');
        const c = cur(b.currency);
        if (!isDid(b.issuer) || !issuesAsset(this.s, b.issuer as string, c, this.time)) fail('bad_request', 'issuer: аккредитованный эмитент этого актива');
        if (!Number.isSafeInteger(b.amount) || (b.amount as number) < 0 || !Number.isSafeInteger(b.until) || (b.until as number) <= this.time) fail('bad_request', '{ issuer, currency, amount, until }');
        (this.s.reserves[c] ??= {})[b.issuer as string] = { amount: b.amount as number, until: b.until as number, by: from, at: this.time };
        return;
      }
      case 'issue': {
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!issuesAsset(this.s, from, c, this.time)) fail('forbidden', 'выпускает аккредитованный эмитент этого актива');
        if (!isDid(b.to)) fail('bad_request', 'to: did');
        const r = this.s.reserves[c]?.[from];
        if (!r || r.until <= this.time) fail('no_reserve', 'нет действующего подтверждения резерва');
        const p = this.s.issuers[c]?.[from] ?? { position: 0, issued: 0, redeemed: 0 };
        if (p.position + amount > r!.amount) fail('over_reserve', `выпуск сверх резерва: позиция ${p.position}, резерв ${r!.amount}`);
        (this.s.issuers[c] ??= {})[from] = { position: p.position + amount, issued: p.issued + amount, redeemed: p.redeemed };
        this.move(null, b.to as string, amount, c);
        return;
      }
      case 'redeem': {
        // гасить можно у любого эмитента валюты — не только у выпустившего
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!isDid(b.issuer) || !issuesAsset(this.s, b.issuer as string, c, this.time)) fail('bad_request', 'issuer: аккредитованный эмитент этого актива');
        if (!this.issuesCurrency(b.issuer as string, c)) fail('bad_request', 'issuer: не эмитент этой валюты');
        this.move(from, null, amount, c);
        const p = this.s.issuers[c]?.[b.issuer as string] ?? { position: 0, issued: 0, redeemed: 0 };
        (this.s.issuers[c] ??= {})[b.issuer as string] = { position: p.position - amount, issued: p.issued, redeemed: p.redeemed + amount };
        this.s.redemptions[id] = { holder: from, claim: null, issuer: b.issuer as Did, currency: c, amount, at: this.time, paid_at: null };
        this.emit({ kind: 'redemption', id, state: 'pending', to: [from, b.issuer as Did] });
        return;
      }
      case 'redeem.paid': {
        const r = typeof b.id === 'string' ? this.s.redemptions[b.id] : undefined;
        if (!r) fail('not_found', 'нет такого гашения');
        if (r!.issuer !== from) fail('forbidden', 'выплату подтверждает эмитент');
        if (r!.paid_at !== null) fail('conflict', 'уже выплачено');
        r!.paid_at = this.time;
        this.emit({ kind: 'redemption', id: b.id as string, state: 'paid', to: r!.holder ? [r!.holder, from] : [from] });
        return;
      }
      case 'clearing.settle': {
        // Получатель подтверждает: эмитент from_issuer перевёл ему национальную валюту из своего резерва.
        // Тогда требование закрывается: позиция плательщика уменьшается, получателя — растёт.
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!issuesAsset(this.s, from, c, this.time)) fail('forbidden', 'клиринг подтверждает эмитент-получатель');
        if (!isDid(b.payer) || b.payer === from) fail('bad_request', 'payer: другой эмитент');
        const me = this.s.issuers[c]?.[from], other = this.s.issuers[c]?.[b.payer as string];
        if (!me || me.position + amount > 0) fail('conflict', 'у получателя нет такого требования');
        if (!other || other.position - amount < 0) fail('conflict', 'у плательщика нет такой позиции');
        me!.position += amount; other!.position -= amount;
        return;
      }
      case 'issuer.succession': {
        // Аккредитор сети решает: обязательства эмитента (часть позиции) переходят к правопреемнику вместе с резервом.
        if (!this.s.accreditors.includes(from)) fail('forbidden', 'правопреемника назначает аккредитор сети');
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!isDid(b.issuer) || !isDid(b.successor) || b.issuer === b.successor) fail('bad_request', '{ issuer, successor, currency, amount }: два разных эмитента');
        if (!issuesAsset(this.s, b.successor as string, c, this.time)) fail('bad_request', 'successor: аккредитованный эмитент этого актива');
        const p = this.s.issuers[c]?.[b.issuer as string];
        if (!p || p.position < amount) fail('conflict', 'у эмитента нет такой позиции');
        (this.s.successions ??= {})[id] = { issuer: b.issuer as Did, successor: b.successor as Did, currency: c, amount, by: from, at: this.time, done_at: null };
        this.emit({ kind: 'succession', id, state: 'proposed', to: [b.issuer as Did, b.successor as Did] });
        return;
      }
      case 'issuer.assume': {
        // Правопреемник принял резерв вне сети и подтверждает: позиция переходит к нему, если его резерв её покрывает.
        const x = typeof b.id === 'string' ? this.s.successions?.[b.id] : undefined;
        if (!x) fail('not_found', 'нет такого решения о правопреемнике');
        if (x!.successor !== from) fail('forbidden', 'принимает назначенный правопреемник');
        if (x!.done_at !== null) fail('conflict', 'уже принято');
        if (!issuesAsset(this.s, from, x!.currency, this.time)) fail('forbidden', 'правопреемник — аккредитованный эмитент этого актива');
        const c = x!.currency, old = this.s.issuers[c]?.[x!.issuer], r = this.s.reserves[c]?.[from];
        if (!old || old.position < x!.amount) fail('conflict', 'у эмитента уже нет такой позиции');
        const me = this.s.issuers[c]?.[from] ?? { position: 0, issued: 0, redeemed: 0 };
        if (!r || r.until <= this.time) fail('no_reserve', 'нет действующего подтверждения резерва');
        if (me.position + x!.amount > r!.amount) fail('over_reserve', `резерв не покрывает позицию: позиция ${me.position} + ${x!.amount}, резерв ${r!.amount}`);
        old!.position -= x!.amount;
        (this.s.issuers[c] ??= {})[from] = { ...me, position: me.position + x!.amount };
        x!.done_at = this.time;
        this.emit({ kind: 'succession', id: b.id as string, state: 'done', to: [x!.issuer, from] });
        return;
      }
      // ----- переводы -----
      case 'transfer': {
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!isDid(b.to)) fail('bad_request', 'to: did');
        this.move(from, b.to as string, amount, c);
        return;
      }
      // ----- эскроу -----
      case 'escrow.open': return this.openEscrow(from, b.agreement);
      case 'escrow.fact': return this.addFact(from, b.fact);
      case 'escrow.deposit': return this.deposit(from, b.agreement, b.amount, b.role);
      // ----- депозиты-гарантии -----
      case 'stake.lock': {
        const c = cur(b.currency), amount = posInt(b.amount, 'amount');
        if (!isDid(b.beneficiary)) fail('bad_request', 'beneficiary: did');
        if (b.purpose !== undefined && (typeof b.purpose !== 'string' || b.purpose.length > 64)) fail('bad_request', 'purpose: строка до 64 символов');
        // депозит валидатора — в пользу аккредитора сети: иначе изъятие вернуло бы деньги самому валидатору
        if (b.purpose === 'validator' && !this.s.accreditors.includes(b.beneficiary as Did)) fail('bad_request', 'депозит валидатора — в пользу аккредитора сети');
        this.move(from, null, amount, c);
        this.s.stakes[id] = { id, party: from, beneficiary: b.beneficiary as Did, amount, currency: c, purpose: String(b.purpose ?? ''), at: this.time, state: 'locked' };
        this.emit({ kind: 'stake', id, state: 'locked', to: [from, b.beneficiary as Did] });
        return;
      }
      case 'stake.resolve': {
        const st = typeof b.id === 'string' ? this.s.stakes[b.id] : undefined;
        if (!st) fail('not_found', 'нет такого депозита');
        if (st!.beneficiary !== from) fail('forbidden', 'распоряжается депозитом только получатель');
        if (st!.state !== 'locked') fail('conflict', 'депозитом уже распорядились');
        if (b.action !== 'release' && b.action !== 'slash') fail('bad_request', 'action: release | slash');
        st!.state = b.action === 'release' ? 'released' : 'slashed';
        this.move(null, b.action === 'release' ? st!.party : st!.beneficiary, st!.amount, st!.currency);
        this.emit({ kind: 'stake', id: st!.id, state: st!.state, to: [st!.party, st!.beneficiary] });
        return;
      }
      // ----- двойной голос валидатора -----
      case 'validator.equivocation': {
        const r = equivocationOf(b.votes, this.s.chain);
        if (!r.ok) fail('bad_request', r.error);
        const e = (r as { e: Equivocation }).e, v = e.validator as Did;
        const book = this.s.equivocations ??= {};
        if (book[e.key]) fail('conflict', 'этот двойной голос уже доказан');
        let slashed = 0, role = false;
        const acc = this.s.accreditations[v];
        if (acc?.roles.includes('validator')) {
          role = true;
          acc.roles = acc.roles.filter(x => x !== 'validator');
          if (!acc.roles.length) delete this.s.accreditations[v];
        }
        for (const st of Object.values(this.s.stakes)) {
          if (st.party !== v || st.purpose !== 'validator' || st.state !== 'locked') continue;
          st.state = 'slashed'; slashed += st.amount;
          this.move(null, st.beneficiary, st.amount, st.currency);
          this.emit({ kind: 'stake', id: st.id, state: 'slashed', to: [st.party, st.beneficiary] });
        }
        if (!role && !slashed) fail('not_found', 'не валидатор и без депозита валидатора');
        book[e.key] = { validator: v, height: e.height, round: e.round, kind: e.kind, at: this.time, by: from, slashed };
        return;
      }
      case 'shield.escrow.open': return this.audited(tx, id, () => this.openP(tx, id));
      case 'group.open': return this.openGroup(tx);
      case 'group.join': return this.joinGroup(tx);
      case 'group.sum': return this.sumGroup(tx, id);
      case 'shield.escrow.fact': return this.factP(tx);
      case 'shield.escrow.deposit': return this.audited(tx, id, () => this.depositP(tx, id));
      case 'shield.escrow.claim': return this.audited(tx, id, () => this.claimP(tx, id));
      case 'shield.escrow.move': case 'shield.escrow.spend': return this.audited(tx, id, () => this.moveP(tx, id));
      case 'shield.move.out': return this.audited(tx, id, () => this.moveOutP(tx, id));
      case 'shield.mint': case 'shield.deposit': case 'shield.transfer': case 'shield.withdraw': case 'shield.redeem':
        return this.audited(tx, id, () => this.shielded(tx, id));
      default: fail('bad_request', `неизвестная операция ${String(tx.type)}`);
    }
  }

  // ---------- копии для аудита (spec 11, ADR 0023) ----------
  /**
   * Закрытая операция в юрисдикции с органами аудита ДОЛЖНА нести копию: строение проверяется до операции, копия
   * сохраняется после. Содержимое сеть не видит; совпадает ли оно с операцией, органы проверят по cm, когда откроют.
   */
  private audited(tx: Tx, id: HashId, fn: () => void) {
    const a = this.s.audit;
    const b = tx.body as { audit?: unknown; audit_tag?: unknown; escrow?: unknown; inputs?: Record<string, unknown> } | null;
    const sealed = (b?.audit ?? null) as Record<string, unknown> | null, tags = (b?.audit_tag ?? null) as Record<string, unknown> | null;
    if (a) {
      if (!sealed || typeof sealed !== 'object' || !tags || typeof tags !== 'object') fail('bad_request', 'нужна копия для аудита: { юрисдикция: копия } и метки');
      const codes = Object.keys(sealed!).sort();
      if (!codes.length) fail('bad_request', 'нужна копия для аудита хотя бы одной юрисдикции');
      if (codes.join() !== Object.keys(tags!).sort().join()) fail('bad_request', 'метки операции — по тем же юрисдикциям, что копии');
      for (const c of codes) {
        const j = a.jurisdictions.find(x => x.code === c);
        if (!j) fail('bad_request', `нужна копия для аудита: неизвестная юрисдикция ${c}`);
        const e = auditSealedErrors(sealed![c], j!.members.map(m => m.did), j!.k);
        if (e.length) fail('bad_request', `нужна копия для аудита (${c}): ${e.join('; ')}`);
        const t = auditTagErrors(tags![c], j!.members.length, j!.k);
        if (t.length) fail('bad_request', `нужна метка операции (${c}): ${t.join('; ')}`);
      }
      // у операций кошелька валюта открыта (asset): копия юрисдикции этой валюты обязательна
      const asset = (b?.inputs as { asset?: unknown } | undefined)?.asset;
      if (tx.type.startsWith('shield.') && !tx.type.startsWith('shield.escrow.') && isFieldHex(asset)) {
        const home = a.jurisdictions.find(j => j.currencies.some(cur => assetField(cur) === unhex(asset as string)));
        if (home && !codes.includes(home.code)) fail('bad_request', `нужна копия для аудита юрисдикции валюты: ${home.code}`);
      }
    }
    fn();
    if (!a) return;
    const p = b?.inputs ?? {};
    const cms = tx.type === 'shield.escrow.claim' ? [p.cm_pay, p.cm_rest, ...(p.cm_tax !== undefined ? [p.cm_tax] : [])]
      : tx.type === 'shield.escrow.move' || tx.type === 'shield.escrow.spend' || tx.type === 'shield.move.out' ? [p.rem_cm, ...((p.line_cm as unknown[]) ?? []).filter((_, k) => (p.line_index as number[] | undefined)?.[k] !== NO_LINE)]
      // у блокировки — сдача и только настоящие строки (пустые места доказательства в копию не входят)
      : tx.type.startsWith('shield.escrow.') ? [p.cm_change, ...((p.line_cm as unknown[]) ?? []).filter((_, k) => (p.line_index as number[] | undefined)?.[k] !== NO_LINE)] : ((p.cm as unknown[]) ?? []);
    (this.s.audits ??= {})[id] = { tx: id, type: tx.type, escrow: typeof b?.escrow === 'string' ? b.escrow : null, cms: cms.map(String), sealed: sealed as Record<string, AuditSealed>, at: tx.at, tag: tags as Record<string, AuditTag> };
  }

  // ---------- закрытые кошельки (ADR 0009 п. 18) ----------
  private shielded(tx: Tx, id: HashId) {
    const b = tx.body as { proof?: unknown; inputs?: PublicInputs; notes?: unknown[]; currency?: unknown; amount?: unknown; to?: unknown; issuer?: unknown; claim?: unknown };
    const p = b.inputs as PublicInputs;
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !Array.isArray(p.nf) || p.nf.length !== 2 || !p.nf.every(isFieldHex) || !Array.isArray(p.cm) || p.cm.length !== 2 || !p.cm.every(isFieldHex)
      || !Number.isSafeInteger(p.pub_in) || !Number.isSafeInteger(p.pub_out) || p.pub_in < 0 || p.pub_out < 0 || !isFieldHex(p.asset)
      || !Array.isArray(b.notes) || b.notes.length !== 2 || !b.notes.every(isNoteCipher)) fail('bad_request', '{ proof, inputs, notes[2] }');
    const pool = this.s.pool;
    if (!pool.roots[p.root]) fail('bad_request', 'неизвестный корень дерева записей');
    if (p.nf[0] === p.nf[1]) fail('double_spend', 'одна запись дважды');
    for (const nf of p.nf) if (pool.nullifiers[nf]) fail('double_spend', 'запись уже потрачена');
    const amountOf = () => posInt(b.amount, 'amount');
    const assetIs = (c: string) => { if (unhex(p.asset) !== assetField(c)) fail('bad_request', 'валюта доказательства не та'); };
    switch (tx.type) {
      case 'shield.transfer':
        if (p.pub_in !== 0 || p.pub_out !== 0) fail('bad_request', 'перевод не вводит и не выводит деньги');
        break;
      case 'shield.mint': {
        // выпуск открыт (сумма и валюта видны — по ним сверяется резерв), получатель — нет
        const c = cur(b.currency), amount = amountOf();
        if (!issuesAsset(this.s, tx.from, c, this.time)) fail('forbidden', 'выпускает аккредитованный эмитент этого актива');
        if (p.pub_in !== amount || p.pub_out !== 0) fail('bad_request', 'сумма выпуска не совпала с доказательством');
        assetIs(c);
        const r = this.s.reserves[c]?.[tx.from];
        if (!r || r.until <= this.time) fail('no_reserve', 'нет действующего подтверждения резерва');
        const pos = this.s.issuers[c]?.[tx.from] ?? { position: 0, issued: 0, redeemed: 0 };
        if (pos.position + amount > r!.amount) fail('over_reserve', `выпуск сверх резерва: позиция ${pos.position}, резерв ${r!.amount}`);
        if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
        (this.s.issuers[c] ??= {})[tx.from] = { position: pos.position + amount, issued: pos.issued + amount, redeemed: pos.redeemed };
        break;
      }
      case 'shield.deposit': {
        const c = cur(b.currency), amount = amountOf();
        if (p.pub_in !== amount || p.pub_out !== 0) fail('bad_request', 'сумма не совпала с доказательством');
        assetIs(c);
        if (this.bal(tx.from, c) < amount) fail('insufficient_funds', 'недостаточно средств на открытом счёте');
        if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
        this.move(tx.from, null, amount, c);
        break;
      }
      case 'shield.withdraw': {
        const c = cur(b.currency), amount = amountOf();
        if (!isDid(b.to)) fail('bad_request', 'to: did');
        if (p.pub_out !== amount || p.pub_in !== 0) fail('bad_request', 'сумма не совпала с доказательством');
        assetIs(c);
        if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
        this.move(null, b.to as string, amount, c);
        break;
      }
      case 'shield.redeem': {
        // гашение открыто (сумма, валюта, эмитент), держатель — нет: эмитенту он предъявляет прообраз claim
        const c = cur(b.currency), amount = amountOf();
        if (!isDid(b.issuer) || !issuesAsset(this.s, b.issuer as string, c, this.time)) fail('bad_request', 'issuer: аккредитованный эмитент этого актива');
        if (typeof b.claim !== 'string' || !/^[0-9a-f]{64}$/.test(b.claim)) fail('bad_request', 'claim: sha256 hex');
        if (p.pub_out !== amount || p.pub_in !== 0) fail('bad_request', 'сумма не совпала с доказательством');
        assetIs(c);
        if (!this.issuesCurrency(b.issuer as string, c)) fail('bad_request', 'issuer: не эмитент этой валюты');
        if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
        if ((pool.supply[c] ?? 0) - amount < 0) fail('internal', 'в пуле меньше нуля');   // до записи: неудача ничего не меняет
        const pos = this.s.issuers[c]?.[b.issuer as string] ?? { position: 0, issued: 0, redeemed: 0 };
        (this.s.issuers[c] ??= {})[b.issuer as string] = { position: pos.position - amount, issued: pos.issued, redeemed: pos.redeemed + amount };
        this.s.redemptions[id] = { holder: null, claim: b.claim as string, issuer: b.issuer as Did, currency: c, amount, at: this.time, paid_at: null };
        this.emit({ kind: 'redemption', id, state: 'pending', to: [b.issuer as Did] });
        break;
      }
    }
    if (tx.type === 'shield.transfer' && !this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
    // принять: метки траты, новые записи в дерево, учёт денег в пуле
    if (tx.type !== 'shield.transfer') {
      const c = b.currency as string;
      const next = (pool.supply[c] ?? 0) + p.pub_in - p.pub_out;
      if (next < 0) fail('internal', 'в пуле меньше нуля');
      pool.supply[c] = next;
    }
    for (const nf of p.nf) pool.nullifiers[nf] = true;
    const frontier = pool.frontier.map(unhex);
    const outputs: { index: number; cm: string; note: NoteCipher | null }[] = [];
    p.cm.forEach((cm, i) => {
      const root = appendLeaf(frontier, pool.size, unhex(cm));
      outputs.push({ index: pool.size, cm, note: b.notes![i] as NoteCipher });
      pool.size++; pool.root = hex(root); pool.roots[pool.root] = true;
    });
    pool.frontier = frontier.map(hex);
    this.emit({ kind: 'pool', outputs, nullifiers: [...p.nf], to: [], all: true });
  }

  // ---------- закрытое эскроу (ADR 0009 п. 21, spec 05 «Эскроу в закрытых кошельках») ----------
  private poolSpend(nfs: string[], root: string) {
    const pool = this.s.pool;
    if (!pool.roots[root]) fail('bad_request', 'неизвестный корень дерева записей');
    if (new Set(nfs).size !== nfs.length) fail('double_spend', 'одна запись дважды');
    for (const nf of nfs) if (pool.nullifiers[nf]) fail('double_spend', 'запись уже потрачена');
  }
  private poolAppend(nfs: string[], cms: string[], notes: (NoteCipher | null)[]) {
    const pool = this.s.pool;
    for (const nf of nfs) pool.nullifiers[nf] = true;
    const frontier = pool.frontier.map(unhex);
    const outputs: { index: number; cm: string; note: NoteCipher | null }[] = [];
    cms.forEach((cm, i) => {
      const root = appendLeaf(frontier, pool.size, unhex(cm));
      outputs.push({ index: pool.size, cm, note: notes[i]! });
      pool.size++; pool.root = hex(root); pool.roots[pool.root] = true;
    });
    pool.frontier = frontier.map(hex);
    this.emit({ kind: 'pool', outputs, nullifiers: [...nfs], to: [], all: true });
  }
  private changeP(e: PEscrow, change: Record<string, unknown>) {
    this.emit({ kind: 'pescrow', id: e.id, change: change as Record<string, Json>, to: [...new Set(Object.values(e.keys))], all: true });
  }

  /** Проверить доказательство блокировки строк и принять их. Общая часть открытия и залога. */
  private lockLines(tx: Tx, id: HashId, e: { id: string; plan: PlanPublic }, funder: string, already: PLine[], check?: (used: number[]) => void): { lines: PLine[]; min: number; cond: string } {
    const b = tx.body as { proof?: unknown; inputs?: LockInputs; notes?: unknown[]; openings?: unknown[] };
    const p = b.inputs as LockInputs;
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !Array.isArray(p.nf) || p.nf.length !== 2 || !p.nf.every(isFieldHex) || !isFieldHex(p.cm_change)
      || !Array.isArray(p.line_cm) || p.line_cm.length !== 4 || !p.line_cm.every(isFieldHex) || !isFieldHex(p.escrow)
      || !Array.isArray(p.line_index) || p.line_index.length !== 4 || !p.line_index.every(x => Number.isSafeInteger(x)) || !Number.isSafeInteger(p.total_min) || p.total_min < 0 || !isFieldHex(p.cond)) fail('bad_request', '{ proof, inputs }');
    if (!Array.isArray(b.notes) || b.notes.length !== 1 || !isNoteCipher(b.notes[0])) fail('bad_request', 'notes: [сдача]');
    if (unhex(p.escrow) !== escrowField(e.id)) fail('bad_request', 'доказательство о другой сделке');
    const used = p.line_index.filter(x => x !== NO_LINE);
    if (new Set(used).size !== used.length) fail('bad_request', 'одна выплата дважды');
    const openings = b.openings ?? [];
    if (!Array.isArray(openings) || openings.length > used.length || !openings.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'openings: по одному на строку');
    for (const i of used) {
      const f = e.plan.payouts[i] ? funderOf(e.plan, i) : null;
      if (f === null) fail('bad_request', `нет выплаты ${i}`);
      if (f !== funder && f !== '*') fail('forbidden', `выплату ${i} обеспечивает другая роль`);
      if (already.some(l => l.payout === i && l.funder === funder)) fail('conflict', `выплата ${i} уже обеспечена этой ролью`);
    }
    // проверки вызывающего — до траты: неудачная операция ничего не меняет (spec 12 §Операция)
    check?.(used);
    this.poolSpend(p.nf, p.root);
    if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
    this.poolAppend(p.nf, [p.cm_change], b.notes as NoteCipher[]);
    const zero = hex(0n);
    let n = 0;
    const lines = p.line_index.flatMap((i, k) => i === NO_LINE ? [] : [{ payout: i, funder, cm: p.line_cm[k]!, state: 'locked' as LineState, src_cm: zero, at: null, mode: null, opening: (openings[n++] as NoteCipher | null | undefined) ?? null, pay: null }]);
    return { lines, min: p.total_min, cond: p.cond };
  }

  /** План новой сделки: строение, роли, группы; подписал ключ плательщика. Возвращает выплаты, которые блокирует плательщик. */
  private checkPlan(tx: Tx, plan: PlanPublic, keys: Record<string, Did>, o: { anyOpener?: boolean } = {}): number[] {
    if (!plan || !Array.isArray(plan.payouts) || plan.payouts.length < 1 || plan.payouts.length > 8) fail('bad_request', 'plan: от 1 до 8 выплат');
    const pe = planErrors({ mode: 'escrow', ledger: this.s.ledger, payer: plan.payer, currency: 'XXX', payouts: plan.payouts.map(x => ({ ...x, cap: 0 })), refund_all: plan.refund_all,
      ...(plan.forfeit_from ? { forfeit_from: plan.forfeit_from } : {}) } as EscrowPlan, { roles: keys } as unknown as Offer);
    if (pe.length) fail('bad_request', `план: ${pe.join('; ')}`);
    for (const po of plan.payouts) if (po.move !== undefined && (typeof po.move?.fact !== 'string' || typeof po.move.by !== 'string' || !keys[po.move.by])) fail('bad_request', 'move: { fact, by } — факт роли этой сделки');
    for (const po of plan.payouts) if (po.move?.hidden !== undefined && (!Number.isSafeInteger(po.move.hidden?.within) || po.move.hidden.within <= 0)) fail('bad_request', 'move.hidden: { within: мс > 0 }');
    for (const po of plan.payouts) if (po.tax !== undefined && po.tax !== true) fail('bad_request', 'tax: true');
    for (const po of plan.payouts) if (po.move?.delegate !== undefined && (po.move.delegate !== true || po.move.hidden)) fail('bad_request', 'move.delegate: true — не вместе со скрытым переносом');
    // общая сделка (все выплаты — из залогов любого) открывается переносом: право дал факт исходной сделки (ADR 0094)
    const pooled = plan.payouts.every(p => p.pool);
    for (const p of plan.payouts) if (p.pool !== undefined && (p.pool !== true || p.from_deposit || p.from_deposits || p.amount_from)) fail('bad_request', 'pool: true — без залогов и сумм из факта');
    if (!(o.anyOpener && pooled) && tx.from !== keys[plan.payer]) fail('forbidden', 'блокирует ключ плательщика сделки');
    // группа, на которую ссылается план: есть и ещё не решена (допускает в неё организатор, group.join)
    const refs = planGroups(plan);
    if (refs.length > 1) fail('bad_request', 'план ссылается больше чем на одну группу');
    for (const g of refs) { const x = this.s.groups?.[g]; if (!x) fail('not_found', 'нет такой группы'); if (x!.outcome !== null || x!.decide_at <= this.time) fail('conflict', 'группа уже решена'); }
    // при открытии плательщик блокирует свои выплаты; выплаты из залогов (в том числе его собственного) вносятся залогом позже
    return plan.payouts.map((_, i) => i).filter(i => !plan.payouts[i]!.from_deposit && !plan.payouts[i]!.from_deposits && !plan.payouts[i]!.pool);
  }

  /**
   * Перенос строки (ADR 0094): плательщик строки исходной сделки переносит её (или часть) в сделку назначения, которую
   * назвал факт исходной сделки (`move` выплаты) вместе с хешем её плана и ключей. Сделку назначения перенос открывает
   * (план, ключи — подпись плательщика назначения) или вносит залог роли в уже открытую. Остаток — строкой в исходной.
   * Деньги не выходят из эскроу: тот, кто обязался, не может забрать их и не рассчитаться.
   */
  private moveP(tx: Tx, id: HashId) {
    const b = tx.body as { from?: { escrow?: unknown; line?: unknown }; escrow?: unknown; plan?: PlanPublic; keys?: Record<string, unknown>; role?: unknown;
      proof?: unknown; inputs?: MoveInputs; openings?: unknown[]; rem_opening?: unknown; payer_openings?: unknown[]; rem_payer_opening?: unknown };
    const p = b.inputs as MoveInputs;
    const spend = tx.type === 'shield.escrow.spend';
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.src_escrow) || !Number.isSafeInteger(p.src_index) || !isFieldHex(p.src_line_cm) || !isFieldHex(p.rem_cm) || !isFieldHex(p.escrow)
      || !Array.isArray(p.line_cm) || p.line_cm.length !== 4 || !p.line_cm.every(isFieldHex) || !Array.isArray(p.line_index) || p.line_index.length !== 4 || !p.line_index.every(x => Number.isSafeInteger(x))
      || !Number.isSafeInteger(p.total_min) || p.total_min < 0 || !isFieldHex(p.cond)) fail('bad_request', '{ from, escrow, proof, inputs }');
    if (b.rem_opening !== null && b.rem_opening !== undefined && !isNoteCipher(b.rem_opening)) fail('bad_request', 'rem_opening: шифр открытия остатка');
    if (b.rem_payer_opening !== null && b.rem_payer_opening !== undefined && !isNoteCipher(b.rem_payer_opening)) fail('bad_request', 'rem_payer_opening: шифр открытия остатка для плательщика');
    // исходная сделка: строка заблокирована, её выплата допускает перенос, факт назвал сделку назначения
    const src = typeof b.from?.escrow === 'string' ? this.s.pescrows[b.from.escrow] : undefined;
    if (!src) fail('not_found', 'нет исходной сделки');
    if (src!.state !== 'locked') fail('conflict', 'исходная сделка закрыта');
    const line = Number.isSafeInteger(b.from?.line) ? src!.lines[b.from!.line as number] : undefined;
    if (!line) fail('bad_request', 'нет такой строки');
    if (line!.state !== 'locked' || src!.done[line!.payout]) fail('conflict', 'строка уже не заблокирована');
    const po = src!.plan.payouts[line!.payout]!;
    if (!po.move) fail('forbidden', 'выплата не допускает перенос');
    if (po.move!.hidden) fail('forbidden', 'перенос этой выплаты — скрытый (shield.move.out)');
    if (spend && !po.move!.delegate) fail('forbidden', 'выплата не допускает трату получателем строки');
    const f = src!.facts.filter(x => x.fact.event === po.move!.fact && x.fact.role === po.move!.by).at(-1);
    if (!f) fail('conflict', `переносить можно после факта ${po.move!.fact}`);
    const moves = (f!.fact.data as { moves?: unknown } | null)?.moves;
    const m = Array.isArray(moves) ? (moves as { escrow?: unknown; terms?: unknown }[]).find(x => x?.escrow === b.escrow) : undefined;
    if (!m || typeof m.terms !== 'string') fail('forbidden', 'сделки назначения нет в факте исходной сделки');
    if (unhex(p.src_escrow) !== escrowField(src!.id) || p.src_index !== line!.payout || p.src_line_cm !== line!.cm) fail('bad_request', 'доказательство о другой строке');
    const into = this.destOf(tx, b, p, t => t === m!.terms);
    const openings = b.openings ?? [], payerOpenings = b.payer_openings ?? [];
    if (!Array.isArray(openings) || openings.length > into.used.length || !openings.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'openings: по одному на строку');
    if (!Array.isArray(payerOpenings) || payerOpenings.length > into.used.length || !payerOpenings.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'payer_openings: по одному на строку');
    if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
    // исходная: строка перенесена, остаток — новой строкой той же выплаты
    line!.state = 'claimed'; line!.at = this.time;
    src!.lines.push({ payout: line!.payout, funder: line!.funder, cm: p.rem_cm, state: 'locked', src_cm: hex(0n), at: null, mode: null, opening: (b.rem_opening as NoteCipher | null | undefined) ?? null, pay: null,
      ...(b.rem_payer_opening ? { payer_opening: b.rem_payer_opening as NoteCipher } : {}) });
    this.changeP(src!, { kind: 'moved', index: b.from!.line as number, to: b.escrow as string, lines: this.linesView(src!, src!.lines.length - 1) });
    this.intoDest(into, b.escrow as string, b, p, openings, payerOpenings);
    this.evaluateP(src!);
  }

  /**
   * Сделка назначения переноса: открыть с планом, названным фактом (termsOk — хеш плана и ключей тот), или залог роли
   * (без роли — в общую сделку) в открытой. Проверки — до изменения состояния.
   */
  private destOf(tx: Tx, b: { escrow?: unknown; plan?: PlanPublic; keys?: Record<string, unknown>; role?: unknown }, p: { escrow: string; line_index: number[] }, termsOk: (terms: string) => boolean) {
    // сделка назначения: открыть с планом, названным фактом, или залог роли в открытой с таким планом
    if (typeof b.escrow !== 'string' || !HASH_ID_RE.test(b.escrow)) fail('bad_request', 'escrow: id сделки назначения');
    if (unhex(p.escrow) !== escrowField(b.escrow as string)) fail('bad_request', 'доказательство о другой сделке назначения');
    const dst = this.s.pescrows[b.escrow as string];
    const opening = !dst;
    let funder: string, mine: number[] | null = null;
    if (opening) {
      if (this.s.escrows[b.escrow as string]) fail('conflict', 'по этой сделке эскроу уже есть');
      if (!b.keys || typeof b.keys !== 'object' || !Object.values(b.keys).every(isDid)) fail('bad_request', 'keys: { роль: did }');
      if (!termsOk(hashId({ plan: b.plan, keys: b.keys } as unknown as Json))) fail('forbidden', 'план и ключи сделки назначения — не те, что назвал факт');
      const pp = b.plan as PlanPublic;
      mine = this.checkPlan(tx, pp, b.keys as Record<string, Did>, { anyOpener: true });
      // общая сделка: строки — в выплаты из залогов любого, плательщика нет
      if (pp.payouts.every(p => p.pool)) { mine = null; funder = '*'; } else funder = pp.payer;
    } else {
      if (dst!.state !== 'locked') fail('conflict', 'сделка назначения закрыта');
      if (!termsOk(hashId({ plan: dst!.plan, keys: dst!.keys } as unknown as Json))) fail('forbidden', 'сделка назначения — не та, что назвал факт');
      // без роли — залог в выплаты из залогов любого (общая сделка): право дал факт исходной сделки
      if (b.role === undefined) funder = '*';
      else { if (typeof b.role !== 'string' || dst!.keys[b.role] !== tx.from) fail('forbidden', 'залог вносит ключ своей роли'); funder = b.role as string; }
    }
    const plan = opening ? b.plan as PlanPublic : dst!.plan;
    const used = p.line_index.filter(x => x !== NO_LINE);
    if (!used.length || new Set(used).size !== used.length) fail('bad_request', 'строки назначения: хотя бы одна, выплаты не повторяются');
    for (const i of used) {
      const fd = plan.payouts[i] ? funderOf(plan, i) : null;
      if (fd === null) fail('bad_request', `нет выплаты ${i}`);
      if (fd !== funder && fd !== '*') fail('forbidden', `выплату ${i} обеспечивает другая роль`);
      if (funder !== '*' && !opening && dst!.lines.some(l => l.payout === i && l.funder === funder)) fail('conflict', `выплата ${i} уже обеспечена этой ролью`);
    }
    if (mine && (used.length !== mine.length || !mine.every(i => used.includes(i)))) fail('bad_request', 'плательщик блокирует ровно свои выплаты');
    return { opening, funder: funder!, used, plan, dst };
  }
  private intoDest(into: ReturnType<Machine['destOf']>, escrow: string, b: { keys?: Record<string, unknown> }, p: { line_cm: string[]; line_index: number[]; total_min: number; cond: string }, openings: unknown[], payerOpenings: unknown[] = []) {
    const { opening, funder, plan } = into;
    let dst = into.dst;
    let n = 0;
    const lines: PLine[] = p.line_index.flatMap((i, k) => {
      if (i === NO_LINE) return [];
      const j = n++;
      return [{ payout: i, funder, cm: p.line_cm[k]!, state: 'locked' as LineState, src_cm: hex(0n), at: null, mode: null, opening: (openings[j] as NoteCipher | null | undefined) ?? null, pay: null,
        ...(payerOpenings[j] ? { payer_opening: payerOpenings[j] as NoteCipher } : {}) }];
    });
    const hidden = unhex(p.cond) !== 0n;
    if (opening) {
      dst = { id: escrow, plan, keys: b.keys as Record<string, Did>, funded_at: this.time, facts: [], lines, deposits: [], done: {}, state: 'locked', closure: null, ops: 0,
        ...(hidden ? { lock_cond: p.cond } : {}) };
      this.s.pescrows[dst.id] = dst;
      this.changeP(dst, { kind: 'opened', plan, keys: dst.keys, funded_at: dst.funded_at, lines: this.linesView(dst, 0) });
    } else {
      const from = dst!.lines.length;
      dst!.lines.push(...lines);
      dst!.deposits.push({ role: funder, amount: p.total_min, at: this.time, ...(hidden ? { cond: p.cond } : {}) });
      this.changeP(dst!, { kind: 'deposit', role: funder, min: p.total_min, ...(hidden ? { cond: p.cond } : {}), lines: this.linesView(dst!, from) });
    }
    this.evaluateP(dst!);
  }

  private openP(tx: Tx, id: HashId) {
    const b = tx.body as { escrow?: unknown; plan?: PlanPublic; keys?: Record<string, unknown> };
    if (typeof b.escrow !== 'string' || !HASH_ID_RE.test(b.escrow)) fail('bad_request', 'escrow: id соглашения');
    if (this.s.pescrows[b.escrow as string] || this.s.escrows[b.escrow as string]) fail('conflict', 'по этой сделке эскроу уже есть');
    if (!b.keys || typeof b.keys !== 'object' || !Object.values(b.keys).every(isDid)) fail('bad_request', 'keys: { роль: did }');
    const keys = b.keys as Record<string, Did>;
    const plan = b.plan as PlanPublic;
    const mine = this.checkPlan(tx, plan, keys);
    const { lines, cond } = this.lockLines(tx, id, { id: b.escrow as string, plan }, plan.payer, [], used => {
      if (used.length !== mine.length || !mine.every(i => used.includes(i))) fail('bad_request', 'плательщик блокирует ровно свои выплаты');
    });
    const e: PEscrow = { id: b.escrow as string, plan, keys, funded_at: this.time, facts: [], lines, deposits: [], done: {}, state: 'locked', closure: null, ops: 0,
      ...(unhex(cond) !== 0n ? { lock_cond: cond } : {}) };
    this.s.pescrows[e.id] = e;
    this.changeP(e, { kind: 'opened', plan, keys, funded_at: e.funded_at, lines: this.linesView(e, 0) });
    this.evaluateP(e);
  }

  /** Залог стороны: её строки под выплаты, которые она обеспечивает (плата арбитру, взнос, покрытие). */
  private depositP(tx: Tx, id: HashId) {
    const b = tx.body as { escrow?: unknown; role?: unknown };
    const e = typeof b.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
    if (!e) fail('not_found', 'нет такого закрытого эскроу');
    if (e!.state !== 'locked') fail('conflict', 'сделка закрыта');
    if (typeof b.role !== 'string' || e!.keys[b.role] !== tx.from) fail('forbidden', 'залог вносит ключ своей роли');
    const { lines, min, cond } = this.lockLines(tx, id, e!, b.role as string, e!.lines, used => { if (!used.length) fail('bad_request', 'залог без строк'); });
    const from = e!.lines.length;
    e!.lines.push(...lines);
    const hidden = unhex(cond) !== 0n;
    e!.deposits.push({ role: b.role as string, amount: min, at: this.time, ...(hidden ? { cond } : {}) });
    // доказанная нижняя граница суммы залога видна сторонам: по ней сверяют условие deposited до действия (ADR 0083);
    // скрытое условие — хеш, которому залог доказанно отвечает (ADR 0087)
    this.changeP(e!, { kind: 'deposit', role: b.role as string, min, ...(hidden ? { cond } : {}), lines: this.linesView(e!, from) });
    this.evaluateP(e!);
  }

  private factP(tx: Tx) {
    const fb = tx.body as { fact?: Fact; openings?: unknown } | null;
    const f = fb?.fact;
    const e = typeof f?.agreement === 'string' ? this.s.pescrows[f.agreement] : undefined;
    // открытия скрытых сумм факта — для тех, кому они нужны; в подписанный факт не входят
    const op = fb?.openings ?? {};
    if (typeof op !== 'object' || op === null || Array.isArray(op) || !Object.values(op).every(v => Array.isArray(v) && v.length <= 16 && v.every(isNoteCipher))) fail('bad_request', 'openings: { поле: [шифр] }');
    if (!e || !f) fail('not_found', 'нет такого закрытого эскроу');
    if (e!.state !== 'locked') fail('conflict', 'сделка закрыта');
    if (typeof f!.role !== 'string' || e!.keys[f!.role] !== f!.party) fail('forbidden', 'факт подписан не ключом этой роли');
    let sig: Uint8Array = new Uint8Array();
    try { sig = fromB64u(f!.sig); } catch { fail('bad_request', 'sig'); }
    if (!verifyBytes(f!.party, sig, factSigningBytes(f!))) fail('bad_request', 'подпись факта не сходится');
    if (e!.facts.some(x => x.fact.sig === f!.sig)) return;
    if (f!.event === 'ruling' && e!.facts.some(x => x.fact.event === 'ruling' && x.fact.role === f!.role)) fail('conflict', 'решение по делу уже вынесено: второе не допускается');
    if (namesAmount(e!.plan as unknown as EscrowPlan, f!) && e!.facts.some(x => x.fact.event === f!.event && x.fact.role === f!.role)) fail('conflict', 'сумма этим фактом уже названа: второй раз нельзя');
    const amt = amountFieldErrors(e!.plan as unknown as EscrowPlan, f!, isFieldHex);
    if (amt.length) fail('bad_request', amt.join('; '));
    // подтверждение встречи в факте (ADR 0012): подпись другой роли её ключом в этой сделке, свежая по часам сети
    const cosign = (f!.data as { cosign?: { role?: unknown } } | null)?.cosign;
    if (cosign !== undefined) {
      const role = typeof cosign?.role === 'string' ? cosign.role : '';
      if (role === f!.role) fail('bad_request', 'встречу подтверждает другая сторона');
      const sums = cosignedSumsErrors(e!.plan as unknown as EscrowPlan, f!);
      if (sums.length) fail('bad_request', sums.join('; '));
      const errs = meetingErrors(cosign, { key: e!.keys[role], escrow: e!.id, now: this.time, since: e!.funded_at, about: (f!.data as { about?: unknown } | null)?.about, peer: f!.party });
      if (errs.length) fail('bad_request', errs.join('; '));
    }
    const hide = this.hiddenMoves(e!, f!);
    e!.facts.push({ fact: f!, received_at: this.time });
    this.changeP(e!, { kind: 'fact', fact: f, openings: op });
    if (hide) this.hideLines(e!, hide.payouts, hide.commit, hide.until);
    this.evaluateP(e!);
  }

  /** Факт скрытого переноса (ADR 0095): какие выплаты он уводит из сделки и куда (commit). Ошибка — до приёма факта. */
  private hiddenMoves(e: PEscrow, f: Fact): { payouts: number[]; commit: string; until: number } | null {
    const payouts = e.plan.payouts.map((po, i) => ({ po, i })).filter(x => x.po.move?.hidden && x.po.move.fact === f.event && x.po.move.by === f.role && !e.done[x.i]).map(x => x.i);
    if (!payouts.length) return null;
    const moves = (f.data as { moves?: unknown } | null)?.moves;
    const commit = Array.isArray(moves) && moves.length === 1 ? (moves[0] as { commit?: unknown } | null)?.commit : undefined;
    if (!isFieldHex(commit)) fail('bad_request', 'скрытый перенос: data.moves = [{ commit }]');
    return { payouts, commit: commit as string, until: this.time + Math.max(...payouts.map(i => e.plan.payouts[i]!.move!.hidden!.within)) };
  }
  /** Строки выплат уходят из сделки: каждая — листом дерева записей (строка, назначение, срок); выплата — «перенесена». */
  private hideLines(e: PEscrow, payouts: number[], commit: string, until: number) {
    const lines = e.lines.map((l, index) => ({ l, index })).filter(x => payouts.includes(x.l.payout) && x.l.state === 'locked');
    const leaves = lines.map(x => hex(moveLeaf(unhex(x.l.cm), unhex(commit), until)));
    for (const x of lines) { x.l.state = 'claimed'; x.l.at = this.time; }
    // строка → лист, срок, назначение: плательщик, пропустивший событие (был выключен), найдёт свой лист по строке
    const at0 = this.s.pool.size;
    lines.forEach((x, k) => { (this.s.hidden_lines ??= {})[x.l.cm] = { commit, until, pool_index: at0 + k }; });
    for (const i of payouts) e.done[i] = 'moved';
    const at = this.s.pool.size;
    this.poolAppend([], leaves, leaves.map(() => null));
    this.changeP(e, { kind: 'hidden', commit, until, lines: lines.map((x, k) => ({ index: x.index, cm: x.l.cm, leaf: leaves[k], pool_index: at + k })) });
  }

  /**
   * Скрытый перенос (ADR 0095): плательщик тратит лист дерева записей (схема moveout) — не называя ни лист, ни
   * исходную сделку. До срока — строки в сделку назначения (её условия — те, что в листе), остаток — запись себе;
   * после срока (back) — всё записью себе.
   */
  private moveOutP(tx: Tx, id: HashId) {
    const b = tx.body as { escrow?: unknown; plan?: PlanPublic; keys?: Record<string, unknown>; role?: unknown; proof?: unknown; inputs?: MoveOutInputs; openings?: unknown[]; rem_note?: unknown };
    const p = b.inputs as MoveOutInputs;
    if (typeof b.proof !== 'string' || !p || !isFieldHex(p.root) || !isFieldHex(p.nf) || !isFieldHex(p.escrow) || !isFieldHex(p.terms) || !Number.isSafeInteger(p.until) || (p.back !== 0 && p.back !== 1)
      || !Array.isArray(p.line_cm) || p.line_cm.length !== 4 || !p.line_cm.every(isFieldHex) || !Array.isArray(p.line_index) || p.line_index.length !== 4 || !p.line_index.every(x => Number.isSafeInteger(x))
      || !Number.isSafeInteger(p.total_min) || p.total_min < 0 || !isFieldHex(p.cond) || !isFieldHex(p.rem_cm) || !isNoteCipher(b.rem_note)) fail('bad_request', '{ escrow, proof, inputs, rem_note }');
    this.poolSpend([p.nf], p.root);
    if (p.back === 1) {
      if (unhex(p.escrow) !== 0n || unhex(p.terms) !== 0n || b.escrow !== undefined) fail('bad_request', 'назад — без сделки назначения');
      if (this.time < p.until) fail('conflict', 'забрать себе можно после срока переноса');
      if (p.line_index.some(x => x !== NO_LINE)) fail('bad_request', 'назад — без строк назначения');
      if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
      this.poolAppend([p.nf], [p.rem_cm], [b.rem_note as NoteCipher]);
      return;
    }
    if (typeof b.escrow !== 'string' || !HASH_ID_RE.test(b.escrow) || unhex(p.escrow) !== escrowField(b.escrow)) fail('bad_request', 'escrow: id сделки назначения, как в доказательстве');
    if (this.time >= p.until) fail('conflict', 'срок переноса прошёл: забрать себе (back)');
    const into = this.destOf(tx, b, p, t => escrowField(t) === unhex(p.terms));
    const openings = b.openings ?? [];
    if (!Array.isArray(openings) || openings.length > into.used.length || !openings.every(o => o === null || isNoteCipher(o))) fail('bad_request', 'openings: по одному на строку');
    if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
    this.poolAppend([p.nf], [p.rem_cm], [b.rem_note as NoteCipher]);
    this.intoDest(into, b.escrow as string, b, p, openings);
  }

  private claimP(tx: Tx, id: HashId) {
    const b = tx.body as { escrow?: unknown; line?: unknown; proof?: unknown; inputs?: ClaimInputs; notes?: unknown[] };
    const p = b.inputs as ClaimInputs;
    const e = typeof b.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
    if (!e) fail('not_found', 'нет такого закрытого эскроу');
    if (typeof b.proof !== 'string' || !p || !Number.isSafeInteger(p.index) || !isFieldHex(p.line_cm) || (p.mode !== 0 && p.mode !== 1) || !isFieldHex(p.src_cm)
      || !isFieldHex(p.cm_pay) || !isFieldHex(p.cm_rest) || !isFieldHex(p.escrow) || !Number.isSafeInteger(b.line)) fail('bad_request', '{ line, proof, inputs }');
    const line = e!.lines[b.line as number];
    if (!line) fail('bad_request', 'нет такой строки');
    // облагаемая выплата: таблица ставок — нынешняя сетевая, третья запись — налог казне (ADR 0099)
    const taxed = !!e!.plan.payouts[line!.payout]?.tax, t = p as ClaimInputs & { tax_cm?: unknown; cm_tax?: unknown };
    if (taxed) {
      if (t.tax_cm !== hex(taxCommitment(this.s.tax?.rates ?? []))) fail('bad_request', 'выплата облагается налогом: нужна нынешняя таблица ставок сети (/tax)');
      if (!isFieldHex(t.cm_tax)) fail('bad_request', 'cm_tax');
    } else if (t.tax_cm !== undefined || t.cm_tax !== undefined) fail('bad_request', 'выплата не облагается налогом');
    if (!Array.isArray(b.notes) || b.notes.length !== (taxed ? 3 : 2) || !b.notes.every(isNoteCipher)) fail('bad_request', taxed ? 'notes[3]' : 'notes[2]');
    if (unhex(p.escrow) !== escrowField(e!.id) || p.line_cm !== line!.cm || p.index !== line!.payout) fail('bad_request', 'доказательство о другой строке');
    if (line!.state === 'released') { if (p.mode !== 0 || p.src_cm !== line!.src_cm) fail('bad_request', 'выплата не по условиям'); }
    else if (line!.state === 'refundable') { if (p.mode !== 1) fail('bad_request', 'строка возвращается тому, кто её внёс'); }
    else fail('conflict', line!.state === 'claimed' ? 'строку уже забрали' : 'условия строки ещё не выполнены');
    if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
    this.poolAppend([], taxed ? [p.cm_pay, p.cm_rest, t.cm_tax as string] : [p.cm_pay, p.cm_rest], b.notes as NoteCipher[]);
    line!.state = 'claimed'; line!.at = this.time; line!.pay = p.mode === 0 ? p.cm_pay : null;
    this.changeP(e!, { kind: 'claimed', index: b.line as number, cm: line!.cm, pay: line!.pay });
    this.closeIfDone(e!);
  }

  private closeIfDone(e: PEscrow) {
    if (e.state !== 'locked' || !e.lines.every(l => l.state === 'claimed') || e.plan.payouts.some((_, i) => !e.done[i])) return;
    e.state = 'closed';
    const has = (ev?: string) => !!ev && e.facts.some(f => f.fact.event === ev);
    const ruling = e.facts.filter(f => f.fact.event === 'ruling' && f.fact.role === 'arbiter').at(-1);
    const forfeit = (ruling?.fact.data as { forfeit?: unknown } | null)?.forfeit;
    const settlers = new Set(e.facts.filter(f => f.fact.event === e.plan.settlement_event).map(f => f.fact.role));
    // справка о закрытии (spec 07): роли — одноразовые ключи, сумм нет; её подписывают валидаторы
    e.closure = { v: 1, chain: this.s.ledger, agreement: e.id, keys: e.keys, refunded: Object.values(e.done).every(x => x === 'refunded'),
      disputed: has(e.plan.dispute_event), ruled: !!ruling, settled_by_agreement: !!e.plan.settlement_event && settlers.size >= 2,
      forfeit: Array.isArray(forfeit) ? forfeit.filter((x): x is string => typeof x === 'string') : [], closed_at: this.time } as unknown as Json;
    this.changeP(e, { kind: 'closed', closure: e.closure });
  }

  private linesView(e: PEscrow, from: number) {
    return e.lines.slice(from).map((l, k) => ({ index: from + k, payout: l.payout, funder: l.funder, cm: l.cm, opening: l.opening, ...(l.payer_opening ? { payer_opening: l.payer_opening } : {}) }));
  }

  private mark(e: PEscrow, l: PLine, mode: 0 | 1, src = hex(0n)) {
    l.state = mode === 0 ? 'released' : 'refundable'; l.mode = mode; l.at = this.time; if (mode === 0) l.src_cm = src;
    this.changeP(e, { kind: mode === 0 ? 'released' : 'refundable', index: e.lines.indexOf(l), cm: l.cm, src_cm: l.src_cm });
  }

  /**
   * Условия закрытого эскроу: сеть только отмечает, какую строку можно забрать. Деньги забирают стороны.
   * Выплату из залогов делает одна строка: залог роли из forfeit_from (проигравшей), иначе первый внесённый;
   * остальные строки этой выплаты возвращаются внёсшим.
   */
  // ---------- группы с порогом (spec 12 §Группы, ADR 0088) ----------
  private openGroup(tx: Tx) {
    const b = tx.body as { group?: unknown; min?: unknown; max?: unknown; decide_at?: unknown; target?: unknown; currency?: unknown };
    if (typeof b.group !== 'string' || !HASH_ID_RE.test(b.group)) fail('bad_request', 'group: id');
    if (this.s.groups?.[b.group as string]) fail('conflict', 'такая группа уже есть');
    if (!Number.isSafeInteger(b.min) || !Number.isSafeInteger(b.max) || (b.min as number) < 1 || (b.max as number) < (b.min as number) || (b.max as number) > 10_000) fail('bad_request', '{ min, max }: 1 ≤ min ≤ max ≤ 10000');
    if (b.target !== undefined && (!Number.isSafeInteger(b.target) || (b.target as number) < 1 || !isAssetCode(b.currency))) fail('bad_request', '{ target, currency }: сумма ≥ 1 и код актива');
    if (!Number.isSafeInteger(b.decide_at) || (b.decide_at as number) <= this.time) fail('bad_request', 'decide_at: позже времени сети');
    (this.s.groups ??= {})[b.group as string] = { owner: tx.from, min: b.min as number, max: b.max as number, decide_at: b.decide_at as number, members: [], outcome: null, count: null, at: this.time,
      ...(b.target !== undefined ? { target: b.target as number, currency: b.currency as string, proofs: {} } : {}) };
  }
  /** Сделка в счёт группы — сейчас (не возвращена, ничего не выплачено назад). */
  private active(id: string) { const e = this.s.pescrows[id]; return !!e && !Object.values(e.done).includes('refunded'); }
  private joinGroup(tx: Tx) {
    const b = tx.body as { group?: unknown; escrow?: unknown };
    const g = typeof b.group === 'string' ? this.s.groups?.[b.group] : undefined;
    if (!g) fail('not_found', 'нет такой группы');
    if (tx.from !== g!.owner) fail('forbidden', 'в группу допускает её организатор');
    if (g!.outcome !== null || g!.decide_at <= this.time) fail('conflict', 'группа уже решена');
    const e = typeof b.escrow === 'string' ? this.s.pescrows[b.escrow] : undefined;
    if (!e) fail('not_found', 'нет такого закрытого эскроу');
    if (!planGroups(e!.plan).includes(b.group as string)) fail('bad_request', 'план сделки не ссылается на эту группу');
    if (g!.members.includes(e!.id)) fail('conflict', 'сделка уже в группе');
    if (e!.state !== 'locked' || !this.active(e!.id)) fail('conflict', 'сделка уже возвращена');
    const count = g!.members.filter(m => this.active(m)).length;
    if (count >= g!.max) fail('conflict', 'группа полная');
    // группа по сумме: в счёт идёт только сделка со скрытым условием блокировки — его сумму докажет group.sum
    if (g!.target !== undefined && !e!.lock_cond) fail('bad_request', 'в группу по сумме — только блокировка со скрытым условием');
    g!.members.push(e!.id);
    this.changeP(e!, { kind: 'joined', group: b.group as string, count: count + 1 });
  }
  /**
   * Доказательство суммы пачки группы: у перечисленных сделок группы скрытые условия блокировки — в валюте группы, и
   * сумма их наименьших сумм не меньше порога пачки floor (схема groupsum). Пачек сколько угодно, сделки в них не
   * повторяются; цель набрана, если сумма порогов пачек в силе не меньше цели. Сеть не узнаёт ни сумм взносов, ни
   * сумм пачек — только пороги. Новое доказательство пачки заменяет прежнее и снимает пачки с теми же сделками;
   * возврат сделки лишает силы её пачку.
   */
  private sumGroup(tx: Tx, id: HashId) {
    const b = tx.body as { group?: unknown; batch?: unknown; members?: unknown; inputs?: { cond?: unknown; asset?: unknown; floor?: unknown } };
    const g = typeof b.group === 'string' ? this.s.groups?.[b.group] : undefined;
    if (!g) fail('not_found', 'нет такой группы');
    if (tx.from !== g!.owner) fail('forbidden', 'сумму доказывает организатор группы');
    if (g!.target === undefined) fail('bad_request', 'группа не по сумме');
    if (g!.outcome !== null || g!.decide_at <= this.time) fail('conflict', 'группа уже решена');
    const m = b.members;
    if (!Array.isArray(m) || m.length < 1 || m.length > GROUP_N || new Set(m).size !== m.length) fail('bad_request', `members: от 1 до ${GROUP_N} разных сделок`);
    const ms = m as string[];
    if (!Number.isSafeInteger(b.batch) || (b.batch as number) < 0 || (b.batch as number) >= 1000) fail('bad_request', 'batch: номер пачки 0…999');
    const batch = String(b.batch);
    for (const x of ms) if (typeof x !== 'string' || !g!.members.includes(x) || !this.active(x)) fail('conflict', 'сделка не в счёт группы');
    const cond = b.inputs?.cond;
    if (!Array.isArray(cond) || cond.length !== GROUP_N || !ms.every((x, i) => cond[i] === this.s.pescrows[x]!.lock_cond) || cond.slice(ms.length).some(c => c !== hex(0n))) fail('bad_request', 'inputs.cond: условия сделок по порядку, остальное — ноль');
    if (b.inputs?.asset !== hex(assetField(g!.currency!))) fail('bad_request', 'inputs.asset: валюта группы');
    if (!Number.isSafeInteger(b.inputs?.floor) || (b.inputs!.floor as number) < 1 || (b.inputs!.floor as number) > g!.target!) fail('bad_request', 'inputs.floor: порог пачки от 1 до цели');
    if (!this.proofOk(id)) fail('bad_proof', 'доказательство не проходит');
    // прежние пачки с теми же сделками снимаются: сделка — не больше чем в одной пачке (организатор перестраивает пачки)
    for (const [k, x] of Object.entries(g!.proofs ?? {})) if (k !== batch && x.members.some(y => ms.includes(y))) delete g!.proofs![k];
    (g!.proofs ??= {})[batch] = { members: ms, floor: b.inputs!.floor as number };
  }

  /** В момент решения: сколько допущенных сделок в счёт группы — итог фиксируется и сообщается в каждую. */
  private decideGroups() {
    for (const [id, g] of Object.entries(this.s.groups ?? {})) {
      if (g.outcome !== null || g.decide_at > this.time) continue;
      const count = g.members.filter(m => this.active(m)).length;
      // по сумме: пороги пачек, все сделки которых ещё в счёт, в сумме не меньше цели
      const summed = g.target === undefined || Object.values(g.proofs ?? {}).filter(p => p.members.every(m => this.active(m))).reduce((s, p) => s + p.floor, 0) >= g.target;
      g.outcome = count >= g.min && summed ? 'reached' : 'failed'; g.count = count;
      for (const m of g.members) { const e = this.s.pescrows[m]; if (e) this.changeP(e, { kind: 'group', group: id, outcome: g.outcome, count }); }
    }
  }
  /** Итоги групп для этой сделки: reached — только если она допущена и в счёт; решена без неё — failed. */
  private groupsFor(e: PEscrow): GroupOutcomes {
    const out: GroupOutcomes = {};
    for (const id of planGroups(e.plan)) {
      const g = this.s.groups?.[id];
      out[id] = !g || g.outcome === null ? null : g.outcome === 'reached' && g.members.includes(e.id) ? 'reached' : 'failed';
    }
    return out;
  }

  evaluateP(e: PEscrow) {
    if (e.state !== 'locked') return;
    const now = this.time, deps = e.deposits.map(d => ({ role: d.role, amount: d.amount, ...(d.cond ? { cond: d.cond } : {}) })), groups = this.groupsFor(e);
    if (!Object.values(e.done).includes('released') && evalCond(e.plan.refund_all, e.facts, e.funded_at, now, deps, groups)) {
      e.plan.payouts.forEach((_, i) => { if (!e.done[i]) e.done[i] = 'refunded'; });
    } else {
      e.plan.payouts.forEach((po, i) => {
        if (e.done[i]) return;
        if (evalCond(po.release, e.facts, e.funded_at, now, deps, groups)) e.done[i] = 'released';
        else if (po.cancel && evalCond(po.cancel, e.facts, e.funded_at, now, deps, groups)) e.done[i] = 'cancelled';
      });
    }
    const forfeit = e.plan.forfeit_from ? forfeitedRoles(e.plan as unknown as EscrowPlan, e.facts) : [];
    e.plan.payouts.forEach((po, i) => {
      const d = e.done[i];
      if (!d) return;
      const mine = e.lines.filter(l => l.payout === i);
      const open = mine.filter(l => l.state === 'locked');
      if (!open.length) return;
      // общая выплата: получателю все строки
      if (d === 'released' && po.pool) for (const l of open) this.mark(e, l, 0);
      else if (d === 'released' && !mine.some(l => l.mode === 0)) {
        const payer = open.find(l => forfeit.includes(l.funder)) ?? open[0]!;
        this.mark(e, payer, 0, this.sourceCm(e, po.amount_from));
        for (const l of open) if (l !== payer) this.mark(e, l, 1);
      } else for (const l of open) this.mark(e, l, 1);
    });
    this.closeIfDone(e);
  }

  /** Хеш суммы из факта (amount_from): первый источник, чей факт есть; нет — 0 (выплата строки целиком). */
  private sourceCm(e: PEscrow, src?: AmountSource | AmountSource[]): string {
    for (const s of src ? (Array.isArray(src) ? src : [src]) : []) {
      const f = e.facts.filter(x => x.fact.event === s.fact && x.fact.role === s.by).at(-1);
      if (!f) continue;
      const v = (f.fact.data as Record<string, unknown> | null)?.[s.field];
      return isFieldHex(v) ? v : hex(0n);
    }
    return hex(0n);
  }

  /** Эмитент этой валюты: подтверждённый резерв или позиция в ней (гасить — у эмитента валюты, spec 12). */
  private issuesCurrency(issuer: string, c: string): boolean { return this.s.reserves[c]?.[issuer] !== undefined || this.s.issuers[c]?.[issuer] !== undefined; }

  // ---------- эскроу (spec 05) ----------
  private parties(e: Escrow): Did[] { return [...new Set(Object.values(e.agreement.offer.roles))] as Did[]; }
  private change(e: Escrow, change: EscrowChange) { this.emit({ kind: 'escrow', id: e.id, change, to: this.parties(e) }); }

  private openEscrow(from: Did, agreement: unknown) {
    const v = verifyAgreement(agreement);
    if (!v.ok) fail('bad_request', v.errors.join('; '));
    if (!v.ok) return;
    if (!v.complete) fail('bad_request', 'соглашение не заключено: подписали не все');
    const plan = (v.offer.terms as { payment?: unknown } | null)?.payment as EscrowPlan;
    const pe = planErrors(plan, v.offer);
    if (pe.length) fail('bad_request', `план оплаты: ${pe.join('; ')}`);
    if (plan.ledger !== this.s.ledger) fail('bad_request', 'план оплаты указывает другую сеть');
    if (v.offer.roles[plan.payer] !== from) fail('forbidden', 'блокирует средства плательщик по соглашению');
    if (this.s.escrows[v.id] || this.s.pescrows[v.id]) fail('conflict', 'по этому соглашению средства уже заблокированы');
    const total = planTotal(plan);
    this.move(from, null, total, plan.currency);
    const e: Escrow = { id: v.id, agreement: agreement as Agreement, plan, payer: from, locked: total, funded_at: this.time, facts: [], paid: {}, cancelled: {}, deposits: [], refunded: 0, state: 'locked', closure: null };
    this.s.escrows[v.id] = e;
    this.change(e, { kind: 'opened' });
    this.evaluate(e);
  }

  private addFact(from: Did, fact: unknown) {
    const f = fact as { agreement?: string; sig?: string };
    const e = typeof f?.agreement === 'string' ? this.s.escrows[f.agreement] : undefined;
    if (!e) fail('not_found', 'по этому соглашению средства не блокировались');
    if (!this.parties(e!).includes(from)) fail('forbidden', 'факты присылают стороны соглашения');
    const errs = verifyFact(fact, e!.agreement.offer, e!.id);
    if (errs.length) fail('bad_request', errs.join('; '));
    const ff = fact as ReceivedFact['fact'];
    if (e!.facts.some(x => x.fact.sig === ff.sig)) return;
    if (e!.state !== 'locked') fail('conflict', 'сделка закрыта');
    if (ff.event === 'ruling' && e!.facts.some(x => x.fact.event === 'ruling' && x.fact.role === ff.role)) fail('conflict', 'решение по делу уже вынесено: второе не допускается');
    if (namesAmount(e!.plan, ff) && e!.facts.some(x => x.fact.event === ff.event && x.fact.role === ff.role)) fail('conflict', 'сумма этим фактом уже названа: второй раз нельзя');
    const amt = amountFieldErrors(e!.plan, ff, v => Number.isSafeInteger(v) && (v as number) >= 0);
    if (amt.length) fail('bad_request', amt.join('; '));
    // подтверждение встречи (spec 05 cosigned): подпись другой роли её did в этой сделке, свежая по часам сети — как в закрытом
    const cosign = (ff.data as { cosign?: { role?: unknown } } | null)?.cosign;
    if (cosign !== undefined) {
      const role = typeof cosign?.role === 'string' ? cosign.role : '';
      if (role === ff.role) fail('bad_request', 'встречу подтверждает другая сторона');
      const sums = cosignedSumsErrors(e!.plan, ff);
      if (sums.length) fail('bad_request', sums.join('; '));
      const errs = meetingErrors(cosign, { key: e!.agreement.offer.roles[role] as Did | undefined, escrow: e!.id, now: this.time, since: e!.funded_at, about: (ff.data as { about?: unknown } | null)?.about, peer: ff.party });
      if (errs.length) fail('bad_request', errs.join('; '));
    }
    e!.facts.push({ fact: ff, received_at: this.time });
    this.change(e!, { kind: 'fact', fact: ff });
    this.evaluate(e!);
  }

  private deposit(from: Did, agreement: unknown, amount: unknown, role: unknown) {
    const e = typeof agreement === 'string' ? this.s.escrows[agreement] : undefined;
    if (!e) fail('not_found', 'нет такого эскроу');
    if (e!.state !== 'locked') fail('conflict', 'сделка уже закрыта');
    const roles = rolesOf(e!.agreement.offer, from);
    if (!roles.length) fail('forbidden', 'залог вносят стороны сделки');
    const r = typeof role === 'string' ? role : roles[0]!;
    if (!roles.includes(r)) fail('forbidden', 'вы не занимаете эту роль');
    const a = posInt(amount, 'amount');
    this.move(from, null, a, e!.plan.currency);
    e!.deposits.push({ role: r, party: from, amount: a, at: this.time, returned: null });
    this.change(e!, { kind: 'deposit', role: r, amount: a });
    this.evaluate(e!);
  }

  /** Выплачено по from_deposits (из залогов любых сторон). */
  private fromDepositsPaid(e: Escrow) { return e.plan.payouts.reduce((s, po, i) => s + (po.from_deposits && e.paid[i] ? e.paid[i]!.amount : 0), 0); }
  /** Свободный остаток залогов: всё внесённое минус взятое выплатами from_deposit и from_deposits. */
  private depositsFree(e: Escrow) {
    const pool = e.deposits.filter(d => !this.dedicated(e, d.role));
    const total = pool.reduce((s, d) => s + d.amount, 0);
    const roles = [...new Set(pool.map(d => d.role))];
    return Math.max(0, total - roles.reduce((s, r) => s + Math.min(this.charged(e, r), e.deposits.filter(d => d.role === r).reduce((a, d) => a + d.amount, 0)), 0) - this.fromDepositsPaid(e));
  }
  /** Роль, чей залог обеспечивает свою выплату (from_deposit: покрытие страховщика): он не идёт на from_deposits и не удерживается. */
  private dedicated(e: Escrow, role: string) { return e.plan.payouts.some(po => po.from_deposit === role); }
  private charged(e: Escrow, role: string) { return e.plan.payouts.reduce((s, po, i) => s + (po.from_deposit === role && e.paid[i] ? e.paid[i]!.amount : 0), 0); }
  private depositLeft(e: Escrow, role: string) { return Math.max(0, e.deposits.filter(d => d.role === role).reduce((s, d) => s + d.amount, 0) - this.charged(e, role)); }

  private closeOut(e: Escrow, pool: number, forfeit: string[]) {
    let left = pool;
    const taken: Record<string, number> = {};
    // выплаты from_deposits (плата арбитру и т. п.) — сначала из залогов проигравших, остаток — из залогов прочих по порядку
    let common = this.fromDepositsPaid(e);
    for (const d of e.deposits) if (forfeit.includes(d.role) && !this.dedicated(e, d.role)) {
      taken[d.role] ??= this.charged(e, d.role);
      const own = Math.min(d.amount, taken[d.role]!); taken[d.role]! -= own;
      common -= Math.min(common, d.amount - own);
    }
    for (const r of Object.keys(taken)) delete taken[r];
    for (const d of e.deposits) {
      const ded = this.dedicated(e, d.role);
      if ((forfeit.includes(d.role) && !ded) || left <= 0) { d.returned = 0; continue; }
      taken[d.role] ??= this.charged(e, d.role);
      const own = Math.min(d.amount, taken[d.role]!); taken[d.role]! -= own;
      const share = ded ? 0 : Math.min(common, d.amount - own); common -= share;
      const back = Math.min(d.amount - own - share, left);
      this.move(null, d.party, back, e.plan.currency);
      d.returned = back; left -= back;
      this.change(e, { kind: 'deposit_returned', role: d.role, amount: back });
    }
    if (left > 0) { this.move(null, e.payer, left, e.plan.currency); this.change(e, { kind: 'refund', amount: left }); }
    e.refunded = left;
  }

  private closure(e: Escrow): Json {
    const shares: Record<string, number> = {};
    e.plan.payouts.forEach((po, i) => { if (po.from_deposit !== undefined) return; if (e.paid[i]) shares[po.to] = po.cap ? Math.round(e.paid[i]!.amount * 10_000 / po.cap) : 0; else if (e.state === 'refunded') shares[po.to] = 0; });
    const has = (ev?: string) => !!ev && e.facts.some(f => f.fact.event === ev);
    const settlers = new Set(e.facts.filter(f => f.fact.event === e.plan.settlement_event).map(f => f.fact.role));
    return { chain: this.s.chain, agreement: e.id, roles: e.agreement.offer.roles, state: e.state, disputed: has(e.plan.dispute_event),
      ruled: e.facts.some(f => f.fact.event === 'ruling' && f.fact.role === 'arbiter'), settled_by_agreement: !!e.plan.settlement_event && settlers.size >= 2,
      shares, closed_at: this.time } as unknown as Json;
  }

  /** Применить условия по времени блока. Выплата окончательна. */
  evaluate(e: Escrow) {
    if (e.state !== 'locked') return;
    const now = this.time, roles = e.agreement.offer.roles, c = e.plan.currency;
    const depositsTotal = e.deposits.reduce((s, d) => s + d.amount, 0);
    if (Object.keys(e.paid).length === 0 && evalCond(e.plan.refund_all, e.facts, e.funded_at, now, e.deposits)) {
      this.closeOut(e, e.locked + depositsTotal, []);
      e.state = 'refunded'; e.closure = this.closure(e);
      this.change(e, { kind: 'closed', state: e.state });
      return;
    }
    const paidSum = () => Object.values(e.paid).reduce((s, x) => s + x.amount, 0);
    e.plan.payouts.forEach((po, i) => {
      if (e.paid[i] || e.cancelled[i] !== undefined) return;
      if (!evalCond(po.release, e.facts, e.funded_at, now, e.deposits)) {
        if (po.cancel && evalCond(po.cancel, e.facts, e.funded_at, now, e.deposits)) { e.cancelled[i] = now; this.change(e, { kind: 'cancelled', role: po.to }); }
        return;
      }
      let amount = Math.min(payoutAmount(po, e.facts), e.locked + depositsTotal - paidSum());
      if (po.from_deposit !== undefined) amount = Math.min(amount, this.depositLeft(e, po.from_deposit));
      // из залогов, а не из блокировки плательщика (spec 05 §План оплаты)
      if (po.from_deposits) amount = Math.min(amount, this.depositsFree(e));
      this.move(null, roles[po.to]!, amount, c);
      e.paid[i] = { amount, at: now };
      this.change(e, { kind: 'payout', role: po.to, to: roles[po.to]!, amount });
    });
    if (Object.keys(e.paid).length + Object.keys(e.cancelled).length === e.plan.payouts.length) {
      this.closeOut(e, e.locked + depositsTotal - paidSum(), forfeitedRoles(e.plan, e.facts));
      e.state = 'settled'; e.closure = this.closure(e);
      this.change(e, { kind: 'closed', state: e.state });
    }
  }
}

/** Группа с порогом (spec 12 §Группы). count — сколько сделок было в счёт в момент решения. */
export interface Group { owner: Did; min: number; max: number; decide_at: number; members: string[]; outcome: 'reached' | 'failed' | null; count: number | null; at: number;
  /** Группа по сумме: цель в валюте; proofs — пачки доказательств суммы (group.sum): сделки и порог пачки. */
  target?: number; currency?: string; proofs?: Record<string, { members: string[]; floor: number }> }
/** Группы, на которые ссылается открытая часть плана. */
export function planGroups(plan: PlanPublic): string[] {
  const s = new Set<string>();
  groupRefs(plan.refund_all as Cond, s);
  for (const po of plan.payouts) { groupRefs(po.release as Cond, s); if (po.cancel) groupRefs(po.cancel as Cond, s); }
  return [...s];
}

/** Ближайший срок, когда по времени может измениться какое-то эскроу. null — сроков нет. */
export function nextDeadline(s: State): number | null {
  let next: number | null = null;
  const consider = (t: number) => { if (t > s.time && (next === null || t < next)) next = t; };
  const visit = (c: Cond, e: Escrow) => {
    if ('all' in c) c.all.forEach(x => visit(x, e));
    else if ('any' in c) c.any.forEach(x => visit(x, e));
    else if ('not' in c) visit(c.not, e);
    else if ('after' in c) { const f = e.facts.find(x => x.fact.event === c.after.fact && x.fact.role === c.after.by); if (f) consider(f.received_at + c.after.ms); }
    else if ('deadline' in c) consider(e.funded_at + c.deadline.ms);
    else if ('time' in c) consider(c.time.at);
  };
  for (const g of Object.values(s.groups ?? {})) if (g.outcome === null) consider(g.decide_at);
  // голосование закрывается разовым триггером в момент срока (ADR 0100)
  for (const b of Object.values(s.ballots ?? {})) if (!b.closed) consider(b.close_at);
  for (const e of Object.values(s.escrows)) {
    if (e.state !== 'locked') continue;
    if (Object.keys(e.paid).length === 0) visit(e.plan.refund_all, e);
    e.plan.payouts.forEach((po, i) => { if (!e.paid[i] && e.cancelled[i] === undefined) { visit(po.release, e); if (po.cancel) visit(po.cancel, e); } });
  }
  for (const e of Object.values(s.pescrows)) {
    if (e.state !== 'locked') continue;
    if (!Object.values(e.done).includes('released')) visit(e.plan.refund_all, e as unknown as Escrow);
    e.plan.payouts.forEach((po, i) => { if (!e.done[i]) { visit(po.release, e as unknown as Escrow); if (po.cancel) visit(po.cancel, e as unknown as Escrow); } });
  }
  return next;
}
