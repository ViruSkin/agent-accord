# AOX — спецификация протокола

Нормативное описание протокола Agent Open Exchange. Статус: **черновик v0**, всё может
меняться.

## Соглашения

- Ключевые слова **ДОЛЖЕН**, **НЕ ДОЛЖЕН**, **СЛЕДУЕТ**, **НЕ СЛЕДУЕТ**, **МОЖЕТ**
  понимаются как MUST, MUST NOT, SHOULD, SHOULD NOT, MAY из RFC 2119.
- Термины — из глоссария `aox-project/docs/glossary.md`.
- Имена полей и типов — на английском.
- Каждый раздел заканчивается «Открытыми вопросами»; сводный список —
  [spec/open-questions.md](spec/open-questions.md).

## Разделы

| № | Раздел | Статус |
|---|---|---|
| 00 | [Обзор](spec/00-overview.md) | набросок |
| 01 | [Идентичность и ключи](spec/01-identity.md) | v0: ключи и did |
| 02 | [Записи и журнал](spec/02-records-and-journal.md) | v0 |
| 03 | [Индексаторы и поиск](spec/03-indexer.md) | v0: схемы и регистрация; поиск — набросок |
| 04 | [Переговоры и соглашение](spec/04-negotiation.md) | набросок |
| 05 | [Исполнение и расчёт](spec/05-fulfillment-and-settlement.md) | набросок |
| 06 | [Арбитраж](spec/06-arbitration.md) | отложено |
| 07 | [Репутация](spec/07-reputation.md) | набросок |
| 08 | [Профили сфер](spec/08-domain-profiles.md) | набросок |
| 09 | [Верификация и аккредитация](spec/09-verification.md) | v0 |
| 10 | [Сообщения и конверт](spec/10-envelope.md) | v0 |

- `schemas/` — машиночитаемые схемы ядра
- `spec/domains/` — профили сфер; первая — [commerce](spec/domains/commerce/README.md)
- [CHANGELOG.md](CHANGELOG.md)
