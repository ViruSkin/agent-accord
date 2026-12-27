# accord-indexer — фреймворк индексатора Accord

Индексатор — база, к которой агенты обращаются за поиском. Он хранит **копии**
публичных записей участников. Источник истины — журналы владельцев.

Это фреймворк: класс `Indexer`, служба и командная строка. Конкретные индексаторы —
в [examples/](examples/). Спецификация: `accord-protocol/spec/03-indexer.md`.

## Что умеет (шаг 1: регистрация)

- **Схемы.** Индексатор публикует свои схемы в своём журнале (`accord.schema`).
  Идентификатор схемы — id этой записи.
- **Регистрация.** Узел присылает `indexer.register`: свой адрес и паспорт с раскрытыми
  утверждениями. Индексатор проверяет паспорт по журналам доверенных аккредиторов и
  верификаторов: вид паспорта, обязательные утверждения, отзывы.
- **Забор журнала.** Индексатор сам забирает журнал узла (`accord.log.get`), проверяет
  цепочку от уже известной головы и берёт публичные записи по своим схемам.
  Неподходящие записи не берёт и сообщает об этом в квитанции.
- **Квитанция.** На каждую регистрацию и синхронизацию — подписанная квитанция
  (`indexer.receipt`): до какой записи дочитан журнал и что принято.
- **Обновления сразу.** Индексатор подписан на журнал каждого участника. Новые записи
  приходят в момент публикации, квитанция уходит участнику по подписке (`indexer.watch`).
  Подмена истории — подписка закрывается, участник исключается из поиска. Если у типа
  записи есть ключ (`key` в схеме), действует последняя запись с этим ключом.

- **Живое доверие** (`connectTrust`): индексатор подписан по WebSocket на журналы
  доверенных аккредиторов и аккредитованных ими верификаторов. Отзыв паспорта или
  аккредитации приходит сразу. Участник в тот же момент пропадает из поиска и не может
  синхронизироваться, пока не зарегистрируется с действующим паспортом. Периодических
  проверок нет.
- **Удаление по решению суда** (spec 03, ADR 0062): ордер суда из `courts` (`--courts` при `init`). Записи больше не
  выдаются и не принимаются снова, исполнение записывается в журнал индексатора (`indexer.removed`).
- **Поиск** — см. `accord-protocol/spec/03-indexer.md` §Поиск. Порядок задаёт запрос (`sort`), равенство решает id записи; ключ порядка — в каждой строке подписанного ответа, агент его пересчитывает (ADR 0025).

## Сообщения

| Тип | От кого | Ответ |
|---|---|---|
| `accord.log.get` | кто угодно | журнал индексатора (схемы, исполненные ордеры) |
| `indexer.schemas` | кто угодно | `indexer.schema_list` — записи схем |
| `indexer.register` | узел | `indexer.receipt`. Тело: `{ url, credential, disclosures }` |
| `indexer.review` | автор отзыва | копия отзыва принята (проверка справки о закрытии: подписи больше 2/3 валидаторов доверенной сети) |
| `indexer.reviews` | кто угодно | отзывы об участнике |
| `indexer.watch` (WebSocket) | зарегистрированный узел | его квитанции в момент выдачи |
| `indexer.remove` | кто угодно с ордером суда | `indexer.removed` — запись об исполнении в журнале индексатора |

## Примеры
Каждый пример — участник сферы на этом фреймворке (второй слой); сферы — `accord-project/docs/domains.md`.

