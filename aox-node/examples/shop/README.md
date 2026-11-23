# Пример: магазин «Пример-Хозтовары»

Конкретный узел на фреймворке `aox-node`. Магазин товаров для дома: две точки (магазин и
склад) и каталог, в котором есть все виды товаров:

| Позиция | Как продаётся | Варианты |
|---|---|---|
| Лампа E27 | штучно | цветовая температура |
| Краска | фасованная, мл | объём 0,9 и 2,5 л |
| Саморезы | на вес, г, допуск 5% | покрытие |
| Шланг | штучно | длина |

Данные — в [shop.json](shop.json): карточка, точки, каталог и сведения об организации
для паспорта. Цены — в копейках (только целые числа).

## Как поднять (всё локально)

Нужны запущенные `aox-accreditor`, `aox-verifier` (аккредитованный) и `aox-indexer` с
примером `goods-indexer`. Команды — из папки `aox-node`:

```bash
bun run cli init --data data/shop --public-url http://127.0.0.1:7400
bun run cli serve --data data/shop --port 7400            # в отдельном терминале

# паспорт организации
jq .organization_claims examples/shop/shop.json > /tmp/claims.json
bun run cli credential-apply --data data/shop --verifier <did>=http://127.0.0.1:7200 --claims /tmp/claims.json
bun run cli credential-wait --data data/shop     # паспорт придёт сам, когда оператор верификатора одобрит

# схема и каталог
bun run cli schemas --data data/shop --indexer <did>=http://127.0.0.1:7300
bun examples/shop/publish-catalog.ts --data data/shop --indexer <did>

# регистрация (индексатор проверит паспорт и заберёт журнал)
bun run cli register --data data/shop --indexer <did> --disclose organization,legal_name

# после изменений в shop.json — только опубликовать: индексатор подписан на журнал
# магазина и получает изменения сразу, квитанция приходит сама
bun examples/shop/publish-catalog.ts --data data/shop --indexer <did>
```

## Сделки — [shop-service.ts](shop-service.ts)

Поведение магазина в сделках (профиль `commerce/v0`):
- **котировка** по запросу `{ items: [{ product_code, sku, quantity }], ship_from? }`. Цены
  берутся из собственного журнала магазина. Для весового товара `quantity` — в граммах, а
  `max_total` учитывает допуск. Точка отгрузки — первая, где хватает всего с учётом
  резервов. **Резерв** держится до срока котировки (10 минут);
- **согласие** — только если товары, суммы и точка отгрузки совпадают с котировкой и в
  соглашении есть перевозчик;
- **арбитр** — только из списка доверенных (`--arbiter`);
- **оплата** — только через доверенный леджер (`--ledger <did>`) и ровно по плану профиля
  `commerce/v0` с суммой из котировки;
- после заключения проданное вычитается из доступного остатка (в памяти примера);
- исполнение — командами узла: `bun run cli fact <id> picked --payload '{"amount": …}'`,
  затем `fact <id> handed_over`. Собирать стоит после события «оплата заблокирована» — оно приходит магазину само.

```bash
bun examples/shop/shop-service.ts --data data/shop --port 7400 --ledger <did леджера> --arbiter <did арбитра>
```
