# Сфера «парковка» — профиль parking/v0

ADR 0109. Реализация: `accord-node/examples/parking/` (парковка), `accord-agent/examples/parking/` (водитель), сценарии —
`accord-e2e/test/parking.test.ts`.

## Роли
- `driver` — водитель (человек через агента), плательщик.
- `parking` — парковка (узел).
- `arbiter` — обязателен, выбор — жребием из общих.

## Тариф и счёт
`tariff = { currency, free_ms, step_ms, per_step, day_ms, day_max }`.
```
fee(ms) = 0                                                                если ms ≤ free_ms
        = days · day_max + min(day_max, ceil(rest / step_ms) · per_step)   иначе; days = floor(ms / day_ms), rest = остаток
cap     = fee(max_ms)
```

## Котировка
Запрос `{ lot }`. Ответ: `lot, tariff, plan { hold_ms, max_ms, claim_ms }, cap`, арбитры, `deal_key`, `pay_to`. Агент
ДОЛЖЕН сам посчитать `cap`. Тариф котировки действует до конца стоянки.

## План оплаты
```
entered, left = cosigned near этот факт by parking with driver
calm     = all [entered, left, not disputed]
silent   = all [entered, after fact left claim_ms, not disputed]
overstay = all [entered, deadline hold_ms + max_ms, not fact left, not disputed]
payouts:
  0 → parking  (cap)  amount_from: ruling.fee | left.fee   release: any [calm, silent, overstay, ruling]
  1 → arbiter  from_deposits   release: ruling   cancel: any [calm, silent, overstay]
refund_all: all [not entered, not disputed, any [deadline hold_ms, cancel by driver]]
dispute_event: disputed;  forfeit_from: ruling.forfeit
```

## Порядок
1. Водитель блокирует `cap`; парковка держит место и вносит гарантию платы арбитру.
2. Въезд: отметка `{ kind: entry, lot, at }`, факт `entered { about, act }` со встречей.
3. Выезд: отметка `{ kind: exit, lot, at, since, fee, sum }`, `sum` — открытие хеша суммы; факт `left { about, act, fee }`,
   где `about` покрывает отметку и хеш суммы (spec 05, ADR 0107).
4. Устройство водителя подтверждает отметку, только если: `at` — в пределах минуты от своих часов, `since` — время
   подтверждённого им въезда, `fee` — по тарифу, `sum` открывается этой суммой.
5. Без подтверждения выезда парковка пишет `left` без встречи; агент сверяет счёт и при расхождении подаёт спор.
6. До конца разрешённого срока агент предупреждает человека разовым триггером.

Сообщение `parking.mark` — отметка, ждущая подтверждения; отвечают только водителю сделки.

## Факты
`entered`, `left` (парковка), `cancel` (водитель), `disputed` (обе стороны), `ruling { fee }` (арбитр).

## Отложено
Поиск у индексатора, отметка без интернета, абонемент, стоянка дольше `max_ms`, повреждение машины.
