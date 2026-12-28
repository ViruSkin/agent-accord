# accord-agent — фреймворк агента человека Accord

Агент — ИИ, который представляет человека. Этот репозиторий — **фреймворк**: всё, что
агенту нужно для работы с сетью Accord. «Мозг» (ИИ, который понимает просьбу человека,
составляет запросы и выбирает) подключается поверх него. Примеры — в
[examples/](examples/README.md).

## Что умеет (шаг 2: поиск)

- **Паспорт человека** у верификатора: заявка (`verifier.apply`), паспорт приходит сам по
  подписке (`verifier.watch`).
- **Индексаторы:** добавление, получение и проверка их схем.
- **Шаблон запроса**: схема указывается по имени. Агент подставляет id схемы у каждого
  индексатора и проверяет запрос по схеме до отправки.
- **Поиск с проверкой ответа** (`indexer.search`). Агент не верит индексатору на слово:
  - подпись индексатора и то, что ответ именно на этот запрос;
  - подпись каждой записи магазина;
  - каждая запись **действительно подходит** под запрос, включая варианты;
  - автор действительно в зоне поиска, по его же подписанным точкам.

  Если индексатор подсунул лишнее, ответ отклоняется.
- **Все страницы** выдачи и **поиск сразу у всех индексаторов** с объединением результатов.
- **Сравнение индексаторов** с одной схемой: что один показал, а другой нет. Это сигнал о
  неполноте или устаревших копиях.
- **Доказательства:** подписанные ответы индексаторов сохраняются в `data/evidence/`.

## Свой список узлов (без индексатора)
Магазин или доставку, которых человек знает сам, агент держит в **своём списке узлов** (ADR 0011):
- `agent.setBankAccount({ did, url })` — счёт человека у банка-эмитента (ADR 0102): чего не хватает в кошельке для
  любой блокировки или залога, банк выпускает со счёта в момент операции; `agent.cashOut(amount, currency)` — вывести
  на счёт (`accord-issuer`);
- `agent.addAccreditor(did, url)` — доверенные аккредиторы человека: по ним агент проверяет паспорта;
- `agent.nodes.add(url)` — паспорт организации по запросу (`accord.credential.request`), схемы
  (`accord.schemas.get`), журнал целиком; дальше — подписка на журнал узла;
- агент подписан и на журналы аккредиторов и их верификаторов: при отзыве паспорта узел выпадает
  сразу (`nodes.onDropped`), новые записи узла приходят сами (`nodes.onChange`);
- `searchEverywhere` ищет и по своему списку — тем же сопоставлением, которым проверяются ответы
  индексаторов. Покупка с доставкой целиком возможна без единого индексатора.

## Аренда
[examples/rental](examples/rental/rent.ts) — аренда байка или машины (профиль `rental/v0`, ADR 0013): котировка с проверкой паспорта
транспорта, арбитр по жребию, бронь с залогом, подпись актов встречей по ближнему каналу под проверенный акт (агент сам пересчитывает плату и доплату), спор.

## Такси
[examples/taxi](examples/taxi/ride.ts) — поездка (профиль `taxi/v0`, ADR 0012): заказ индексатору такси, ответы машин потоком,
проверка паспорта машины и смены водителя, бронь с залогом неявки, посадка по ближнему каналу, репутация машины по якорю.
[examples/taxi/driver.ts](examples/taxi/driver.ts) — водитель: допуск у реестра такси, медосмотр, подписанная смена на машину.

## Сделки (шаг 3)

- **Котировки** напрямую у узлов (`node.quote.request`): проверяется, что котировка от
  этого узла и выдана нам. Чувствительное в котировке запечатано для агента и узла.
- **Соглашение** (`agent.deals.propose`): агент составляет предложение с ролями,
  условиями и котировками, рассылает сторонам и собирает согласия. Если согласились все —
  сообщает о заключении, если кто-то отказал — соглашения нет.
- **Каждой стороне — её часть** (`seal` из `accord-core`): части условий шифруются только для
  тех ролей, кому они нужны. Например, товары — для магазина, цена доставки и адрес — для
  перевозчика, а сумму заказа перевозчик не видит.
- **Сеть Accord** (`agent.connectChain`, `Party` из `accord-chain`): закрытый кошелёк человека и
  одноразовый ключ на каждую сделку (`agent.dealKey`, `agent.payTo`). По операциям в сети
  нельзя понять, кто покупатель, кому и сколько он заплатил.
