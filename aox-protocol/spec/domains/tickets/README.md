# Сфера «билеты» — профиль tickets/v0 (пример: кинотеатр)

ADR 0016. Реализация: `aox-node/examples/cinema/` (организатор), `aox-agent/examples/cinema/` (зритель),
сценарии — `aox-e2e/test/cinema.test.ts`.

## Роли
`buyer`, `organizer`. Арбитра в v0 нет.

## Каталог
Схема `events` (`aox-indexer/examples/events-indexer/schema.json`):
- `event.venue` — площадка;
- `event.session` — сеанс: код, название, вид, площадка, зал, начало, цена, вид билета (`transferable` или `named`).

## Котировка
Запрос — `{ session, seats | count, holders, person }`:
- `holders` — одноразовый ключ владельца на каждый билет;
- `person` — паспорт человека с `human` и `anchor` от реестра, которому доверяет организатор.

Организатор ДОЛЖЕН считать билеты на сеанс по якорю (проданные и в резерве) и не давать больше `per_person`.

В ответе:
- места;
- цена (запечатана для покупателя и организатора);
- правила `{ transfers, per_person, settle, return_before_ms, return_fee_pct }`;
- сроки плана `{ issue_ms, start_ms }`.

## Билет
Документ у владельца (spec 09) вида `event.ticket`:
- поля: название, площадка, зал, ряд, место, начало;
- `uses: { count: 1 }`, `transfers` — по правилам;
- подписан организатором.

Передаваемый билет организатор ДОЛЖЕН зарегистрировать в сети (`document.register`) до факта `issued`.

## Факты
- `organizer`:
  - `issued`;
  - `cancelled`;
  - `return_accepted` (скрытая сумма `fee` — удержание);
  - `return_refused` (`reason`).
- `buyer`: `return`.

## План оплаты
Одна выплата организатору из блокировки покупателя:
- `on_issue`: по `issued`;
- `after_start`:
  - по сроку `start_ms`, если `issued` и нет ни `cancelled`, ни `return_accepted`;
  - при `return_accepted` — только `fee`, остальное покупателю;
  - `cancelled` — всё покупателю.

Полный возврат — если `issued` нет к сроку `issue_ms`.

## Вход
Зритель показывает код владения (`aoxhold:`, spec 09). Организатор ДОЛЖЕН:
1. проверить подпись и свежесть;
2. сверить подписавшего с владельцем по сети (у именного — с `holder` документа);
3. погасить билет (`document.use`).

Повторное погашение сеть не примет.
