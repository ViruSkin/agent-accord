# Сфера «сбор средств» — профиль fund/v0

ADR 0089. Реализация: `aox-node/examples/fund/` (организатор), `aox-agent/examples/fund/` (участник),
реестр — `aox-verifier/examples/fund-registry`, каталог — `aox-indexer/examples/fund-indexer`,
сценарии — `aox-e2e/test/fund.test.ts`, сеть — `aox-chain/test/group.test.ts`.

## Роли
- `backer` — плательщик: один взнос — одна сделка.
- `organizer` — организация с паспортом, привязанным в сети: открывает группы.

Арбитра нет.

## Каталог
Схема `fund`: `fund.organizer` — карточка; `fund.campaign` (ключ `code`) — название, цель `target`, наименьший
взнос `min_pledge`, срок решения `decide_at`. Собранной суммы в каталоге НЕТ: её считает сеть.

## Сбор и группа
На каждый сбор организатор открывает группу сети по сумме (раздел 12 §Группы): `target`, `currency`, `decide_at`.

## Котировка
Запрос — `{ campaign: code }`. В ответе: `campaign` (код, название, цель, `min_pledge`, `decide_at`), `group`,
`deal_key`, `pay_to`. Агент ДОЛЖЕН сверить сбор с каталогом.

## Взнос
В условиях — `pledge: { amount, salt }`. План:
```
reached = group { id, reached }      failed = group { id, failed }
payout → organizer: reached
refund_all: any[ failed, all[fact cancel by backer, not reached, not failed] ]
```
Участник блокирует строку организатору на `amount` со скрытым условием `{ min: amount, salt }`. Организатор по
открытию строки сверяет сумму и валюту и допускает сделку в группу. Когда допущенные взносы набирают цель, он
отправляет `group.sum`: сеть сумм не узнаёт. Отозванный взнос из доказательства — организатор доказывает заново. Организатор
ДОЛЖЕН принимать только этот план, `amount ≥ min_pledge`.

## Исполнение
1. До решения участник МОЖЕТ отказаться фактом `cancel`: взнос назад, из суммы вычитается.
2. В момент решения: доказательство суммы в силе — всем выплата организатору; нет — всем назад.