- **Оплата и исполнение:**
  - `deals.fund(id, lines)` — заблокировать оплату в закрытом эскроу; открытия строк уходят
    получателям в той же операции;
  - `deals.fact(id, 'received')` — подтвердить получение (или `disputed`);
  - `deals.deposit(id, lines, role)` — залог, например при споре.
- **Изменения приходят сами** (`deals.watch`, в командной строке — `watch`): факты
  магазина и курьера («передано», «доставлено»), строки «к выплате» и «к возврату» — в
  момент блока. Возврат агент забирает в кошелёк сам. Покупатель сразу видит, что пошёл
  срок на подтверждение.
- Пример полной покупки с оплатой — [examples/commerce/buy.ts](examples/commerce/buy.ts).

## Доверенность (ADR 0096)
Сделка за другого человека: родитель за ребёнка, сын за мать по её просьбе.
- `agent.grantPower(представитель, { profiles, roles }, { ttlMs })` — доверитель выдаёт доверенность со своим паспортом;
  `agent.revokePower(id)` — отзыв операцией сети, все стороны видят его при следующей проверке;
- `agent.acceptPower(документ)` — представитель принимает её к своим документам; `agent.actingFor(доверитель, профиль,
  роль)` — поле `principals` для предложения (`deals.propose({ …, principals })`);
- **средства по доверенности** (ADR 0097): доверитель — `openAllowance(ключ представителя, { amount, currency })` и
  `closeAllowance(id)` (остаток назад); с `{ power }` средства закрываются сами, как только доверенность отозвана (событие сети, после перезапуска — разовая проверка); представитель — `allowanceKey(ref)`, `acceptAllowance(id, ref)`,
  `payFromAllowance(id, сделка, строки)` вместо блокировки своих денег, `allowanceLeft(id)`;
- `grantPowerKit` — доверенность с адресом доверителя для выплат и одноразовыми ключами владельца для покупок за него;
  у представителя — `acceptPower(набор)`, `principalPayTo`, `takeHolderFor`, `powersHeld`, `allowancesHeld`; у доверителя — `allowancesOpened`;
- тайное голосование (ADR 0100): `enrollPassport`, `openBallot`, `vote`, `ballot`, `onBallotClosed`;
- `powerCheck()` — проверка доверенностей других сторон (картина доверия агента, отзыв в сети); пример — продажа вещи
  доверителя на доске объявлений (`postListing(…, { for })`, деньги на его адрес);
- пример — покупка подписки за доверителя, в том числе из его средств (`purchaseFor` в [examples/media](examples/media/media.ts)).

## Отзывы и репутация
- **Журнал агента** (`log.jsonl`) — отзывы человека хранятся в нём.
- **Справка о закрытии** — подписи больше 2/3 валидаторов сети; агент берёт её у узла сети.
- `agent.review({ agreement, role, rating, text })` — отзыв в журнал и копии индексаторам.
  В отзыве — справка, котировка того, о ком отзыв, и подпись ключом роли агента в этой сделке.
- `agent.reputation(did, trustedChains)` — репутация, посчитанная агентом по отзывам со
  всех индексаторов; принимаются только справки доверенных сетей (`{ chain, validators }`).

## Примеры
Каждый пример — участник сферы на этом фреймворке (второй слой); сферы — `accord-project/docs/domains.md`.