- [examples/board](examples/board/board-service.ts) — площадка объявлений (ADR 0018).
- [examples/bond](examples/bond/bond-desk.ts) — залог автора площадке с жалобой через арбитра (bond/v0).
- [examples/clinic-indexer](examples/clinic-indexer/schema.json) — схема индексатора клиник: карточка клиники и услуги.
- [examples/events-indexer](examples/events-indexer/schema.json) — схема индексатора мероприятий: площадки и сеансы.
- [examples/exchange-indexer](examples/exchange-indexer/README.md) — профиль `exchange/v0` (`accord-protocol/spec/domains/exchange`, ADR 0087).
- [examples/food-indexer](examples/food-indexer/README.md) — своя схема `food`, строже общей `goods`.
- [examples/fund-indexer](examples/fund-indexer/README.md) — профиль `fund/v0` (`accord-protocol/spec/domains/fund`, ADR 0089).
- [examples/goods-indexer](examples/goods-indexer/README.md) — конкретный индексатор на фреймворке `accord-indexer`.
- [examples/gov-indexer](examples/gov-indexer/README.md) — профиль `gov/v0` (`accord-protocol/spec/domains/gov`, ADR 0039).
- [examples/jobs-indexer](examples/jobs-indexer/README.md) — профиль `hire/v0` (`accord-protocol/spec/domains/hire`, ADR 0040).
- [examples/lease-indexer](examples/lease-indexer/README.md) — профиль `lease/v0` (`accord-protocol/spec/domains/lease`, ADR 0037).
- [examples/meals-indexer](examples/meals-indexer/README.md) — профиль `food/v0` (`accord-protocol/spec/domains/food`, ADR 0038).
- [examples/media-indexer](examples/media-indexer/schema.json) — схема индексатора цифровых сервисов: сервисы с подписками и вещи (фильмы, треки).
- [examples/news](examples/news/news-service.ts) — индексатор новостей (ADR 0020).
- [examples/property-indexer](examples/property-indexer/README.md) — сфера «переход права» (ADR 0078, профиль `property/v0`).
- [examples/rental-indexer](examples/rental-indexer/README.md) — каталог арендодателей (прокаты и частники).
- [examples/search-pass](examples/search-pass/pass-desk.ts) — приём оплаты подписки на поиск через эскроу сети (профиль search-pass/v0, ADR 0055).
- [examples/stay-indexer](examples/stay-indexer/README.md) — схема `stay` гостиниц (ADR 0077): карточка хозяина и категории номеров; свободные номера — в котировке.
- [examples/stocks-indexer](examples/stocks-indexer/README.md) — схема `stocks` (ADR 0093): карточка площадки `stocks.venue` и бумаги `stocks.listing` (ISIN, название, валюта).
- [examples/taxi-indexer](examples/taxi-indexer/service.ts) — индексатор такси с живым присутствием машин по сокету (ADR 0012).
- [examples/telecom-indexer](examples/telecom-indexer/README.md) — профиль `telecom/v0` (`accord-protocol/spec/domains/telecom`, ADR 0075).
- [examples/tours-indexer](examples/tours-indexer/README.md) — профиль `tours/v0` (`accord-protocol/spec/domains/tours`, ADR 0088).
- [examples/works-indexer](examples/works-indexer/README.md) — схема `works` (ADR 0036, профиль `works/v0`): карточка исполнителя (`works.contractor`).

## Запуск
См. [examples/goods-indexer](examples/goods-indexer/README.md) и `bun run cli --help`.

## Индексатор такси
[examples/taxi-indexer](examples/taxi-indexer/taxi-indexer.ts) — без каталога: машина есть в поиске, пока держит соединение
(`taxi.presence`). Заказы пассажиров уходят свободным машинам рядом, ответы машин — пассажиру (цена в них запечатана).
Отзывы хранятся по якорю машины (VIN), поэтому новый did машины историю не обнуляет (ADR 0012).

## Индексатор проката
[examples/rental-indexer](examples/rental-indexer/README.md) — схема `rental`: арендодатели и их транспорт. Участник — организация или
человек (`require_credential` — список видов паспорта).

## Лицензия
[Apache 2.0](LICENSE): можно свободно использовать, менять и внедрять, в том числе в коммерческих и государственных
системах; лицензия включает разрешение на патенты участников.
