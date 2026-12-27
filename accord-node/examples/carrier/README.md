# Пример: служба доставки «Пример-Доставка»

Узел на фреймворке `accord-node`. Курьеры по городу: зона обслуживания — круг 40 км,
тариф — подача плюс цена за километр, срочная доставка вдвое дороже за километр.

- [carrier.json](carrier.json) — карточка (`commerce.carrier` по схеме `goods`), сведения
  для паспорта организации, какие части адреса нужны курьеру.
- [carrier-service.ts](carrier-service.ts):
  - **котировка** по запросу `{ from, to, service? }`: `from` — точка отгрузки магазина,
    `to` — **зона** покупателя (примерная точка, не адрес). Отказ, если точка вне зоны.
    Цена запечатана для покупателя и самой службы; открыты ключ сделки и адрес для выплат;
  - **согласие** — только если план оплаты по профилю `commerce/v1`, цена и точка отгрузки
    совпадают с котировкой, а адрес запечатан для этой службы и в нём есть всё нужное.
    Адрес видит только перевозчик, сумму заказа — нет;
  - **перед тем как забрать** служба проверяет открытие своей строки в эскроу; при арбитре
    вносит залог-гарантию в размере его платы.

```bash
bun run cli init --data data/carrier --public-url http://127.0.0.1:7500
# паспорт организации — как у магазина (см. ../shop/README.md)
bun run cli schemas --data data/carrier --indexer <did>=http://127.0.0.1:7300
bun examples/carrier/publish-card.ts --data data/carrier --indexer <did>
bun run cli register --data data/carrier --indexer <did> --disclose organization,legal_name
bun run cli chain --data data/carrier --url http://127.0.0.1:7600 --id accord-local
bun examples/carrier/carrier-service.ts --data data/carrier --port 7500 \
  --chain <did сети>=http://127.0.0.1:7600 --chain-id accord-local --accreditor <did>=http://127.0.0.1:7100
# исполнение: bun run cli fact <id> picked_up --data data/carrier
# передача из рук в руки — встреча с телефоном покупателя по ближнему каналу (Node.meet, ADR 0026) с устройства
# курьера у двери: без неё выплата по сроку не наступит; из командной строки её нет
```