- [examples/board](examples/board/board.ts) — доска объявлений у агента человека (board/v0, ADR 0018).
- [examples/bond](examples/bond/bond.ts) — залог автора площадке (bond/v0).
- [examples/cinema](examples/cinema/profile.ts) — профиль tickets/v0 (accord-protocol/spec/domains/tickets): билеты на сеансы и мероприятия.
- [examples/clinic](examples/clinic/profile.ts) — профиль clinic/v0 (accord-protocol/spec/domains/clinic): приём в клинике.
- [examples/commerce](examples/commerce/buy.ts) — покупка с доставкой или самовывозом (профиль commerce/v1).
- [examples/customs](examples/customs/profile.ts) — профиль таможни при международной покупке (ADR 0048): счёт магазина — документ, пошлина по тарифу страны назначения.
- [examples/exchange](examples/exchange/exchange.ts) — обмен валют у агента клиента (профиль exchange/v0, ADR 0087): пары — в каталоге, курс — в котировке обменника.
- [examples/credit](examples/credit/credit.ts) — кредит под залог у агента заёмщика (профиль credit/v0, ADR 0101): взносы — разовым триггером перед сроком.
- [examples/utility](examples/utility/utility.ts) — коммунальные услуги у агента абонента (профиль utility/v0, ADR 0103): показание с прибора, свой расчёт счёта по тарифу регулятора, оплата разовым триггером в конце периода, конец поверки — человеку сразу.
- [examples/repair](examples/repair/repair.ts) — ремонт вещей у агента заказчика (профиль repair/v0, ADR 0108): вещь — только под залог мастерской, решение по смете, сверка суммы по событию «готово» и спор при завышении.
- [examples/parking](examples/parking/park.ts) — парковка у агента водителя (профиль parking/v0, ADR 0109): свой расчёт счёта до подтверждения выезда, предупреждение о сроке, спор при неверном счёте.
- [examples/food](examples/food/order.ts) — заказ еды у агента покупателя (профиль food/v0, ADR 0038): котировки кухонь (санитарный допуск — по паспорту).
- [examples/fund](examples/fund/pledge.ts) — взнос в сбор средств у агента участника (профиль fund/v0, ADR 0089): взнос со скрытой суммой, подряд — скрытый перенос в общий договор.
- [examples/gov](examples/gov/apply.ts) — госуслуги у агента заявителя (профиль gov/v0, ADR 0039).
- [examples/hire](examples/hire/candidate.ts) — наём у агента человека (профиль hire/v0, ADR 0040): дипломы и лицензии — пачками копий на одноразовые ключи.
- [examples/lease](examples/lease/lease.ts) — аренда жилья у агента жильца (профиль lease/v0, ADR 0037).
- [examples/media](examples/media/media.ts) — подписки и покупки у агента человека (профиль media/v0, ADR 0017).
- [examples/news](examples/news/news.ts) — новости для агента человека (ADR 0020).
- [examples/property](examples/property/buy.ts) — переход права у агента покупателя (профиль property/v0, ADR 0078).
- [examples/queries](examples/queries/paint-large.json) — готовые запросы поиска (JSON) для командной строки агента.
- [examples/rental](examples/rental/profile.ts) — профиль rental/v0 (accord-protocol/spec/domains/rental).
- [examples/search-pass](examples/search-pass/profile.ts) — профиль search-pass/v0: оплата подписки на поиск у индексатора через эскроу сети (spec 03 §Подписка на поиск).
- [examples/stay](examples/stay/profile.ts) — профиль stay/v0 (accord-protocol/spec/domains/stay, ADR 0077): гостиницы — проживание по ночам.
- [examples/stocks](examples/stocks/invest.ts) — инвестор у агента человека (профиль stocks/v0, ADR 0093).
- [examples/storage](examples/storage/contract.ts) — договор хранения у агента владельца (storage/v0, ADR 0058).
- [examples/taxi](examples/taxi/driver.ts) — водитель такси со своим агентом: паспорт с допуском у реестра такси, предсменный медосмотр, смена на машину.
- [examples/telecom](examples/telecom/profile.ts) — профиль telecom/v0 (accord-protocol/spec/domains/telecom, ADR 0075): связь — мобильный оператор (только eSIM).
- [examples/tours](examples/tours/profile.ts) — профиль tours/v0 (accord-protocol/spec/domains/tours): групповые экскурсии и туры с порогом участников.
- [examples/works](examples/works/order.ts) — заказчик работ (ADR 0036, профиль works/v0).

## Запуск

```bash
bun install
bun run cli init --data data/me
bun run cli indexer-add --data data/me <did>=http://127.0.0.1:7300
bun run cli search --data data/me --query examples/queries/warm-bulbs-near.json
bun run cli accreditor-add --data data/me <did>=http://127.0.0.1:7100
bun run cli node-add --data data/me http://127.0.0.1:7400      # магазин в свой список
bun run cli nodes --data data/me
bun run cli watch --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local
bun run cli fact <id> received --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local
bun run cli bank-set --data data/me <did>=http://127.0.0.1:7800                 # свой банк: оплата со счёта (ADR 0102)
bun run cli bank-fund 50000 --currency RUB --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local   # со счёта в кошелёк
bun run cli cash-out 50000 --currency RUB --data data/me --chain http://127.0.0.1:7600 --chain-id accord-local    # из кошелька на счёт
bun test
```

Спецификация: `accord-protocol/spec/03-indexer.md` §Поиск. Общий код — `accord-core`, сеть — `accord-chain`.

## Лицензия
[Apache 2.0](LICENSE): можно свободно использовать, менять и внедрять, в том числе в коммерческих и государственных
системах; лицензия включает разрешение на патенты участников.
