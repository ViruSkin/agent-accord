# Сфера «кредит под залог» — профиль credit/v0

ADR 0101. Реализация: `accord-node/examples/lender/` (кредитор), `accord-agent/examples/credit/` (заёмщик),
сценарии — `accord-e2e/test/credit.test.ts`.

## Роли
- `borrower` — плательщик: блокирует залог, вносит взносы.
- `lender` — организация с утверждением `lender_license`: вносит сумму кредита залогом.

Арбитра нет: выдачу, погашение и взыскание залога решает сеть по плану.

## Котировка
Запрос — `{ amount, currency, installments }`. В ответе:
- `principal` — сумма кредита, `collateral` — залог, `rate_bp` — ставка за весь срок;
- `schedule: { installments, period_ms, grace_ms, fund_ms }` — взносы по порядку (сумма с процентами поровну,
  остаток — в последний), период между сроками, отсрочка после срока, срок внесения суммы кредита;
- `salts: { principal, installments[] }` — соли скрытых условий;
- `credential` — паспорт кредитора с `legal_name`, `organization`, `lender_license`;
- `deal_key`, `pay_to`.

Агент заёмщика ДОЛЖЕН проверить паспорт и `lender_license`, что сумма и число взносов — те, что просили, что
взносы сходятся со ставкой и что `fund_ms` меньше периода. Потолки суммы возврата и залога задаёт человек.

## План оплаты
```
c_P   = H([principal, asset, salts.principal], COND);  c_k = H([installments[k], asset, salts.installments[k]], COND)
funded  = deposited { by: lender, min: 1, commit: c_P }
paid(k) = deposited { by: borrower, min: 1, commit: c_k }
missed  = any_k all: [ deadline (k+1)·period_ms + grace_ms, not paid(k) ]
payouts:
  0 → lender    (строка заёмщика — залог)        release: all [funded, missed]   cancel: all_k paid(k)
  1 → borrower  (from_deposit lender — кредит)   release: funded
  2+k → lender  (from_deposit borrower — взнос)  release: paid(k)                cancel: all [missed, not paid(k)]
refund_all: all: [ deadline fund_ms, not funded ]
```
Сроки — от блокировки залога. Ни сумм, ни валют в плане нет.

## Порядок
1. Заёмщик блокирует залог (выплата 0).
2. Кредитор ДОЛЖЕН сверить открытие залога (валюта и сумма не меньше `collateral`) и только тогда внести сумму
   кредита — выплату 1 заёмщику с доказательством условия `c_P`. Сеть сразу отмечает её к выплате.
3. Перед каждым сроком агент заёмщика вносит взнос k (выплата 2+k, условие `c_k`) разовым триггером — не опросом;
   сеть сразу отмечает его к выплате кредитору.
4. Все взносы внесены — залог возвращается заёмщику. Взнос не внесён к сроку с отсрочкой — залог кредитору,
   невнесённые взносы больше не нужны. Сумму кредита не внесли к `fund_ms` — залог назад.

## Факты
Нет.

## Отложено
Досрочное погашение, залог в другом активе (бумаги, другая валюта), рассрочка в магазине (сумма кредита — продавцу),
кредит без залога (по репутации), частичное взыскание.
