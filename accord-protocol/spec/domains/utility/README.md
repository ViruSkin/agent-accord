# Сфера «коммунальные услуги» — профиль utility/v0

ADR 0103. Реализация: `accord-node/examples/utility/` (поставщик), `accord-agent/examples/utility/` (абонент),
сценарии — `accord-e2e/test/utility.test.ts`.

## Роли
- `subscriber` — абонент (человек через агента), плательщик: залог по договору, платежи за периоды.
- `supplier` — поставщик ресурса (электричество, вода, газ, тепло) на точку учёта.
- `arbiter` — обязателен, выбор — жребием из общих (как в `lease/v0`).

## Документы
- **Тариф** `utility.tariff` — документ регулятора на поставщика (держатель — поставщик). Поля: `resource`
  (`power | water | gas | heat`), `zone`, `unit`, `per_unit` (цена единицы), `fixed` (плата за период), `norm`
  (единиц за период по нормативу), `currency`. Подписавший ДОЛЖЕН быть организацией с утверждением
  `tariff_regulator`.
- **Поверка** `utility.meter` — документ лаборатории на прибор учёта (держатель — абонент). Поля: `meter` (ключ
  прибора), `resource`, `point` (точка учёта), `serial`. Срок поверки — `expires_at` документа. Подписавший ДОЛЖЕН
  быть организацией с утверждением `metrology_lab`.

## Показание
Подписывает сам прибор учёта своим ключом `meter`:
```
reading = { meter, seq, value, at, sig },  sig = Sign(meter, "accord/utility-reading/v0\n" ‖ canon({ meter, seq, value, at }))
```
`value` — нарастающий итог в единицах тарифа, `seq` растёт с каждым показанием. Показанию **верят**, если оно
подписано прибором договора и `at` не позже конца поверки.

## Счёт периода
```
bill = { fixed, units, by, per_unit, total = fixed + units · per_unit }
units = value − base.value, by = meter   если показанию верят, есть base, seq > base.seq и value ≥ base.value
units = norm,               by = norm    иначе
```
`base` — последнее принятое показание: после оплаты периода им становится показание периода, если ему верят, иначе
`null` (до новой поверки — норматив). Новая поверка после перерыва (старый срок раньше показания) сбрасывает `base`.

## Котировки
- Договор — запрос `{ point, meter: <поверка>, reading }`. Поставщик ДОЛЖЕН проверить поверку (лаборатория,
  держатель — автор запроса, ресурс, точка), что показание подписано этим прибором и снято только что. Ответ:
  `resource, zone, point, from, timing { connect_ms, period_ms, claim_ms }, tariff` (предъявление тарифа),
  `meter, until` (срок поверки), `base` (показание из запроса), `deposit` (два периода по нормативу:
  `2 · (fixed + norm · per_unit)`), арбитры, `deal_key`, `pay_to`.
- Платёж за период k — запрос `{ utility, period: k, reading [, meter: <новая поверка>] }`. Период — следующий
  неоплаченный, показание — не раньше конца периода `from + (k+1)·period_ms`. Ответ: `utility, period, reading`,
  `tariff` (действующий сейчас), `bill`, `deal_key`, `pay_to`.

Агент абонента ДОЛЖЕН проверить тариф (подпись регулятора, ресурс, зона, действует) и сам посчитать `bill`; другую
сумму он НЕ ДОЛЖЕН платить.

## План оплаты
```
connected = fact connected by supplier
disputed  = any [disputed by subscriber, disputed by supplier]
calm      = all [fact final by supplier, fact final_ok by subscriber, not disputed]
silent    = all [fact final by supplier, after final claim_ms, not disputed]
payouts:
  0 → supplier  (строка абонента — залог)  amount_from: ruling.debt | final.debt   release: any [calm, silent, ruling]
  1 → arbiter   from_deposits                                                      release: ruling   cancel: any [calm, silent]
refund_all: all [not connected, not disputed, any [deadline connect_ms, fact cancel by subscriber]]
dispute_event: disputed;  forfeit_from: ruling.forfeit
```
Платёж за период — отдельная сделка `{ utility, period }`: одна выплата поставщику сразу (`deadline 0`).

## Порядок
1. Абонент блокирует залог; поставщик вносит гарантию платы арбитру и пишет факт `connected`.
2. В конце каждого периода агент абонента — разовым триггером — берёт показание у прибора, просит счёт, сверяет и
   платит. Конец поверки — тоже разовый триггер: человеку сразу.
3. Окончание: абонент шлёт `utility.close { agreement, reading }`. Поставщик пишет факт `final { unpaid }` со
   скрытой суммой `debt` (обеим сторонам): `fixed · unpaid` плюс расход с `base` по показанию (без доверия к показанию
   — `norm · unpaid`), где `unpaid` — начатые неоплаченные периоды. Агент сверяет: сошлось — `final_ok`, нет —
   `disputed` и дело у арбитра.

## Факты
`connected` (поставщик), `final` (поставщик, скрытое поле `debt`), `final_ok` (абонент), `disputed`, `cancel`
(абонент), `ruling` (арбитр).

## Отложено
Перерывы в подаче и перерасчёт, ограничение подачи за долг, общедомовые приборы, зоны по времени суток, смена жильца
посреди периода, проверка неисправного прибора лабораторией по спору.
