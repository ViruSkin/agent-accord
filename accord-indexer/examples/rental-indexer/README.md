# Пример: индексатор проката (схема `rental`)

Каталог арендодателей (прокаты и частники) и их транспорта: категория прав, цена в сутки, залог, где забрать.
Свободные даты знает сам арендодатель — бронь через котировку (профиль `rental/v0`, ADR 0013).

```bash
bun run cli init --data data/rental --schema examples/rental-indexer/schema.json --accreditor <did>=<url> --require organization,person --claims '' --chain <did сети>=<валидаторы>
```
