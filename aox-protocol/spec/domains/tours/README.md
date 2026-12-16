# Сфера «групповые туры» — профиль tours/v0

ADR 0088. Реализация: `aox-node/examples/tours/` (гид), `aox-agent/examples/tours/` (турист),
реестр — `aox-verifier/examples/tours-registry`, каталог — `aox-indexer/examples/tours-indexer`,
сценарии — `aox-e2e/test/tours.test.ts`, сеть — `aox-chain/test/group.test.ts`.

## Роли
- `tourist` — плательщик: одно место — одна сделка.
- `guide` — организация (гид, турбюро) с паспортом, привязанным в сети: открывает группы.

Арбитра в v0 нет.

## Каталог
Схема `tours`:
- `tour.guide` — карточка гида;
- `tour.trip` (ключ `code`) — название, место сбора `place`, начало `starts_at`, `duration_min`, цена места,
  неустойка за неявку `no_show` (часть цены, может отсутствовать),
  пороги `min`, `max`.

Занятых мест в каталоге НЕТ: их считает сеть.

## Тур и группа
На каждый тур гид открывает группу сети (`group.open`, раздел 12 §Группы) с `min`, `max` и `decide_at` — до
начала тура.

## Котировка
Запрос — `{ trip: code }`. В ответе: `trip` (код, название, место, `starts_at`, `ends_at`, `decide_at`, цена,
`no_show` — сумма неустойки, `0 ≤ no_show < цены`, `min`, `max`), `group`, `hold`, `deal_key`, `pay_to`. Гид НЕ ДОЛЖЕН котировать, если группа решена или мест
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
С неустойкой (`no_show > 0`) — две строки: цена без неустойки и неустойка.
```
end = time { at: ends_at }
quit = fact cancel by tourist
payout 0 → guide (цена − no_show): release all[reached, met];  cancel all[any[end, quit], not met]
payout 1 → guide (no_show):        release all[reached, any[met, end, quit]]
refund_all: any[ failed, all[fact cancelled by guide, not met], all[fact cancel by tourist, not reached, not failed] ]
```
Не пришёл — к концу тура неустойка гиду, остальное назад. Отказался после решения, до встречи — то же сразу.
Без неустойки поздний отказ до встречи возвращает всё: в `refund_all` вместо `all[end, not met]` — `all[any[end, quit], not met]`. Гид отменил до встречи — назад всё: `refund_all` действует,
пока ничего не выплачено.

Гид ДОЛЖЕН принимать только этот план (с группой, `ends_at` и неустойкой своей котировки). Агент ДОЛЖЕН сверить
неустойку с каталогом.

## Исполнение
1. Турист блокирует строку гиду на цену места.
2. Гид по открытию строк проверяет суммы и валюту (каждая строка — как в котировке) и допускает сделку в группу (`group.join`). Неверная
   оплата не допускается — в момент решения такой сделке всё назад.
3. Турист МОЖЕТ отказаться фактом `cancel`: до решения — всё назад, место свободно; после решения, до встречи —
   неустойка гиду, остальное назад сразу (место в группе не освобождается: итог уже зафиксирован).
4. В момент решения сеть фиксирует итог: `failed` — всем назад; `reached` — тур состоится.
5. На месте сбора гид и турист встречаются по ближнему каналу, гид пишет `checked_in` с подтверждением — оплата
   гиду. Кто не пришёл до `ends_at` — тому назад (за вычетом неустойки, если она есть).
6. Гид МОЖЕТ отменить тур фактом `cancelled` в каждой сделке: назад всем, кто ещё не встретился.

## Отложено
Ограничения возраста и снаряжения, переход в другую группу.
