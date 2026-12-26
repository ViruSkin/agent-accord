# Пример: аккредитор в роли государства

Аккредитует и верификаторов, и арбитров. Каждую заявку рассматривает оператор:
`bun run cli applications`, `approve <id>`, `reject <id> --reason …`.

Правило в момент заявки: если верификатор не указал контакт для претензий (`contact`), заявка
отклоняется сразу. Депозит арбитра проверяет фреймворк: `cli arbiters --chain … --chain-id … --min-stake …`.

```
bun examples/state/service.ts --data data/state --port 7100
```
