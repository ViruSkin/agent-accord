# Сфера «ремонт вещей и химчистка» — профиль repair/v0

ADR 0108. Реализация: `accord-node/examples/repair/` (мастерская), `accord-agent/examples/repair/` (заказчик), сценарии —
`accord-e2e/test/repair.test.ts`.

## Роли
- `customer` — заказчик (человек через агента), плательщик.
- `workshop` — мастерская или химчистка (узел), отвечает за вещь залогом.
- `arbiter` — обязателен, выбор — жребием из общих.

## Котировка
Запрос `{ item, work, value }`: вещь, что сделать, её ценность. Ответ: `item, work, limit` (предел цены), `inspection`
(плата за осмотр, не больше `limit`), `value`, `plan { handover_ms, return_ms, pickup_ms, claim_ms }`, арбитры,
`deal_key`, `pay_to`. Мастерская МОЖЕТ отказаться от вещи или работы.

## План оплаты
```
handed, returned = cosigned near этот факт by workshop with customer
accepted = all [returned, fact accepted by customer, not disputed]
silent   = all [returned, after returned claim_ms, not disputed]
idle     = all [handed, ready, after ready pickup_ms, not returned, not disputed]
lost     = all [handed, deadline return_ms, not returned, not ready, not disputed]
payouts:
  0 → workshop  amount_from: ruling.price | ready.price   release: any [ready и (accepted или silent), idle, ruling]
                cancel: any [lost, (accepted или silent) без ready]
  1 → customer  из залога workshop (value)  amount_from: ruling.value   release: any [lost, ruling]   cancel: any [accepted, silent, idle]
  2 → arbiter   from_deposits   release: ruling   cancel: any [accepted, silent, idle, lost]
refund_all: all [not handed, not disputed, any [deadline handover_ms, cancel by customer, cancel by workshop]]
dispute_event: disputed;  forfeit_from: ruling.forfeit
```

## Порядок
1. Заказчик блокирует `limit`. Мастерская вносит залог `value` заказчику и гарантию платы арбитру.
2. Передача: акт `{ kind: handover, item, photos, defects, at }`, факт `handed { about }` со встречей. Агент НЕ ДОЛЖЕН
   подтверждать передачу, пока залога `value` на адрес заказчика нет.
3. Смета `{ work, price, ready_by }`, `price ≤ limit`; факт `estimate { about }` — её отпечаток. Заказчик отвечает фактом
   `decided { about, ok }`. Без согласия мастерская НЕ ДОЛЖНА начинать работу.
4. Факт `ready { price }` (скрыто, открытие — заказчику): `price` сметы при `ok = true`, иначе `inspection`. Агент ДОЛЖЕН
   сверить сумму по событию и при расхождении (или без открытия) сразу подать спор.
5. Возврат: акт `{ kind: return, item, photos, defects, done, at }`, факт `returned { about }` со встречей. Заказчик
   подаёт `accepted` или молчит до `claim_ms`; вещь испорчена — `disputed`.
6. После `idle` мастерская ДОЛЖНА хранить вещь и отдать её заказчику по требованию.

Сообщения: `repair.act` — акт, ждущий подписи, и акт приёма; `repair.estimate` — смета. Отвечают только заказчику сделки.

## Факты
`handed`, `estimate`, `ready`, `returned` (мастерская), `decided`, `accepted` (заказчик), `cancel`, `disputed` (обе стороны),
`ruling { price, value }` (арбитр).

## Отложено
Поиск у индексатора, передача через курьера, предоплата за запчасти, гарантия на работу, невостребованные вещи.
