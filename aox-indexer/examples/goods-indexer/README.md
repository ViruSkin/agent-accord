# Пример: индексатор товаров

Конкретный индексатор на фреймворке `aox-indexer`: принимает магазины с паспортом
организации и их каталоги по схеме [schema.json](schema.json).

Схема описывает карточку магазина, точки (склады, магазины, пункты выдачи), позиции
каталога с вариантами и карточки служб доставки (зона обслуживания и тарифы). В ней есть штучные, фасованные и весовые товары, наличие по
точкам и ограничения доставки. Это **пример**, а не стандарт: другой индексатор
опубликует свою схему.

```bash
bun run cli init --data data/goods --schema examples/goods-indexer/schema.json \
  --accreditor <did аккредитора>=http://127.0.0.1:7100 --claims organization,legal_name
bun run cli serve --data data/goods --port 7300
bun run cli participants --data data/goods
bun run cli records <did магазина> --data data/goods
```
