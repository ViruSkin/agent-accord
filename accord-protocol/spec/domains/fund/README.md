# Сфера «сбор средств» — профиль fund/v0

ADR 0089 (подряд после сбора — перенос строки, ADR 0094). Реализация: `accord-node/examples/fund/` (организатор), `accord-agent/examples/fund/` (участник),
реестр — `accord-verifier/examples/fund-registry`, каталог — `accord-indexer/examples/fund-indexer`,
сценарии — `accord-e2e/test/fund.test.ts`, сеть — `accord-chain/test/group.test.ts`.

## Роли
- `backer` — плательщик: один взнос — одна сделка.
- `organizer` — организация с паспортом, привязанным в сети: открывает группы.
- `executor` — только в договоре подряда: организация с паспортом, которой организатор отдал работу.

Арбитра нет.

## Каталог
Схема `fund`: `fund.organizer` — карточка; `fund.campaign` (ключ `code`) — название, цель `target`, наименьший
взнос `min_pledge`, срок отзыва `withdraw_until`, срок решения `decide_at`; у сбора с подрядом — срок выбора
исполнителя `award_until` и срок работ `finish_by`. Собранной суммы в каталоге НЕТ: её считает сеть.

## Сбор и группа
На каждый сбор организатор открывает группу сети по сумме (раздел 12 §Группы): `target`, `currency`, `decide_at`.

## Котировка
Запрос — `{ campaign: code }`. В ответе: `campaign` (код, название, цель, `min_pledge`, `withdraw_until`, `decide_at`), `group`,
`deal_key`, `pay_to`. Агент ДОЛЖЕН сверить сбор с каталогом.

## Взнос
В условиях — `pledge: { amount, salt }`. План:
```
reached = group { id, reached }      failed = group { id, failed }
payout → organizer: reached
refund_all: any[ failed, all[fact cancel by backer, not time{ at: withdraw_until }, not reached, not failed] ]
```
Участник блокирует строку организатору на `amount` со скрытым условием `{ min: amount, salt }`. Организатор по
открытию строки сверяет сумму и валюту и допускает сделку в группу. Когда допущенные взносы набирают цель, он
отправляет `group.sum` пачками до 32 взносов, порог пачки — её доля цели пропорционально сумме пачки: сеть сумм не узнаёт. Отозванный взнос из доказательства — организатор доказывает заново. Организатор
ДОЛЖЕН принимать только этот план, `amount ≥ min_pledge`.

## Исполнение
1. До `withdraw_until` участник МОЖЕТ отказаться фактом `cancel`: взнос назад. Позже отказ взнос не возвращает:
   у организатора есть окно до решения, чтобы доказать цель заново без отозванных взносов.
2. В момент решения: доказательство суммы в силе — всем выплата организатору; нет — всем назад.

## Подряд после сбора
Сбор МОЖЕТ объявить подряд: `campaign.award = { until, finish_by }` (`decide_at < until < finish_by`) — исполнителя
организатор выберет, когда набралось, и деньги пойдут прямо ему, минуя организатора. План взноса тогда:
```
payout → organizer: release all[reached, fact release by backer]      — только если участник отдал сам
                    cancel  all[reached, time{ at: until }]          — исполнителя не назвали: назад
                    move    fact award by organizer                  — перенос в договор (spec 12 §Перенос строки)
refund_all: как без подряда
```
Набралось — организатор в каждой сделке взноса отмечает `award { moves: [{ commit }], sealed }`. Перенос —
**скрытый** (spec 12 §Скрытый перенос): выплата взноса — `move: { fact: award, by: organizer, hidden: { within: move_ms } }`.
Сети видно только `commit = H(договор, terms, соль)`; `sealed` — зашифрованное ключом участника в сделке взноса
`{ executor: { did, key, pay_to, credential }, organizer_key, escrow, terms, salt }`, где `escrow = contractId(группа)`,
`contractId = hashId({ award: группа })`, `terms = hashId({ plan: contractPlan(finish_by), keys })`,
`keys = { organizer: organizer_key, executor }`. Договор — **общая сделка** сбора: взносы всех участников переносятся в
одну, первый перенос её открывает; сеть не видит, из каких взносов она собрана.
```
payout → executor (pool): accepted by organizer     — все взносы
refund_all: any[ failed by organizer, all[time{ at: finish_by }, not accepted] ]   — каждому свой
```
Агент участника ДОЛЖЕН до переноса проверить: сбор набрал цель; срок `until` не прошёл; `sealed` расшифровывается его
ключом; паспорт исполнителя — организация от доверенного реестра, адрес выплаты — его; договор — общий договор этого
сбора, хеш плана и ключей — как у него; `commit` факта — от этого договора, условий и соли. Сходится — переносит взнос
целиком; нет — не переносит и в срок переноса (`move_ms` после award) забирает взнос себе записью кошелька. Организатор
принимает работу одним фактом `accepted`; не принял к `finish_by` или отметил `failed` — каждому участнику его взнос.
