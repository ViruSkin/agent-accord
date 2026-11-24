# Пример: служба доставки «Пример-Доставка»

> **Оплата — сеть AOX** (`aox-chain`): закрытые кошельки и закрытое эскроу, каждая сторона видит только свою часть сделки (профиль `commerce/v1`). Ход перехода — `aox-project/docs/migration-to-chain.md`. Где ниже сказано «леджер», речь о прежнем симуляторе `aox-ledger`; эти места переписываются.

Узел на фреймворке `aox-node`. Курьеры по городу: зона обслуживания — круг 40 км,
тариф — подача плюс цена за километр, срочная доставка вдвое дороже за километр.

- [carrier.json](carrier.json) — карточка (`commerce.carrier` по схеме `goods`), сведения
  для паспорта организации, какие части адреса нужны курьеру.
- [carrier-service.ts](carrier-service.ts):
  - **котировка** по запросу `{ from, to, service? }`: `from` — точка отгрузки магазина,
    `to` — **зона** покупателя (примерная точка, не адрес). Отказ, если точка вне зоны;
  - **согласие** — только если цена и точка отгрузки совпадают с котировкой, а адрес
    запечатан для этой службы и в нём есть всё нужное. Адрес видит только перевозчик.

```bash
bun run cli init --data data/carrier --public-url http://127.0.0.1:7500
# паспорт организации — как у магазина (см. ../shop/README.md)
bun run cli schemas --data data/carrier --indexer <did>=http://127.0.0.1:7300
bun examples/carrier/publish-card.ts --data data/carrier --indexer <did>
bun run cli register --data data/carrier --indexer <did> --disclose organization,legal_name
bun examples/carrier/carrier-service.ts --data data/carrier --port 7500 --ledger <did леджера> --arbiter <did арбитра>
# исполнение: bun run cli fact <id> picked_up / delivered --data data/carrier
```
