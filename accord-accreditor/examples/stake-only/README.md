# Пример: аккредитация арбитров по депозиту

Оператора нет. Арбитр блокирует депозит в нашу пользу. Фреймворк видит депозит в сети Accord (`stake.lock`) и проверяет
минимальную сумму, и если всё в порядке, арбитр аккредитуется сразу на 90 дней.

Ответственность арбитра — сам депозит: за предвзятость аккредитация отзывается, а депозит
изымается (`cli revoke <did> --reason … --slash`). Верификаторов этот аккредитор не принимает.

```
bun run cli init --data data/stake-only
bun run cli arbiters --data data/stake-only --chain <did сети>=<url узла> --chain-id accord-local --min-stake 500000
bun examples/stake-only/service.ts --data data/stake-only --port 7101
```
