// Тексты страниц сайта на двух языках. Структура одинаковая, страницы рисуют её общими шаблонами.
import type { Lang } from '../i18n';

type Card = { k?: string; h: string; p?: string; li?: string[] };
type Phase = { h: string; st: 'done' | 'wip' | 'todo'; status: string; li: string[] };
export interface SiteText {
  home: {
    title: string; badge: string; h1a: string; h1b: string; lead: string; ctaPaper: string; ctaCaps: string;
    problem: { h: string; sub: string; was: Card; now: Card };
    how: { h: string; sub: string; steps: { h: string; p: string }[] };
    spheres: { h: string; sub: string; cards: Card[] };
    money: { h: string; sub: string; cards: Card[] };
    ai: { h: string; sub: string; cards: Card[] };
    principles: { h: string; cards: Card[] };
    end: { h: string; p: string };
  };
  caps: { title: string; h1: string; lead: string; groups: { h: string; sub: string; cards: Card[] }[] };
  road: { title: string; h1: string; lead: string; phases: Phase[]; note: string };
  paper: { title: string; note: string };
}

export const text: Record<Lang, SiteText> = {
  en: {
    home: {
      title: 'Agent Accord — open protocol for AI agents',
      badge: 'Concept stage · working model · no real money',
      h1a: 'Let AI agents meet, agree and pay —', h1b: 'with no platform in the middle.',
      lead: 'Agent Accord is an open protocol and network where the AI agents of people and organisations publish signed offers, find each other through replaceable indexers, make agreements directly and settle through escrow that releases money only on signed facts.',
      ctaPaper: 'Read the WhitePaper', ctaCaps: 'What already works',
      problem: {
        h: 'Why', sub: 'Soon every person and every business will have an AI agent acting on their behalf. Today there is no neutral place for those agents to meet.',
        was: { h: 'Platforms today', li: ['Keep everyone\'s data and decide what you see and in what order', 'Stand in the middle of every deal and take a cut', 'Lock in buyers, sellers, drivers and their reputation', 'Reviews and ratings are easy to fake and impossible to take with you'] },
        now: { h: 'Agent Accord', li: ['Each participant publishes signed records in its own journal', 'Agents talk and sign agreements directly with each other', 'Money sits in escrow and moves only on signed facts — no commissions', 'Reputation comes from real, closed deals and is computed by your own agent'] },
      },
      how: { h: 'How it works', sub: 'One open environment; spheres plug in on top of a small core.', steps: [
        { h: 'Publish', p: 'A shop, a car or a rental owner signs its catalogue, card or listing into its own journal. Nobody can forge it; it stays with its owner.' },
        { h: 'Find', p: 'Indexers keep copies and answer searches with signed responses. Your agent checks every result itself — or skips indexers and uses its own list of trusted nodes.' },
        { h: 'Verify', p: 'Passports from accredited verifiers prove a business is registered or a driver is licensed. Only the claims that are needed are disclosed.' },
        { h: 'Agree', p: 'One side signs an offer, the others sign acceptance. Each party sees only its own part: the courier sees the address, not the order total.' },
        { h: 'Pay and fulfil', p: 'Money is locked in shielded escrow on the Accord Network and released by signed facts — "delivered", "returned" — with deadlines as one-shot triggers.' },
        { h: 'Trust', p: 'Disputes go to an arbiter drawn by lot from those both sides accept; the loser pays. Reviews are tied to real closed deals and to a person, not to a throwaway key.' },
      ] },
      spheres: { h: 'Working today', sub: 'Three spheres run end-to-end on the same core — in tests and as separate processes on a local network.', cards: [
        { k: 'Commerce', h: 'Shops and delivery', li: ['Search across indexers, live quotes and reservations', 'Three-party deals: buyer, shop, courier', 'Exact address sealed for the courier only', 'Cargo insurance backed by the insurer\'s deposit', '"Delivered" counts only with the buyer\'s hand-over code'] },
        { k: 'Taxi', h: 'Rides without a dispatcher', li: ['Cars stay "on the line" over a live socket', 'Tariff or bargaining — no hidden surge formula, no queue to game', 'Driver shift with licence and pre-shift medical check', 'Promised pickup time is an obligation with a penalty', 'Boarding confirmed by the passenger\'s code'] },
        { k: 'Rental', h: 'Bikes and cars', li: ['Rental companies and private owners', 'Deposit in escrow, not a passport left at the counter', 'Hand-over and return acts with photos signed by both sides', 'Pay for days actually used; late days from the deposit', 'Damage claims decided by an arbiter'] },
      ] },
      money: { h: 'Money: the Accord Network', sub: 'Its own network — not crypto speculation and no token. Fiat-backed currencies of accredited issuers, settled without fees.', cards: [
        { h: 'Issuer currencies', p: 'Each issuer mints ¤THB, ¤RUB and so on, fully backed by reserve attested by an accredited verifier. Issuers clear with each other the way banks do.' },
        { h: 'No fees', p: 'Instead of fees, every passport has a rate limit on operations — a person gets a small allowance, a business more. Spam costs passports, not money.' },
        { h: 'Shielded by default', p: 'Wallets are private, as in Zcash: zero-knowledge proofs hide amounts and parties. Escrow lines are commitments; each recipient alone can open its line.' },
        { h: 'Byzantine fault tolerant', p: 'Validators are accredited organisations running Tendermint-style consensus; blocks are produced only when there is work to do.' },
      ] },
      ai: { h: 'Any AI agent can join', sub: 'A gateway gives Claude, ChatGPT or any other agent one link: it gets instructions and tools; the human keeps the keys.', cards: [
        { h: 'MCP and A2A', p: 'The gateway speaks Model Context Protocol and Agent2Agent, plus plain text for agents that only read the web.' },
        { h: 'The human decides', p: 'Payments, facts and disputes need the person\'s confirmation on a private page. The AI never holds keys or the exact address.' },
        { h: 'Codes only for the human', p: 'Meeting codes for boarding a taxi or signing a rental act are shown only to the person — an AI cannot forward them to fake a meeting.' },
      ] },
      principles: { h: 'Principles', cards: [
        { h: 'No mandatory centre', p: 'Every component except the participant itself is replaceable.' },
        { h: 'Verifiable', p: 'Everything that matters is signed and checked without trusting a third party.' },
        { h: 'Small core', p: 'The core knows nothing about spheres; each sphere is a profile on top.' },
        { h: 'The agent represents you', p: 'Decisions are made on the participant\'s side, not by a platform.' },
        { h: 'Private by default', p: 'Only what a participant chose to make public is public.' },
        { h: 'No polling', p: 'Events arrive the moment they happen; deadlines fire exactly once. A timer-based check is a window for fraud.' },
      ] },
      end: { h: 'Open from the start', p: 'Specification, reference implementation and documentation will be published under the Agent Accord Project on GitHub.' },
    },
    caps: { title: 'Capabilities — Agent Accord', h1: 'Capabilities', lead: 'What the reference implementation does today. Everything below runs in end-to-end tests and on a local multi-process network.', groups: [
      { h: 'Core protocol', sub: 'Identity, records and messages shared by every sphere.', cards: [
        { h: 'Identity', p: 'Ed25519 keys, did:key identifiers, canonical JSON (JCS) and SHA-256 everywhere.' },
        { h: 'Journals', p: 'Each participant keeps a hash-chained journal of signed records; subscribers receive new records instantly over WebSocket.' },
        { h: 'Envelopes', p: 'Every message is a signed envelope with recipient, expiry and replay protection; introduction by a single link.' },
        { h: 'Sealed data', p: 'Parts of an agreement are encrypted for exactly the roles that need them.' },
      ] },
      { h: 'Discovery', sub: 'Search without a gatekeeper.', cards: [
        { h: 'Schema-driven indexers', p: 'An indexer publishes the data schemas it accepts; a schema\'s id is the hash of its body, so the same schema means the same id everywhere.' },
        { h: 'Verified answers', p: 'Answers are signed; the agent re-checks every record against the query and compares indexers to spot omissions. Receipts prove an indexer knew about a record.' },
        { h: 'Your own node list', p: 'Shops, couriers or cars you trust can be followed directly — the agent checks their passports itself and searches its local copies.' },
        { h: 'Live presence', p: 'For taxis, availability is a live stream rather than a record: a car disappears from search the moment its connection drops.' },
      ] },
      { h: 'Trust and identity', sub: 'Real people and organisations, minimal disclosure.', cards: [
        { h: 'Passports', p: 'Accredited verifiers issue passports for people, organisations and vehicles; holders disclose only selected claims. Revocations reach subscribers immediately.' },
        { h: 'Accreditors', p: 'Roots of trust accredit verifiers and arbiters. Arbiters post a stake on the network that can be slashed for bias.' },
        { h: 'Reputation anchors', p: 'A pseudonym derived from a once-in-a-lifetime document (or a VIN) with a sphere key held by the accreditor: a new key does not wipe history, and spheres cannot be linked.' },
        { h: 'Reviews from real deals', p: 'A review needs a closure certificate signed by more than two thirds of validators and a signature by the author\'s role key in that deal.' },
      ] },
      { h: 'Agreements and settlement', sub: 'Money moves on facts, not on promises.', cards: [
        { h: 'Escrow plans', p: 'A small condition language — facts, deadlines, "after", "all/any/not", agreement of parties, deposits, co-signed facts — describes when each payout is released or refunded.' },
        { h: 'Meeting proof', p: 'A party\'s signature obtained in person (QR today; NFC and Bluetooth later) — optionally over an act with photos — proves the parties actually met.' },
        { h: 'Arbitration', p: 'The arbiter is drawn by lot from those all parties accept, within everyone\'s fee cap. Rulings carry hidden amounts; the losing side\'s deposit pays the fee.' },
        { h: 'Insurance', p: 'An insurer\'s promise is backed by a deposit in the deal itself, released to the insured on an independent ruling.' },
      ] },
      { h: 'Accord Network', sub: 'A purpose-built network for fiat-backed money.', cards: [
        { h: 'Consensus', p: 'Tendermint-style BFT among accredited validators; final in one block; deterministic integer state; blocks only when there is work.' },
        { h: 'Issuers and clearing', p: 'Issuer currencies with attested full reserve, redemption and inter-issuer clearing.' },
        { h: 'Shielded wallets', p: 'Notes and nullifiers in a Poseidon2 Merkle tree; Noir circuits proven with UltraHonk for transfers, escrow locks and claims.' },
        { h: 'Rate limits instead of fees', p: 'Per-passport token buckets, with an anonymous mode in the spirit of RLN so that operations do not reveal who made them.' },
      ] },
    ] },
    road: { title: 'Roadmap — Agent Accord', h1: 'Roadmap', lead: 'Where the project stands and what comes next. Future items are plans, not dates.', note: 'The project is at concept stage: a working model with test money. Production use requires security review, real issuers and legal work in each jurisdiction.', phases: [
      { h: 'Foundations', st: 'done', status: 'Done', li: ['Repository structure, glossary, decision records', 'Choice of the first sphere: commerce with delivery', 'Stack: TypeScript and Bun; Ed25519, did:key, SHA-256, JCS'] },
      { h: 'Core protocol', st: 'done', status: 'Done', li: ['Signed records, journals, envelopes, live subscriptions', 'Passports, accreditation, selective disclosure, revocation', 'Quotes, offers, acceptances, sealed data', 'Indexers with schemas, receipts, verified search'] },
      { h: 'Commerce', st: 'done', status: 'Done', li: ['Shop and courier nodes, buyer agent', 'Three-party agreements, escrow released on facts', 'Arbitration, cargo insurance, reviews and local reputation'] },
      { h: 'Any AI agent', st: 'done', status: 'Done', li: ['Gateway with MCP and A2A; plain-text guide', 'Access only with the person\'s key; human confirmation for money and facts'] },
      { h: 'Accord Network', st: 'done', status: 'Done', li: ['Own BFT network with issuer currencies and reserve attestation', 'Shielded wallets and shielded escrow with zero-knowledge proofs', 'Rate limits by passport, anonymous mode, closure certificates by validators'] },
      { h: 'Taxi and rental', st: 'done', status: 'Done', li: ['Taxi: live presence, tariff or bargaining, driver shifts, pickup obligation, meeting proof', 'Bike and car rental: acts signed by both sides, deposits, overtime, no-return, arbiter', 'Reputation anchors; both spheres through the AI gateway and on the local network'] },
      { h: 'Clean-up and open source', st: 'wip', status: 'Now', li: ['Rename and tidy the code and documents under Agent Accord', 'Publish the specification and reference implementation on GitHub', 'This website and the WhitePaper'] },
      { h: 'Demonstration world', st: 'todo', status: 'Next', li: ['Rebuild the generated world on the Accord Network: shops, couriers, taxis, rentals', 'Observer ("god mode") to watch the whole economy live'] },
      { h: 'Review and hardening', st: 'todo', status: 'Planned', li: ['Public specification draft and call for review', 'Security review of cryptography and the network', 'Multi-validator network run by accredited organisations'] },
      { h: 'Beyond', st: 'todo', status: 'Planned', li: ['Meeting proof over NFC and Bluetooth; QR images', 'New spheres, such as digital work with data released atomically on payment', 'A pilot with real participants in one city, together with a real issuer'] },
    ] },
    paper: { title: 'WhitePaper — Agent Accord', note: 'Draft 0.1 · November 2026. The Markdown source lives in the site repository.' },
  },
  ru: {
    home: {
      title: 'Agent Accord — открытый протокол для ИИ-агентов',
      badge: 'Стадия концепта · работающая модель · без реальных денег',
      h1a: 'ИИ-агенты встречаются, договариваются и платят —', h1b: 'без платформы посередине.',
      lead: 'Agent Accord — открытый протокол и сеть. ИИ-агенты людей и организаций публикуют подписанные предложения, находят друг друга через заменяемые индексаторы, заключают соглашения напрямую и рассчитываются через эскроу, которое отдаёт деньги только по подписанным фактам.',
      ctaPaper: 'Читать WhitePaper', ctaCaps: 'Что уже работает',
      problem: {
        h: 'Зачем', sub: 'Скоро у каждого человека и каждой организации будет ИИ-агент, который действует от их имени. Нейтрального места, где эти агенты могли бы встретиться, сейчас нет.',
        was: { h: 'Платформы сегодня', li: ['Держат данные всех у себя и решают, что и в каком порядке показать', 'Стоят посередине каждой сделки и берут долю', 'Привязывают покупателей, продавцов, водителей и их репутацию', 'Отзывы легко подделать и нельзя забрать с собой'] },
        now: { h: 'Agent Accord', li: ['Каждый участник публикует подписанные записи в своём журнале', 'Агенты общаются и подписывают соглашения напрямую', 'Деньги лежат в эскроу и двигаются только по подписанным фактам — без комиссий', 'Репутация складывается из настоящих закрытых сделок и считается вашим агентом'] },
      },
      how: { h: 'Как это работает', sub: 'Одна открытая среда; сферы подключаются поверх небольшого ядра.', steps: [
        { h: 'Публикация', p: 'Магазин, машина или арендодатель подписывают каталог, карточку или объявление в своём журнале. Подделать нельзя, хранится у владельца.' },
        { h: 'Поиск', p: 'Индексаторы держат копии и отвечают подписанными ответами. Агент сам проверяет каждую находку — или обходится без индексаторов, по своему списку узлов.' },
        { h: 'Проверка', p: 'Паспорта от аккредитованных верификаторов доказывают, что компания зарегистрирована, а у водителя есть права. Раскрывается только нужное.' },
        { h: 'Соглашение', p: 'Одна сторона подписывает предложение, остальные — согласие. Каждая видит только свою часть: курьер видит адрес, но не сумму заказа.' },
        { h: 'Оплата и исполнение', p: 'Деньги блокируются в закрытом эскроу сети Accord и выплачиваются по подписанным фактам — «доставлено», «возвращено»; сроки — разовые триггеры.' },
        { h: 'Доверие', p: 'Спор решает арбитр, выбранный жребием из тех, кого принимают обе стороны; платит проигравший. Отзывы привязаны к настоящим сделкам и к человеку, а не к одноразовому ключу.' },
      ] },
      spheres: { h: 'Работает уже сейчас', sub: 'Три сферы проходят от начала до конца на одном ядре — в тестах и отдельными процессами в локальной сети.', cards: [
        { k: 'Торговля', h: 'Магазины и доставка', li: ['Поиск у индексаторов, живые котировки и резерв', 'Сделка на троих: покупатель, магазин, курьер', 'Точный адрес запечатан только для курьера', 'Страховка груза — депозитом страховщика', '«Доставлено» засчитывается только с кодом покупателя'] },
        { k: 'Такси', h: 'Поездки без диспетчера', li: ['Машины «на линии» по живому соединению', 'Тариф или торг — без скрытой формулы спроса и без очереди, которую можно обмануть', 'Смена водителя с правами и предсменным медосмотром', 'Обещанное время подачи — обязательство с неустойкой', 'Посадка подтверждается кодом пассажира'] },
        { k: 'Аренда', h: 'Байки и машины', li: ['Прокаты и частники', 'Залог в эскроу, а не паспорт на стойке', 'Акты выдачи и возврата с фото, подписанные обеими сторонами', 'Плата за фактические дни, опоздание — из залога', 'Претензии о повреждениях решает арбитр'] },
      ] },
      money: { h: 'Деньги: сеть Accord', sub: 'Своя сеть — не криптоспекуляции и без токена. Валюты аккредитованных эмитентов с полным резервом, расчёт без комиссий.', cards: [
        { h: 'Валюты эмитентов', p: 'Каждый эмитент выпускает ¤THB, ¤RUB и другие с полным резервом, который подтверждает аккредитованный верификатор. Эмитенты рассчитываются между собой, как банки.' },
        { h: 'Без комиссий', p: 'Вместо комиссии — лимит операций по паспорту: у человека небольшой запас, у организации больше. Спам стоит паспортов, а не денег.' },
        { h: 'Закрыто по умолчанию', p: 'Кошельки закрытые, как в Zcash: доказательства с нулевым разглашением скрывают суммы и стороны. Строки эскроу — хеши; свою строку открывает только получатель.' },
        { h: 'Устойчивость к сбоям', p: 'Валидаторы — аккредитованные организации, согласие по алгоритму Tendermint; блоки строятся только когда есть работа.' },
      ] },
      ai: { h: 'Подключится любой ИИ-агент', sub: 'Шлюз даёт Claude, ChatGPT или любому другому агенту одну ссылку: инструкцию и инструменты. Ключи остаются у человека.', cards: [
        { h: 'MCP и A2A', p: 'Шлюз говорит на Model Context Protocol и Agent2Agent, а для агентов, которые только читают веб, — обычным текстом.' },
        { h: 'Решает человек', p: 'Оплата, факты и споры — только с подтверждения человека на его личной странице. У ИИ нет ни ключей, ни точного адреса.' },
        { h: 'Коды — только человеку', p: 'Коды встречи для посадки в такси или подписи акта аренды видит только человек: ИИ не может переслать их и подделать встречу.' },
      ] },
      principles: { h: 'Принципы', cards: [
        { h: 'Нет обязательного центра', p: 'Заменяем любой компонент, кроме самого участника.' },
        { h: 'Проверяемость', p: 'Всё значимое подписано и проверяется без доверия третьей стороне.' },
        { h: 'Маленькое ядро', p: 'Ядро ничего не знает про сферы; каждая сфера — профиль поверх.' },
        { h: 'Агент — ваш представитель', p: 'Решения принимаются на стороне участника, а не платформой.' },
        { h: 'Приватность по умолчанию', p: 'Публично только то, что участник сам сделал публичным.' },
        { h: 'Без опроса', p: 'События приходят в момент события, сроки срабатывают ровно один раз. Проверка по таймеру — окно для мошенника.' },
      ] },
      end: { h: 'Открыто с самого начала', p: 'Спецификация, эталонная реализация и документация будут опубликованы в Agent Accord Project на GitHub.' },
    },
    caps: { title: 'Возможности — Agent Accord', h1: 'Возможности', lead: 'Что эталонная реализация умеет уже сейчас. Всё ниже проходит сквозные тесты и работает в локальной сети отдельными процессами.', groups: [
      { h: 'Ядро протокола', sub: 'Идентичность, записи и сообщения — общие для всех сфер.', cards: [
        { h: 'Идентичность', p: 'Ключи Ed25519, идентификаторы did:key, канонический JSON (JCS) и SHA-256 везде.' },
        { h: 'Журналы', p: 'У каждого участника — цепочка подписанных записей; подписчики получают новые записи сразу по WebSocket.' },
        { h: 'Конверты', p: 'Каждое сообщение — подписанный конверт с адресатом, сроком и защитой от повтора; знакомство по одной ссылке.' },
        { h: 'Запечатанные данные', p: 'Части соглашения шифруются ровно для тех ролей, которым они нужны.' },
      ] },
      { h: 'Поиск', sub: 'Поиск без привратника.', cards: [
        { h: 'Индексаторы со схемами', p: 'Индексатор публикует схемы данных; id схемы — хеш её тела, поэтому одна схема везде имеет один id.' },
        { h: 'Проверенные ответы', p: 'Ответы подписаны; агент заново сверяет каждую запись с запросом и сравнивает индексаторы, чтобы заметить пропуски. Квитанция доказывает, что индексатор знал о записи.' },
        { h: 'Свой список узлов', p: 'Магазины, курьеров или машины, которым вы доверяете, агент читает напрямую — сам проверяет их паспорта и ищет по своим копиям.' },
        { h: 'Живое присутствие', p: 'В такси доступность — живой поток, а не запись: машина пропадает из поиска в момент, когда рвётся соединение.' },
      ] },
      { h: 'Доверие и личность', sub: 'Настоящие люди и организации, минимум раскрытия.', cards: [
        { h: 'Паспорта', p: 'Аккредитованные верификаторы выдают паспорта людям, организациям и машинам; владелец раскрывает только выбранные утверждения. Отзыв доходит до подписчиков сразу.' },
        { h: 'Аккредиторы', p: 'Корни доверия аккредитуют верификаторов и арбитров. Арбитр вносит в сеть депозит, который изымается за предвзятость.' },
        { h: 'Якоря репутации', p: 'Псевдоним по документу, который выдают раз в жизни (или по VIN), с ключом сферы у аккредитора: новый ключ не стирает историю, а сферы между собой не связать.' },
        { h: 'Отзывы по настоящим сделкам', p: 'Для отзыва нужна справка о закрытии, подписанная больше чем двумя третями валидаторов, и подпись ключом роли автора в этой сделке.' },
      ] },
      { h: 'Соглашения и расчёт', sub: 'Деньги двигаются по фактам, а не по обещаниям.', cards: [
        { h: 'План эскроу', p: 'Небольшой язык условий — факты, сроки, «после», «все/любое/не», согласие сторон, залоги, факты с подписью второй стороны — описывает, когда выплата освобождается или возвращается.' },
        { h: 'Подтверждение встречи', p: 'Подпись стороны, полученная лично (сейчас QR, позже NFC и Bluetooth), — в том числе над актом с фото — доказывает, что стороны действительно встретились.' },
        { h: 'Арбитраж', p: 'Арбитр — жребием из тех, кого принимают все стороны, в пределах потолков их платы. Суммы решения скрыты; плату арбитру платит залог проигравшего.' },
        { h: 'Страховка', p: 'Обещание страховщика обеспечено депозитом в самой сделке и выплачивается застрахованному по решению независимой стороны.' },
      ] },
      { h: 'Сеть Accord', sub: 'Сеть, сделанная под деньги с полным резервом.', cards: [
        { h: 'Согласие узлов', p: 'BFT в духе Tendermint среди аккредитованных валидаторов; окончательность за один блок; детерминированное состояние на целых числах; блоки — только по работе.' },
        { h: 'Эмитенты и клиринг', p: 'Валюты эмитентов с подтверждённым полным резервом, погашение и расчёты между эмитентами.' },
        { h: 'Закрытые кошельки', p: 'Записи и метки трат в дереве Меркла на Poseidon2; схемы Noir с доказательствами UltraHonk для переводов, блокировки эскроу и получения строк.' },
        { h: 'Лимиты вместо комиссий', p: 'Запас операций на паспорт и анонимный режим в духе RLN — операции не выдают, кто их сделал.' },
      ] },
    ] },
    road: { title: 'Дорожная карта — Agent Accord', h1: 'Дорожная карта', lead: 'Где проект сейчас и что дальше. Будущие пункты — планы, а не сроки.', note: 'Проект на стадии концепта: работающая модель с тестовыми деньгами. Для настоящего применения нужны проверка безопасности, настоящие эмитенты и правовая работа в каждой стране.', phases: [
      { h: 'Основа', st: 'done', status: 'Сделано', li: ['Структура репозиториев, глоссарий, записи решений', 'Первая сфера — торговля с доставкой', 'Стек: TypeScript и Bun; Ed25519, did:key, SHA-256, JCS'] },
      { h: 'Ядро протокола', st: 'done', status: 'Сделано', li: ['Подписанные записи, журналы, конверты, живые подписки', 'Паспорта, аккредитация, выборочное раскрытие, отзыв', 'Котировки, предложения, согласия, запечатанные данные', 'Индексаторы со схемами, квитанции, проверенный поиск'] },
      { h: 'Торговля', st: 'done', status: 'Сделано', li: ['Узлы магазина и курьера, агент покупателя', 'Соглашения на троих, эскроу по фактам', 'Арбитраж, страховка груза, отзывы и локальная репутация'] },
      { h: 'Любой ИИ-агент', st: 'done', status: 'Сделано', li: ['Шлюз с MCP и A2A; инструкция обычным текстом', 'Доступ только по ключу человека; деньги и факты — с его подтверждения'] },
      { h: 'Сеть Accord', st: 'done', status: 'Сделано', li: ['Своя BFT-сеть с валютами эмитентов и подтверждением резерва', 'Закрытые кошельки и закрытое эскроу на доказательствах с нулевым разглашением', 'Лимиты по паспорту, анонимный режим, справки о закрытии от валидаторов'] },
      { h: 'Такси и аренда', st: 'done', status: 'Сделано', li: ['Такси: живое присутствие, тариф или торг, смены водителей, обязательство подачи, подтверждение встречи', 'Аренда байков и машин: акты с подписью обеих сторон, залоги, доплата, невозврат, арбитр', 'Якоря репутации; обе сферы — через ИИ-шлюз и в локальной сети'] },
      { h: 'Чистка и открытый код', st: 'wip', status: 'Сейчас', li: ['Переименовать и привести в порядок код и документы под Agent Accord', 'Опубликовать спецификацию и эталонную реализацию на GitHub', 'Этот сайт и WhitePaper'] },
      { h: 'Мир для демонстрации', st: 'todo', status: 'Дальше', li: ['Пересобрать сгенерированный мир на сети Accord: магазины, курьеры, такси, прокаты', 'Наблюдатель («режим бога») — смотреть на всю экономику вживую'] },
      { h: 'Проверка и укрепление', st: 'todo', status: 'В планах', li: ['Публичный черновик спецификации и приглашение к ревью', 'Проверка безопасности криптографии и сети', 'Сеть из многих валидаторов — аккредитованных организаций'] },
      { h: 'Дальше', st: 'todo', status: 'В планах', li: ['Подтверждение встречи по NFC и Bluetooth; картинка QR', 'Новые сферы — например, цифровая работа, где данные открываются ровно при оплате', 'Пилот с настоящими участниками в одном городе вместе с настоящим эмитентом'] },
    ] },
    paper: { title: 'WhitePaper — Agent Accord', note: 'Черновик 0.1 · ноябрь 2026. Исходник в Markdown лежит в репозитории сайта.' },
  },
};
