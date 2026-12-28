# Сферы

Ядро ничего не знает про сферы. Сфера подключается профилем: схемы данных, способ подтверждения исполнения, режим
оплаты. Сфера — пример на ядре (второй из трёх слоёв): профиль — `accord-protocol/spec/domains/`, участники —
`examples/` репозиториев, сквозные сценарии — `accord-e2e/test/`. Новые сферы открывает только владелец проекта.

## Критерии выбора сферы

- **Простое подтверждение исполнения.** Факт исполнения легко подписать, а лучше проверить автоматически.
- **Короткий цикл сделки.** Сквозной сценарий можно прогнать быстро.
- **Понятная оплата.**
- **Реальная польза.**
- **Проверяет ядро.** Затрагивает поиск, договор, исполнение и репутацию — и хотя бы один механизм ядра, которого
  другие сферы не касаются.

## Сферы

Все — версия профиля v0, реализованы со сквозными сценариями.

| Сфера | Профиль | Что проверяет в ядре | Решения |
|---|---|---|---|
| Торговля: магазины, доставка, самовывоз; аптеки — позиции «по документу» | `commerce/v0` | трёхсторонняя сделка, страховка груза, отмена и возврат, таможня, документ у владельца | [ADR 0002](../decisions/0002-first-domain-commerce.md), [ADR 0014](../decisions/0014-holder-documents-pharmacy.md), [ADR 0041](../decisions/0041-commerce-cancel-return.md), [ADR 0048](../decisions/0048-commerce-customs.md) |
| Такси | `taxi/v0` | машина-узел, смена водителя, встреча по ближнему каналу, счётчик и ожидание | [ADR 0012](../decisions/0012-domain-taxi.md), [ADR 0044](../decisions/0044-taxi-meter-wait-preorder.md) |
| Аренда байков и машин | `rental/v0` | залог в эскроу, акт выдачи и возврата, продление, штрафы после возврата | [ADR 0013](../decisions/0013-domain-rental.md), [ADR 0043](../decisions/0043-rental-extend-fines.md) |
| Приём в клинике со страховой | `clinic/v0` | документ у владельца, страховщик вносит часть оплаты | [ADR 0015](../decisions/0015-domain-clinic.md) |
| Билеты (пример — кинотеатр) | `tickets/v0` | передаваемые документы, вход по ближнему каналу | [ADR 0016](../decisions/0016-transferable-documents-tickets.md), [ADR 0027](../decisions/0027-entry-over-near-channel.md) |
| Цифровые подписки и покупки | `media/v0` | регулярные платежи без встречи, доступ по документу, покупка по доверенности | [ADR 0017](../decisions/0017-digital-subscriptions.md) |
| Доска объявлений | `board/v0` | человек — исполнитель, правила приёма, залог площадке | [ADR 0018](../decisions/0018-board-classifieds.md), [ADR 0021](../decisions/0021-bond-complaint-arbiter.md), [ADR 0054](../decisions/0054-admission-rules.md) |
| Новости | `news/v0` | факты источников, лента у агента, отклики о чужих записях | [ADR 0020](../decisions/0020-news-facts-responses.md) |
| Работы по договору | `works/v0` | этапы оплаты, гарантия, доп. смета, длинная работа переносом строки | [ADR 0036](../decisions/0036-domain-works.md), [ADR 0042](../decisions/0042-works-lease-followups.md), [ADR 0094](../decisions/0094-line-move.md) |
| Аренда жилья на месяцы | `lease/v0` | регулярные платежи, досрочный выезд и продление | [ADR 0037](../decisions/0037-domain-lease.md), [ADR 0042](../decisions/0042-works-lease-followups.md) |
| Еда из ресторанов с доставкой | `food/v0` | атомарность составного заказа, скидка за опоздание, чаевые | [ADR 0038](../decisions/0038-domain-food.md), [ADR 0045](../decisions/0045-food-late-tips.md) |
| Госуслуги | `gov/v0` | выдача и отзыв документа, обжалование отказа | [ADR 0039](../decisions/0039-domain-gov.md), [ADR 0046](../decisions/0046-gov-appeal.md) |
| Наём и квалификация | `hire/v0` | пачка копий документа, несвязываемые отклики, записи о прежней работе | [ADR 0040](../decisions/0040-domain-hire.md), [ADR 0047](../decisions/0047-hire-work-reference.md), [ADR 0065](../decisions/0065-credential-copies.md) |
| Связь: мобильный (eSIM) и интернет на дом | `telecom/v0` | безлимит со скоростью, двусторонний замер, без номера телефона | [ADR 0075](../decisions/0075-domain-telecom.md) |
| Гостиницы | `stay/v0` | проживание по ночам, отмена по правилам, заселение встречей | [ADR 0077](../decisions/0077-domain-stay.md) |
| Переход права | `property/v0` | деньги по факту реестра, задаток, залог, кредит, торги, рассрочка, взыскание | [ADR 0078](../decisions/0078-domain-property.md), [ADR 0079](../decisions/0079-earnest-preliminary.md), [ADR 0080](../decisions/0080-pledge-payoff.md), [ADR 0081](../decisions/0081-purchase-credit.md), [ADR 0082](../decisions/0082-credit-repayment.md), [ADR 0083](../decisions/0083-foreclosure.md), [ADR 0084](../decisions/0084-auction.md), [ADR 0085](../decisions/0085-seller-installments.md) |
| Обмен валют | `exchange/v0` | две валюты в одной сделке, обе выплаты разом | [ADR 0087](../decisions/0087-domain-exchange.md) |
| Кредит под залог | `credit/v0` | выдача, взносы по графику и судьба залога — по плану сети | [ADR 0101](../decisions/0101-domain-credit.md) |
| Коммунальные услуги | `utility/v0` | показание подписывает прибор учёта, поверка и тариф регулятора — документы, оплата по периодам | [ADR 0103](../decisions/0103-domain-utility.md) |
| Ремонт вещей и химчистка | `repair/v0` | чужая вещь под залог мастерской, цена после осмотра в пределах заблокированного | [ADR 0108](../decisions/0108-domain-repair.md) |
| Парковка | `parking/v0` | цена по времени между двумя встречами, счёт считают обе стороны | [ADR 0109](../decisions/0109-domain-parking.md) |
| Групповые туры | `tours/v0` | группа сети с порогом по числу, оплата по явке | [ADR 0088](../decisions/0088-domain-tours.md) |
| Сбор средств | `fund/v0` | группа сети по сумме, общая сделка, скрытый перенос взносов | [ADR 0089](../decisions/0089-domain-fund.md), [ADR 0094](../decisions/0094-line-move.md), [ADR 0095](../decisions/0095-hidden-move.md) |
| Ценные бумаги | `stocks/v0` | депозитарий, сведение заявок по расписанию, покрытие переносом строки | [ADR 0091](../decisions/0091-securities.md), [ADR 0092](../decisions/0092-call-auction.md), [ADR 0093](../decisions/0093-domain-stocks.md), [ADR 0094](../decisions/0094-line-move.md) |

## Общие профили ядра

Не сферы, а профили служб ядра, которыми пользуется любая сфера.

| Сфера | Профиль | Что проверяет в ядре | Решения |
|---|---|---|---|
| Залог площадке | `bond/v0` | риск автора записи, жалоба через арбитра | [ADR 0021](../decisions/0021-bond-complaint-arbiter.md) |
| Подписка на поиск | `search-pass/v0` | несвязываемая оплата поиска у индексатора | [ADR 0055](../decisions/0055-search-subscription.md), [ADR 0066](../decisions/0066-unlinkable-search-payment.md) |
