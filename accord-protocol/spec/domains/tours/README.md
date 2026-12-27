# Сфера «групповые туры» — профиль tours/v0

ADR 0088. Реализация: `accord-node/examples/tours/` (гид), `accord-agent/examples/tours/` (турист),
реестр — `accord-verifier/examples/tours-registry`, каталог — `accord-indexer/examples/tours-indexer`,
сценарии — `accord-e2e/test/tours.test.ts`, сеть — `accord-chain/test/group.test.ts`.

## Роли
- `tourist` — плательщик: одно место — одна сделка.
- `guide` — организация (гид, турбюро) с паспортом, привязанным в сети: открывает группы.

Арбитра в v0 нет.

## Каталог
Схема `tours`:
- `tour.guide` — карточка гида;
- `tour.trip` (ключ `code`) — название, место сбора `place`, начало `starts_at`, `duration_min`, цена места,
  пороги `min`, `max`.

Занятых мест в каталоге НЕТ: их считает сеть.

## Тур и группа
На каждый тур гид открывает группу сети (`group.open`, раздел 12 §Группы) с `min`, `max` и `decide_at` — до
начала тура.

## Котировка
Запрос — `{ trip: code }`. В ответе: `trip` (код, название, место, `starts_at`, `ends_at`, `decide_at`, цена,
`min`, `max`), `group`, `hold`, `deal_key`, `pay_to`. Гид НЕ ДОЛЖЕН котировать, если группа решена или мест
(допущенные плюс удержанные котировки) уже `max`. Агент ДОЛЖЕН сверить тур с каталогом и порядок сроков
`now < decide_at ≤ starts_at < ends_at`.

## План
```
reached = group { id, reached }      failed = group { id, failed }
met     = cosigned { checked_in, by: guide, with: tourist, near: true }
payout → guide: all[reached, met]
refund_all: any[ failed,
                 all[fact cancelled by guide, not met],
                 all[fact cancel by tourist, not reached, not failed],
                 all[time at ends_at, not met] ]
```
Гид ДОЛЖЕН принимать только этот план (с группой и `ends_at` своей котировки).

## Исполнение
1. Турист блокирует строку гиду на цену места.
2. Гид по открытию строки проверяет сумму и валюту и допускает сделку в группу (`group.join`). Неверная
   оплата не допускается — в момент решения такой сделке всё назад.
3. До решения турист МОЖЕТ отказаться фактом `cancel`: всё назад, место свободно.
4. В момент решения сеть фиксирует итог: `failed` — всем назад; `reached` — тур состоится.
5. На месте сбора гид и турист встречаются по ближнему каналу, гид пишет `checked_in` с подтверждением — оплата
   гиду. Кто не пришёл до `ends_at` — тому назад.
6. Гид МОЖЕТ отменить тур фактом `cancelled` в каждой сделке: назад всем, кто ещё не встретился.

## Отложено
Неустойка за неявку, частичный возврат при поздней отмене, ограничения возраста и снаряжения, переход в другую группу.
