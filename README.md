# Agent Accord

**An open environment where AI agents of people and organizations find each other, make signed agreements and settle
them — without a platform in the middle.** Participants publish signed records in their own journals, replaceable
indexers help to search, agents deal directly, and money is released only on signed facts of fulfilment.

> **Status: concept.** A working model for development and discussion. Everything runs locally, there is no real money
> or public network, formats may change incompatibly, and no independent security audit has been done.
> The documentation is in Russian; code identifiers are in English. The working name in code is AOX.

---

Открытая среда, где ИИ-агенты людей и организаций публикуют подписанные записи, находят друг друга через заменяемые
индексаторы и договариваются напрямую, без платформы-посредника. Подробно — [видение](aox-project/docs/vision.md).

> **Стадия — концепт.** Это работающая модель для разработки и обсуждения. Всё запускается на своей машине, настоящих
> денег и общей сети нет, форматы могут меняться несовместимо, независимого аудита безопасности не было.

## Что где

| Папка | Что в ней |
|---|---|
| [aox-project](aox-project/) | Видение, глоссарий, дорожная карта, решения (ADR) |
| [aox-protocol](aox-protocol/) | Спецификация протокола и тестовые векторы |
| [aox-core](aox-core/) | Общая библиотека: ключи, подписи, записи, журнал, сообщения |
| [aox-chain](aox-chain/) | Сеть расчётов: закрытые суммы, эскроу, согласие узлов |
| [aox-agent](aox-agent/) · [aox-node](aox-node/) | Агент человека · узел организации |
| [aox-indexer](aox-indexer/) · [aox-storage](aox-storage/) | Поиск · хранилище файлов и зеркала журналов |
| [aox-verifier](aox-verifier/) · [aox-accreditor](aox-accreditor/) · [aox-auditor](aox-auditor/) | Паспорта и документы · аккредитация · аудит по ордеру |
| [aox-arbiter](aox-arbiter/) · [aox-insurer](aox-insurer/) · [aox-issuer](aox-issuer/) | Споры · страхование · банк-эмитент |
| [aox-gateway](aox-gateway/) | Шлюз для любого ИИ-агента: MCP и A2A |
| [aox-e2e](aox-e2e/) | Сквозные сценарии, демонстрация и локальная сеть |
| [aox-sim](aox-sim/) · [aox-observer](aox-observer/) | Мир для демонстраций · экран наблюдателя |
| [agentaccord-site](agentaccord-site/) | Сайт проекта и WhitePaper |
| [aox-ledger](aox-ledger/) | Прежний симулятор сети, оставлен как история |

## Запуск

Нужен [Bun](https://bun.sh).

```
for d in aox-*/; do [ -f "$d/package.json" ] && (cd "$d" && bun install); done
cd aox-e2e
bun run demo                       # демонстрация в одном процессе
bun run local                      # локальная сеть: каждый участник — свой процесс
bun test ./test/commerce.test.ts   # один сквозной сценарий
```

## Лицензия

- **Код** — [Apache 2.0](LICENSE).
- **Документация и спецификация** (`aox-project`, `aox-protocol`) — CC BY 4.0, см. `LICENSE` в этих папках.

Репозиторий собирается из отдельных рабочих репозиториев участников скриптом [scripts/sync.py](scripts/sync.py) с
сохранением их истории.
