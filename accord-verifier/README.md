# accord-verifier — фреймворк верификатора Accord

Фреймворк, на котором строится любой верификатор: приём заявок, выдача паспортов с выборочным раскрытием, журнал отзывов, аккредитация у аккредитора. **Как проверять** и **какие утверждения выводить** — правила конкретного верификатора (`VerifierPolicy`): `kinds`, `check` (решение в момент заявки: выдать, отказать или оставить оператору), `derive` (производные утверждения).

Верификатор проверяет человека (за агентом) или организацию (за узлом) и выдаёт **паспорт**.
Сам он должен быть аккредитован у аккредитора (`accord-accreditor`).

Спецификация: `accord-protocol/spec/09-verification.md`. Общий код — `accord-core`.

## Примеры
- `examples/notary` — «нотариус»: решает оператор; по дате рождения выводит `age_over_18` / `age_over_21`.
- `examples/registry` — организации по реестру: паспорт или отказ в момент заявки, без оператора.

`src/cli.ts` — общая командная строка оператора (заявки, одобрение, отзыв) для любого верификатора; `serve` в ней — с правилами по умолчанию (решает оператор, утверждения как сообщены).
- [examples/device-maker](examples/device-maker/policy.ts) — производитель устройств как верификатор (паспорт устройства, kind: device).
- [examples/food-registry](examples/food-registry/policy.ts) — реестр для еды с доставкой (ADR 0038).
- [examples/fund-registry](examples/fund-registry/policy.ts) — реестр для сферы «сбор средств» (ADR 0089).
- [examples/fx-registry](examples/fx-registry/policy.ts) — реестр для сферы «обмен валют» (ADR 0087).
- [examples/gov-registry](examples/gov-registry/policy.ts) — государственный реестр (ADR 0039).
- [examples/health-registry](examples/health-registry/service.ts) — служба реестра медицинских лицензий: заявки решаются сразу по правилам примера.
- [examples/hire-registry](examples/hire-registry/policy.ts) — реестр для найма (ADR 0040).
- [examples/id-registry](examples/id-registry/policy.ts) — реестр удостоверений личности.
- [examples/lease-registry](examples/lease-registry/policy.ts) — реестр для аренды жилья (ADR 0037).
- [examples/property-registry](examples/property-registry/policy.ts) — реестр для сферы «переход права» (ADR 0078).
- [examples/stay-registry](examples/stay-registry/policy.ts) — реестр для сферы «гостиницы» (ADR 0077).
- [examples/stocks-registry](examples/stocks-registry/policy.ts) — реестр для сферы «ценные бумаги» (ADR 0093).
- [examples/telecom-registry](examples/telecom-registry/policy.ts) — реестр для сферы «связь» (ADR 0075).
- [examples/tours-registry](examples/tours-registry/policy.ts) — реестр для сферы «групповые туры» (ADR 0088).
- [examples/works-registry](examples/works-registry/policy.ts) — реестр мастеров и исполнителей работ (ADR 0036).

## Приватность

- Паспорт выдаётся владельцу на руки. В публичный журнал он **не** попадает.
- Публичен только **журнал отзывов**: номер паспорта и причина.
- После выдачи верификатор не хранит значения утверждений: во внутреннем учёте
  только имена утверждений, сроки и владелец.
- Отметку вида (`human` / `organization`) ставит фреймворк. Другие производные утверждения
  задают правила верификатора (`derive`): например, «нотариус» по дате рождения выводит
  `age_over_18` и `age_over_21`, и тогда дату рождения можно не показывать.
- В паспорт добавляются пустышки, чтобы по числу хешей не понять, сколько в нём
  утверждений.
- **Пачка копий** (`verifier.copies`, ADR 0065): владелец берёт копии паспорта на одноразовые ключи и показывает
  каждому проверяющему свою, поэтому предъявления не связать. Утверждения приносит сам владелец, а верификатор
  сверяет их с хешами. Отзыв паспорта отзывает и копии.

## Сообщения

| Тип | От кого | Ответ |
|---|---|---|
| `accord.log.get` | кто угодно | журнал отзывов |
| `verifier.apply` | агент или узел | `verifier.application` — `{ id, status }`. Тело: `{ kind, claims, audience? }` |
| `verifier.user_credential` | владелец паспорта | `verifier.user_credential.issued` — удостоверение человека на ключ его устройства для мандатов AP2 (ADR 0069). Тело: `{ credential, device }` |
| `verifier.copies` | владелец паспорта | `verifier.copies.issued` — копии паспорта на одноразовые ключи (ADR 0065). Тело: `{ credential, disclosures, keys }` |
| `verifier.watch` (WebSocket) | тот же заявитель | текущее состояние, затем решение — с `credential` и `disclosures` — в момент одобрения |

Адресный паспорт: в заявке указывается `audience` (did получателя). Срок по умолчанию —
1 день, максимум 7.

## Запуск

```bash
bun install
bun run cli init
bun run cli apply-accreditation --accreditor <did> --url http://127.0.0.1:7100 --name "Центр №1"
bun run cli accreditation-wait     # решение аккредитора придёт само
bun run cli serve --port 7200
bun run cli applications
bun run cli show <id>        # что заявитель сообщил о себе
bun run cli approve <id>
bun run cli revoke <id-паспорта> --reason key_compromised
bun test
```

## Ограничения концепта
- «Проверка» — оператор смотрит, что заявитель сообщил о себе, и одобряет. Настоящих
  документов нет.
- Утверждения передаются по HTTP без шифрования. Шифрование — позже (раздел 10).
- Пачки паспортов на несколько did пока нет. Агент может подать несколько заявок.
- Плата за паспорт не предусмотрена.

## Такси
[examples/taxi-registry](examples/taxi-registry/policy.ts) — реестр такси (водители и машины, вид паспорта `vehicle`) и медпункт
(короткий паспорт на смену). Якорь репутации получает у аккредитора вслепую: номера документа не видит ни аккредитор, ни паспорт (ADR 0012, 0067).

## Аренда
[examples/rental-registry](examples/rental-registry/policy.ts) — реестр транспорта и водителей: категории прав (A, B), паспорт
единицы транспорта с владельцем (`keeper`), прокаты (организации) и частники (люди). Якорь — у аккредитора (ADR 0013).

## Лицензия
[Apache 2.0](LICENSE): можно свободно использовать, менять и внедрять, в том числе в коммерческих и государственных
системах; лицензия включает разрешение на патенты участников.
