// Тексты страниц сайта на двух языках. Структура одинаковая, страницы рисуют её общими шаблонами.
import type { Lang } from '../i18n';

type Card = { k?: string; h: string; p?: string; li?: string[] };
type Phase = { h: string; st: 'done' | 'wip' | 'todo'; status: string; li: string[]; layer?: 1 | 2 };
/** Пример сферы (второй слой): что берёт из ядра и что задаёт сама. */
type Sphere = { k: string; h: string; p: string; uses: string[]; adds: string[] };
export interface SiteText {
  home: {
    title: string; badge: string; h1a: string; h1b: string; lead: string; ctaPaper: string; ctaCaps: string;
    problem: { h: string; sub: string; was: Card; now: Card };
    how: { h: string; sub: string; steps: { h: string; p: string }[] };
    layers: { h: string; sub: string; cards: Card[]; cta: string };
    money: { h: string; sub: string; cards: Card[] };
    ai: { h: string; sub: string; cards: Card[] };
    principles: { h: string; cards: Card[] };
    end: { h: string; p: string };
  };
  caps: { title: string; h1: string; lead: string; groups: { h: string; sub: string; cards: Card[] }[] };
  road: { title: string; h1: string; lead: string; phases: Phase[]; note: string };
  paper: { title: string; note: string };
  ex: { title: string; h1: string; lead: string; usesH: string; addsH: string; spheres: Sphere[]; third: { h: string; p: string; steps: string[] }; note: string };
  layerLabel: Record<1 | 2, string>;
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
      how: { h: 'How it works', sub: 'One open environment: a small core, and any kind of business on top of it.', steps: [
        { h: 'Publish', p: 'A provider — a company or a private person — signs its catalogue or card into its own journal. Nobody can forge it; it stays with its owner.' },
        { h: 'Find', p: 'Indexers keep copies and answer searches with signed responses. Your agent checks every result itself — or skips indexers and uses its own list of trusted nodes.' },
        { h: 'Stay available', p: 'Storage providers keep files and mirrors of journals, so a shop with a million buyers or a person whose phone is off stays readable. Everything is checked by signature and content hash — no provider has to be trusted.' },
        { h: 'Verify', p: 'Passports from accredited verifiers prove a business is registered or a professional is licensed. Only the claims that are needed are disclosed.' },
        { h: 'Agree', p: 'One side signs an offer, the others sign acceptance. Each party sees only its own part of the agreement.' },
        { h: 'Pay and fulfil', p: 'Money is locked in shielded escrow on the Accord Network and released by signed facts of fulfilment, with deadlines as one-shot triggers.' },
        { h: 'Trust', p: 'Disputes go to an arbiter drawn by lot from those both sides accept; the loser pays. Reviews are tied to real closed deals and to a person, not to a throwaway key.' },
      ] },
      layers: { h: 'Three layers', sub: 'Agent Accord is the first layer. Everything domain-specific is built on top of it — by anyone, without changing the core.', cta: 'See example spheres', cards: [
        { k: 'Layer 1', h: 'Core — this project', li: ['Protocol: identity, journals, messages, agreements', 'The Accord Network: issuer currencies, shielded escrow', 'Passports, holder documents, reputation', 'Roles: indexer, verifier, accreditor, arbiter, insurer, audit body, gateway'] },
        { k: 'Layer 2', h: 'Spheres', li: ['A profile of a deal: roles, facts, payment plan, checks', 'A catalogue schema for indexers', 'Formats of documents, such as a prescription', 'Built by anyone; the project publishes examples'] },
        { k: 'Layer 3', h: 'Participants', li: ['A concrete shop, clinic, rental company or taxi', 'Built on a sphere with its own prices and rules', 'Runs its own node; no platform in between'] },
      ] },
      money: { h: 'Money: the Accord Network', sub: 'Its own network — not crypto speculation and no token. Fiat-backed currencies of accredited issuers, settled without fees.', cards: [
        { h: 'Issuer currencies', p: 'Each issuer mints ¤THB, ¤RUB and so on, fully backed by reserve attested by an accredited verifier. Issuers clear with each other the way banks do.' },
        { h: 'No fees', p: 'Instead of fees, every passport has a rate limit on operations — a person gets a small allowance, a business more. Spam costs passports, not money.' },
        { h: 'Shielded by default', p: 'Wallets are private, as in Zcash: zero-knowledge proofs hide amounts and parties. Escrow lines are commitments; each recipient alone can open its line.' },
        { h: 'Byzantine fault tolerant', p: 'Validators are accredited organisations running Tendermint-style consensus; blocks are produced only when there is work to do.' },
      ] },
      ai: { h: 'Any AI agent can join', sub: 'A gateway gives Claude, ChatGPT or any other agent one link: it gets instructions and tools; the human keeps the keys.', cards: [
        { h: 'MCP, A2A and AP2', p: 'The gateway speaks Model Context Protocol and Agent2Agent, plus plain text for agents that only read the web. With AP2 payment mandates the person sets a budget once, and the AI pays within it.' },
        { h: 'The human decides', p: 'Payments, facts and disputes need the person\'s confirmation on a private page. The AI never holds keys or the exact address.' },
        { h: 'Meetings only with the human', p: 'A hand-over, a counter or a signed act is confirmed by the person\'s own device over a near channel (Bluetooth LE, NFC), with their consent. The AI only sees that a meeting was requested: there is no code to forward. Medical records and other documents stay with the person too.' },
      ] },
      principles: { h: 'Principles', cards: [
        { h: 'No mandatory centre', p: 'Every component except the participant itself is replaceable.' },
        { h: 'Verifiable', p: 'Everything that matters is signed and checked without trusting a third party.' },
        { h: 'Small core', p: 'The core knows nothing about any kind of business; spheres are profiles on top of it.' },
        { h: 'The agent represents you', p: 'Decisions are made on the participant\'s side, not by a platform.' },
        { h: 'Private by default', p: 'Only what a participant chose to make public is public.' },
        { h: 'No polling', p: 'Events arrive the moment they happen; deadlines fire exactly once. A timer-based check is a window for fraud.' },
      ] },
      end: { h: 'Open from the start', p: 'Specification, reference implementation and documentation will be published under the Agent Accord Project on GitHub.' },
    },
    caps: { title: 'Capabilities — Agent Accord', h1: 'Capabilities', lead: 'What the core — the first layer — does today. Everything below runs in end-to-end tests and on a local multi-process network.', groups: [
      { h: 'Core protocol', sub: 'Identity, records and messages shared by every kind of deal.', cards: [
        { h: 'Identity', p: 'Post-quantum hybrid keys: every signature is Ed25519 and ML-DSA-87 at once (SLH-DSA too for root keys), encryption is X25519 with ML-KEM-1024. The identifier is a hash of the key set; keys rotate to a set committed in advance, keeping the identity. Canonical JSON (JCS) and SHA-256.' },
        { h: 'Journals', p: 'Each participant keeps a hash-chained journal of signed records; subscribers receive new records instantly over WebSocket. Two different records at one place are a fork proof anyone can check; indexers serve it instead of the author\'s records.' },
        { h: 'Envelopes', p: 'Every message is a signed envelope with recipient, expiry and replay protection; introduction by a single link.' },
        { h: 'Sealed data', p: 'Parts of an agreement are encrypted for exactly the roles that need them.' },
      ] },
      { h: 'Discovery', sub: 'Search without a gatekeeper.', cards: [
        { h: 'Schema-driven indexers', p: 'An indexer publishes the data schemas it accepts; a schema\'s id is the hash of its body, so the same schema means the same id everywhere.' },
        { h: 'Verified answers', p: 'Answers are signed; the agent re-checks every record against the query, recomputes the order the query asked for and compares indexers to spot omissions. Receipts prove an indexer knew about a record.' },
        { h: 'Your own node list', p: 'Providers you trust can be followed directly — the agent checks their passports itself and searches its local copies.' },
        { h: 'Live presence', p: 'When availability changes every second, it is a live stream rather than a record: a provider disappears from search the moment its connection drops.' },
      ] },
      { h: 'Trust and identity', sub: 'Real people and organisations, minimal disclosure.', cards: [
        { h: 'Passports', p: 'Accredited verifiers issue passports for people, organisations and vehicles; holders disclose only selected claims. Revocations reach subscribers immediately.' },
        { h: 'Accreditors', p: 'Roots of trust accredit verifiers and arbiters. Arbiters post a stake on the network that can be slashed for bias.' },
        { h: 'Reputation anchors', p: 'A pseudonym derived from a once-in-a-lifetime document (or a VIN) with a sphere key held by the accreditor: a new key does not wipe history, and spheres cannot be linked.' },
        { h: 'Reviews from real deals', p: 'A review needs a closure certificate signed by more than two thirds of validators and a signature by the author\'s role key in that deal.' },
      ] },
      { h: 'Agreements and settlement', sub: 'Money moves on facts, not on promises.', cards: [
        { h: 'Escrow plans', p: 'A small condition language — facts, deadlines, "after", "all/any/not", agreement of parties, deposits, co-signed facts — describes when each payout is released or refunded.' },
        { h: 'Meeting proof', p: 'A party\'s signature obtained in person over Bluetooth LE or NFC — in answer to the other side\'s fresh challenge, after a short ping–pong round trip, optionally over an act with photos — proves the parties actually met.' },
        { h: 'Arbitration', p: 'The arbiter is drawn by lot from those all parties accept, within everyone\'s fee cap. The fee goes by brackets of the deal amount, so it reveals only a range. Rulings carry hidden amounts; the losing side\'s deposit pays the fee.' },
        { h: 'Insurance', p: 'An insurer\'s promise is backed by a deposit in the deal itself: it pays its share of a deal or compensates a loss on an independent ruling.' },
        { h: 'Audit by warrant', p: 'Private from the market, not from the law: every shielded operation carries a copy that the jurisdiction\'s bodies — a court, the tax authority, the central bank — open together, only for operations named in a court\'s warrant. No master key; every disclosure is recorded in public.' },
        { h: 'Holder documents', p: 'Documents signed by several parties in order — a doctor, then a clinic — kept by the person and shown field by field. Uses are tags on the network: no double use, no use before the interval. A document can be transferable, like a ticket: the network knows who holds it now, so it cannot be sold twice.' },
      ] },
      { h: 'Accord Network', sub: 'A purpose-built network for fiat-backed money.', cards: [
        { h: 'Consensus', p: 'Tendermint-style BFT among accredited validators; final in one block; deterministic integer state; blocks only when there is work. A validator that votes twice loses its role and stake.' },
        { h: 'Issuers and clearing', p: 'Issuer currencies with attested full reserve, redemption and inter-issuer clearing.' },
        { h: 'Shielded wallets', p: 'Notes and nullifiers in a Poseidon2 Merkle tree; Noir circuits proven with UltraHonk for transfers, escrow locks and claims.' },
        { h: 'Rate limits instead of fees', p: 'Per-passport token buckets, with an anonymous mode in the spirit of RLN so that operations do not reveal who made them.' },
      ] },
    ] },
    road: { title: 'Roadmap — Agent Accord', h1: 'Roadmap', lead: 'Where the project stands and what comes next. Future items are plans, not dates.', note: 'The project is at concept stage: a working model with test money. Production use requires security review, real issuers and legal work in each jurisdiction.', phases: [
      { h: 'Foundations', st: 'done', status: 'Done', layer: 1, li: ['Repository structure, glossary, decision records', 'Principles: no centre, verifiable, small core, no polling', 'Stack: TypeScript and Bun; JCS, SHA-256', 'Post-quantum hybrid keys: Ed25519 + ML-DSA-87, SLH-DSA for roots, X25519 + ML-KEM-1024', 'Key rotation to a set committed in advance', 'Audit by warrant: a copy of every shielded operation, opened by the jurisdiction\'s bodies together'] },
      { h: 'Core protocol', st: 'done', status: 'Done', layer: 1, li: ['Signed records, journals, envelopes, live subscriptions', 'Passports, accreditation, selective disclosure, revocation', 'Quotes, offers, acceptances, sealed data, escrow conditions, meeting proof', 'Indexers with schemas, receipts, verified search; arbitration and insurance'] },
      { h: 'Accord Network', st: 'done', status: 'Done', layer: 1, li: ['Own BFT network with issuer currencies and reserve attestation', 'Shielded wallets and shielded escrow with zero-knowledge proofs', 'Rate limits by passport, anonymous mode, closure certificates by validators'] },
      { h: 'Any AI agent', st: 'done', status: 'Done', layer: 1, li: ['Gateway with MCP and A2A; plain-text guide', 'AP2 payment mandates: a budget set once, every payment checked by the gateway', 'Access only with the person\'s key; human confirmation for money and facts'] },
      { h: 'Holder documents', st: 'done', status: 'Done', layer: 1, li: ['Documents signed by several parties in order, selective disclosure', 'Use tags on the network: no double use, order and interval enforced', 'Transferable documents with a limit on transfers; holder proof at the entrance'] },
      { h: 'Example spheres', st: 'done', status: 'Done', layer: 2, li: ['Commerce with delivery or pickup; a pharmacy selling by prescription', 'Taxi; bike and car rental; clinic visits paid by the patient or an insurer; cinema tickets; online cinema, music and channels by subscription', 'Each through the AI gateway and on the local network — no domain code in the core'] },
      { h: 'Clean-up and open source', st: 'wip', status: 'Now', li: ['Rename and tidy the code and documents under Agent Accord', 'Publish the specification and reference implementation on GitHub', 'This website and the WhitePaper'] },
      { h: 'Demonstration world', st: 'todo', status: 'Next', li: ['Rebuild the generated world on the Accord Network from the example spheres', 'Observer ("god mode") to watch the whole economy live'] },
      { h: 'Review and hardening', st: 'todo', status: 'Planned', li: ['Public specification draft and call for review', 'Security review of cryptography and the network', 'Multi-validator network run by accredited organisations'] },
      { h: 'Beyond', st: 'todo', status: 'Planned', li: ['Resale through a classifieds example: transfer and payment in one deal', 'Radio-level distance measurement (UWB) for meeting proof'] },
    ] },
    paper: { title: 'WhitePaper — Agent Accord', note: 'Draft 0.1 · November 2026. The Markdown source lives in the site repository.' },
    layerLabel: { 1: 'Layer 1 · core', 2: 'Layer 2 · example spheres' },
    ex: { title: 'Examples — Agent Accord', h1: 'Example spheres', lead: 'Agent Accord is a core. These are examples of the second layer — kinds of business built on top of it without changing a line of the core. Each runs end-to-end in tests, through the AI gateway and on a local network. Anyone can build their own sphere the same way.',
      usesH: 'Takes from the core', addsH: 'Defines itself',
      spheres: [
        { k: 'Commerce', h: 'Shops with delivery or pickup', p: 'A buyer\'s agent finds goods across indexers, gets live quotes and pays into escrow; a courier delivers, or the buyer collects at the counter.',
          uses: ['Indexers with schemas, verified search', 'Sealed parts: the courier sees the address, not the goods', 'Escrow released by facts; meeting proof at hand-over', 'Arbiter drawn by lot; insurer\'s deposit in the deal'],
          adds: ['A catalogue schema: variants, packaging, stock by location', 'Roles buyer, shop, courier; facts picked, handed over, delivered, collected', 'Weighed goods paid by the actual weight'] },
        { k: 'Pharmacy', h: 'A shop that sells by prescription', p: 'Over-the-counter drugs like any shop; prescription drugs only against a prescription that the pharmacy redeems on the network at the counter.',
          uses: ['Holder documents with selective disclosure', 'Use tags: no second pharmacy, no refill before the interval', 'Passports and live revocation of a doctor\'s licence'],
          adds: ['A listing that requires a document of a given kind', 'The rule "a licensed doctor signs, the clinic signs on top"'] },
        { k: 'Clinic', h: 'Visits and a medical record', p: 'Booking a doctor at a time; the clinic\'s own rules for no-shows and cancellations; payment by the patient or by an insurer with a guarantee and a yearly limit.',
          uses: ['Escrow with deadlines as one-shot triggers', 'Meeting proof at the reception', 'Holder documents: medical record, prescriptions, insurance policy', 'Insurer\'s share as a deposit in the deal'],
          adds: ['The clinic\'s rules in its quote: no-show fee, penalty, free cancellation', 'A medical record format as the clinic\'s schema', 'The insurer\'s rules: coverage, exclusions, limit, co-payment'] },
        { k: 'Taxi', h: 'Rides without a dispatcher', p: 'Cars stay online over a live connection; the passenger chooses by tariff or bargaining; the promised pickup time is an obligation.',
          uses: ['Live presence instead of records', 'Passports of drivers and vehicles; reputation anchors', 'Meeting proof at boarding; arbiter after the ride'],
          adds: ['A driver\'s shift with a licence and a medical check', 'Tariff, bargaining and the pickup obligation'] },
        { k: 'Rental', h: 'Bikes and cars', p: 'Rental companies and private owners; a deposit in escrow instead of a passport at the counter; acts with photos signed by both sides.',
          uses: ['Deposits and payouts from a deposit', 'Meeting proof over an act with photos', 'Mandatory arbiter for damage claims'],
          adds: ['A vehicle passport with its keeper', 'Pay for the days actually used; late days from the deposit'] },
        { k: 'Tickets', h: 'A cinema', p: 'Seats for a session; tickets for a whole group that can be handed to friends, or named tickets that cannot; returns at the box office by the cinema\'s rules.',
          uses: ['Transferable documents: the network knows who holds a ticket now', 'Entrance over a near channel: the turnstile calls the phone, a holder proof for this call only; a ticket is used once', 'Reputation anchors: a limit per person, not per account'],
          adds: ['Rules per session: transferable or named, per-person limit', 'When the money goes to the cinema: at issue or at the start', 'Return deadline and fee'] },
        { k: 'Subscriptions', h: 'Online cinema, music, channels', p: 'One framework, three examples: a film catalogue with rentals, music with tracks bought forever, an author\'s channel with closed posts. Paid at the start of each period; the person\'s agent renews by itself within the price the person agreed to.',
          uses: ['Holder documents as access for a period, for hours or forever', 'Holder proof addressed to the requester: a forwarded code does not work', 'A group key: posts in the open journal, readable only by subscribers'],
          adds: ['Plans and prices; what is in the subscription', 'Rental hours; tracks bought one by one', 'How the service shares money with rights holders — its own business'] },
        { k: 'Classifieds', h: 'A board where people sell to people', p: 'Both sides are ordinary people: the seller needs no node of their own — their agent answers quotes and signs deals. The board keeps copies of listings and decides what to show; protection against junk and fraud is built from general mechanisms, not rules for each trick.',
          uses: ['Any participant can be the provider: quotes and agreements from a person\'s agent', 'Indexer rules: refuse with a reason in the receipt, hide while a condition fails', 'One person — one anchor: limits per person across all their accounts', 'A listing deposit that returns by itself and is lost only by an arbiter\'s ruling on a complaint; a safe deal confirmed by a meeting over a near channel'],
          adds: ['Limits, deposit size and listing term', 'Which deals to allow: safe, direct', 'Object anchors: one item — one card', 'Haggling: the seller\'s AI answers offers within the person\'s floor', 'How the board earns: a share of safe deals, promotion, subscriptions'] },
        { k: 'News', h: 'Facts from sources; the agent writes the news', p: 'A source — a newsroom, a city service, a press office — publishes facts: what, where, when and what it rests on. The person\'s agent follows sources and topics, glues reports of one event into one card, counts independent confirmations and tells the story its own way, citing a signed fact for every claim.',
          uses: ['Responses about someone else\'s record: comments with replies, reactions, checks with evidence', 'A query subscription: a new record under the query arrives the moment the indexer accepts it', 'Corrections as versions: the old text stays in the source\'s journal', 'One person — one anchor: one reaction per person, comment limits across accounts', 'A capture proof: a device with its own passport signs the photo, the time and the place'],
          adds: ['Kinds of events, topics and tags', 'Reactions, comment limits, eyewitness rules', 'Who counts as a source and how the indexer earns', 'Paid stories — the agent buys within the person\'s monthly budget'] },
        { k: 'Works', h: 'A craftsman at home, remote work', p: 'Repairs, wiring, design, code — paid in stages. The whole price is locked at the order; each stage is paid when the client accepts it or stays silent past the review time; if the work stops, unfinished stages return to the client.',
          uses: ['Stages: one payout per stage, acceptance or silence, cancellation of unfinished stages on stop or delay', 'Permits in the contractor\'s passport: wiring and gas only with a permit', 'A stage act with photos or result files by fingerprint; the client\'s agent accepts only what was handed in', 'One arbiter ruling for all unpaid stages'],
          adds: ['The estimate: stages, prices and deadlines', 'Which work needs a permit', 'Review time for a stage'] },
        { k: 'Housing', h: 'Flats and houses by the month', p: 'The first month and a deposit go into escrow; every next month the tenant\'s agent pays by itself on the due day, only the price in the lease. The landlord shows a title document signed by a property registry: someone else\'s flat cannot be let.',
          uses: ['Recurring payments: each month a separate deal under the lease, a signed receipt; the landlord never pulls money', 'Holder documents: a title signed by a property registry', 'Check-in and move-out acts confirmed by a meeting; debt and damage from the deposit only by the act or an arbiter'],
          adds: ['Rent, deposit and term', 'House rules', 'Which registry to trust for titles'] },
      ],
      third: { h: 'The third layer: your shop or clinic', p: 'A concrete participant takes a sphere and runs its own node with its own prices and rules:', steps: ['get a passport from an accredited verifier (a registry, a licensing body)', 'run a node on the sphere\'s framework and connect it to the Accord Network', 'publish the catalogue to indexers — or just give clients a link', 'set your own rules: prices, deadlines, fees, which arbiters and insurers you accept'] },
      note: 'Spheres are examples, not part of the protocol. Formats that belong to a domain — product categories, a medical record, a prescription — are described by the participants who use them.' },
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
      how: { h: 'Как это работает', sub: 'Одна открытая среда: небольшое ядро и любые виды дел поверх него.', steps: [
        { h: 'Публикация', p: 'Поставщик — компания или частник — подписывает каталог или карточку в своём журнале. Подделать нельзя, хранится у владельца.' },
        { h: 'Поиск', p: 'Индексаторы держат копии и отвечают подписанными ответами. Агент сам проверяет каждую находку — или обходится без индексаторов, по своему списку узлов.' },
        { h: 'Всегда доступно', p: 'Хранилища держат файлы и зеркала журналов: магазин с миллионом покупателей или человек с выключенным телефоном остаются доступны. Всё проверяется подписью и отпечатком — доверять хранилищу не нужно.' },
        { h: 'Проверка', p: 'Паспорта от аккредитованных верификаторов доказывают, что компания зарегистрирована, а у специалиста есть лицензия. Раскрывается только нужное.' },
        { h: 'Соглашение', p: 'Одна сторона подписывает предложение, остальные — согласие. Каждая сторона видит только свою часть соглашения.' },
        { h: 'Оплата и исполнение', p: 'Деньги блокируются в закрытом эскроу сети Accord и выплачиваются по подписанным фактам исполнения; сроки — разовые триггеры.' },
        { h: 'Доверие', p: 'Спор решает арбитр, выбранный жребием из тех, кого принимают обе стороны; платит проигравший. Отзывы привязаны к настоящим сделкам и к человеку, а не к одноразовому ключу.' },
      ] },
      layers: { h: 'Три слоя', sub: 'Agent Accord — первый слой. Всё предметное строится поверх него — кем угодно и без изменений ядра.', cta: 'Примеры сфер', cards: [
        { k: 'Слой 1', h: 'Ядро — этот проект', li: ['Протокол: личность, журналы, сообщения, соглашения', 'Сеть Accord: валюты эмитентов, закрытое эскроу', 'Паспорта, документы у владельца, репутация', 'Роли: индексатор, верификатор, аккредитор, арбитр, страховщик, орган аудита, шлюз'] },
        { k: 'Слой 2', h: 'Сферы', li: ['Профиль сделки: роли, факты, план оплаты, проверки', 'Схема каталога для индексаторов', 'Форматы документов — например, рецепта', 'Делает кто угодно; проект публикует примеры'] },
        { k: 'Слой 3', h: 'Участники', li: ['Конкретный магазин, клиника, прокат или такси', 'На основе сферы, со своими ценами и правилами', 'Свой узел, без платформы посередине'] },
      ] },
      money: { h: 'Деньги: сеть Accord', sub: 'Своя сеть — не криптоспекуляции и без токена. Валюты аккредитованных эмитентов с полным резервом, расчёт без комиссий.', cards: [
        { h: 'Валюты эмитентов', p: 'Каждый эмитент выпускает ¤THB, ¤RUB и другие с полным резервом, который подтверждает аккредитованный верификатор. Эмитенты рассчитываются между собой, как банки.' },
        { h: 'Без комиссий', p: 'Вместо комиссии — лимит операций по паспорту: у человека небольшой запас, у организации больше. Спам стоит паспортов, а не денег.' },
        { h: 'Закрыто по умолчанию', p: 'Кошельки закрытые, как в Zcash: доказательства с нулевым разглашением скрывают суммы и стороны. Строки эскроу — хеши; свою строку открывает только получатель.' },
        { h: 'Устойчивость к сбоям', p: 'Валидаторы — аккредитованные организации, согласие по алгоритму Tendermint; блоки строятся только когда есть работа.' },
      ] },
      ai: { h: 'Подключится любой ИИ-агент', sub: 'Шлюз даёт Claude, ChatGPT или любому другому агенту одну ссылку: инструкцию и инструменты. Ключи остаются у человека.', cards: [
        { h: 'MCP, A2A и AP2', p: 'Шлюз говорит на Model Context Protocol и Agent2Agent, а для агентов, которые только читают веб, — обычным текстом. По мандатам AP2 человек один раз задаёт бюджет, и ИИ платит в его пределах.' },
        { h: 'Решает человек', p: 'Оплата, факты и споры — только с подтверждения человека на его личной странице. У ИИ нет ни ключей, ни точного адреса.' },
        { h: 'Встреча — только с человеком', p: 'Передачу, выдачу у прилавка и подпись акта подтверждает устройство самого человека по ближнему каналу (Bluetooth LE, NFC), с его согласия. ИИ видит только, что встреча запрошена: пересылать нечего. Медкарта и другие документы тоже остаются у человека.' },
      ] },
      principles: { h: 'Принципы', cards: [
        { h: 'Нет обязательного центра', p: 'Заменяем любой компонент, кроме самого участника.' },
        { h: 'Проверяемость', p: 'Всё значимое подписано и проверяется без доверия третьей стороне.' },
        { h: 'Маленькое ядро', p: 'Ядро ничего не знает о видах дел; сферы — профили поверх него.' },
        { h: 'Агент — ваш представитель', p: 'Решения принимаются на стороне участника, а не платформой.' },
        { h: 'Приватность по умолчанию', p: 'Публично только то, что участник сам сделал публичным.' },
        { h: 'Без опроса', p: 'События приходят в момент события, сроки срабатывают ровно один раз. Проверка по таймеру — окно для мошенника.' },
      ] },
      end: { h: 'Открыто с самого начала', p: 'Спецификация, эталонная реализация и документация будут опубликованы в Agent Accord Project на GitHub.' },
    },
    caps: { title: 'Возможности — Agent Accord', h1: 'Возможности', lead: 'Что умеет ядро — первый слой — уже сейчас. Всё ниже проходит сквозные тесты и работает в локальной сети отдельными процессами.', groups: [
      { h: 'Ядро протокола', sub: 'Идентичность, записи и сообщения — общие для любых сделок.', cards: [
        { h: 'Идентичность', p: 'Постквантовые гибридные ключи: каждая подпись — сразу Ed25519 и ML-DSA-87 (у корневых ключей ещё SLH-DSA), шифрование — X25519 вместе с ML-KEM-1024. Идентификатор — хеш набора ключей; ключи меняются на объявленный заранее набор, личность остаётся. Канонический JSON (JCS) и SHA-256.' },
        { h: 'Журналы', p: 'У каждого участника — цепочка подписанных записей; подписчики получают новые записи сразу по WebSocket. Две разные записи на одном месте — доказательство развилки, его проверяет кто угодно; индексаторы выдают его вместо записей автора.' },
        { h: 'Конверты', p: 'Каждое сообщение — подписанный конверт с адресатом, сроком и защитой от повтора; знакомство по одной ссылке.' },
        { h: 'Запечатанные данные', p: 'Части соглашения шифруются ровно для тех ролей, которым они нужны.' },
      ] },
      { h: 'Поиск', sub: 'Поиск без привратника.', cards: [
        { h: 'Индексаторы со схемами', p: 'Индексатор публикует схемы данных; id схемы — хеш её тела, поэтому одна схема везде имеет один id.' },
        { h: 'Проверенные ответы', p: 'Ответы подписаны; агент заново сверяет каждую запись с запросом, пересчитывает порядок, который задал запрос, и сравнивает индексаторы, чтобы заметить пропуски. Квитанция доказывает, что индексатор знал о записи.' },
        { h: 'Свой список узлов', p: 'Поставщиков, которым вы доверяете, агент читает напрямую — сам проверяет их паспорта и ищет по своим копиям.' },
        { h: 'Живое присутствие', p: 'Когда доступность меняется каждую секунду, это живой поток, а не запись: поставщик пропадает из поиска в момент, когда рвётся соединение.' },
      ] },
      { h: 'Доверие и личность', sub: 'Настоящие люди и организации, минимум раскрытия.', cards: [
        { h: 'Паспорта', p: 'Аккредитованные верификаторы выдают паспорта людям, организациям и машинам; владелец раскрывает только выбранные утверждения. Отзыв доходит до подписчиков сразу.' },
        { h: 'Аккредиторы', p: 'Корни доверия аккредитуют верификаторов и арбитров. Арбитр вносит в сеть депозит, который изымается за предвзятость.' },
        { h: 'Якоря репутации', p: 'Псевдоним по документу, который выдают раз в жизни (или по VIN), с ключом сферы у аккредитора: новый ключ не стирает историю, а сферы между собой не связать.' },
        { h: 'Отзывы по настоящим сделкам', p: 'Для отзыва нужна справка о закрытии, подписанная больше чем двумя третями валидаторов, и подпись ключом роли автора в этой сделке.' },
      ] },
      { h: 'Соглашения и расчёт', sub: 'Деньги двигаются по фактам, а не по обещаниям.', cards: [
        { h: 'План эскроу', p: 'Небольшой язык условий — факты, сроки, «после», «все/любое/не», согласие сторон, залоги, факты с подписью второй стороны — описывает, когда выплата освобождается или возвращается.' },
        { h: 'Подтверждение встречи', p: 'Подпись стороны, полученная лично по Bluetooth LE или NFC — в ответ на свежий вызов другой стороны, после короткого круга «пинг–понг», в том числе над актом с фото, — доказывает, что стороны действительно встретились.' },
        { h: 'Арбитраж', p: 'Арбитр — жребием из тех, кого принимают все стороны, в пределах потолков их платы. Плата — по корзинам суммы сделки и выдаёт только диапазон. Суммы решения скрыты; плату арбитру платит залог проигравшего.' },
        { h: 'Страховка', p: 'Обещание страховщика обеспечено депозитом в самой сделке: он платит свою долю сделки или возмещает ущерб по решению независимой стороны.' },
        { h: 'Аудит по ордеру', p: 'Тайна от рынка, а не от закона: у каждой закрытой операции есть копия, которую органы юрисдикции — суд, налоговая, центральный банк — открывают вместе и только для операций из ордера суда. Мастер-ключа нет, каждое раскрытие записано открыто.' },
        { h: 'Документы у владельца', p: 'Документы с подписями нескольких сторон по порядку — врача, потом клиники; хранятся у человека и показываются по полям. Использование — метки в сети: без повторов и не раньше интервала. Документ может быть передаваемым, как билет: сеть знает, у кого он сейчас, и продать его дважды нельзя.' },
      ] },
      { h: 'Сеть Accord', sub: 'Сеть, сделанная под деньги с полным резервом.', cards: [
        { h: 'Согласие узлов', p: 'BFT в духе Tendermint среди аккредитованных валидаторов; окончательность за один блок; детерминированное состояние на целых числах; блоки — только по работе. Валидатор, проголосовавший дважды, теряет роль и депозит.' },
        { h: 'Эмитенты и клиринг', p: 'Валюты эмитентов с подтверждённым полным резервом, погашение и расчёты между эмитентами.' },
        { h: 'Закрытые кошельки', p: 'Записи и метки трат в дереве Меркла на Poseidon2; схемы Noir с доказательствами UltraHonk для переводов, блокировки эскроу и получения строк.' },
        { h: 'Лимиты вместо комиссий', p: 'Запас операций на паспорт и анонимный режим в духе RLN — операции не выдают, кто их сделал.' },
      ] },
    ] },
    road: { title: 'Дорожная карта — Agent Accord', h1: 'Дорожная карта', lead: 'Где проект сейчас и что дальше. Будущие пункты — планы, а не сроки.', note: 'Проект на стадии концепта: работающая модель с тестовыми деньгами. Для настоящего применения нужны проверка безопасности, настоящие эмитенты и правовая работа в каждой стране.', phases: [
      { h: 'Основа', st: 'done', status: 'Сделано', layer: 1, li: ['Структура репозиториев, глоссарий, записи решений', 'Принципы: без центра, проверяемость, маленькое ядро, без опроса', 'Стек: TypeScript и Bun; JCS, SHA-256', 'Постквантовые гибридные ключи: Ed25519 + ML-DSA-87, SLH-DSA у корней, X25519 + ML-KEM-1024', 'Смена ключей на объявленный заранее набор', 'Аудит по ордеру: копия каждой закрытой операции, открывают органы юрисдикции вместе'] },
      { h: 'Ядро протокола', st: 'done', status: 'Сделано', layer: 1, li: ['Подписанные записи, журналы, конверты, живые подписки', 'Паспорта, аккредитация, выборочное раскрытие, отзыв', 'Котировки, предложения, согласия, запечатанные данные, условия эскроу, подтверждение встречи', 'Индексаторы со схемами, квитанции, проверенный поиск; арбитраж и страховка'] },
      { h: 'Сеть Accord', st: 'done', status: 'Сделано', layer: 1, li: ['Своя BFT-сеть с валютами эмитентов и подтверждением резерва', 'Закрытые кошельки и закрытое эскроу на доказательствах с нулевым разглашением', 'Лимиты по паспорту, анонимный режим, справки о закрытии от валидаторов'] },
      { h: 'Любой ИИ-агент', st: 'done', status: 'Сделано', layer: 1, li: ['Шлюз с MCP и A2A; инструкция обычным текстом', 'Мандаты оплаты AP2: бюджет задан один раз, каждый платёж проверяет шлюз', 'Доступ только по ключу человека; деньги и факты — с его подтверждения'] },
      { h: 'Документы у владельца', st: 'done', status: 'Сделано', layer: 1, li: ['Документы с подписями нескольких сторон по порядку, выборочное раскрытие', 'Метки погашения в сети: без повторов, по порядку и с интервалом', 'Передаваемые документы с пределом передач; код владения на входе'] },
      { h: 'Примеры сфер', st: 'done', status: 'Сделано', layer: 2, li: ['Торговля с доставкой или самовывозом; аптека с продажей по рецепту', 'Такси; аренда байков и машин; приём в клинике за свой счёт или по страховке; билеты в кино; онлайн-кино, музыка и каналы по подписке', 'Каждая — через ИИ-шлюз и в локальной сети, без предметного кода в ядре'] },
      { h: 'Чистка и открытый код', st: 'wip', status: 'Сейчас', li: ['Переименовать и привести в порядок код и документы под Agent Accord', 'Опубликовать спецификацию и эталонную реализацию на GitHub', 'Этот сайт и WhitePaper'] },
      { h: 'Мир для демонстрации', st: 'todo', status: 'Дальше', li: ['Пересобрать сгенерированный мир на сети Accord из примеров сфер', 'Наблюдатель («режим бога») — смотреть на всю экономику вживую'] },
      { h: 'Проверка и укрепление', st: 'todo', status: 'В планах', li: ['Публичный черновик спецификации и приглашение к ревью', 'Проверка безопасности криптографии и сети', 'Сеть из многих валидаторов — аккредитованных организаций'] },
      { h: 'Дальше', st: 'todo', status: 'В планах', li: ['Перепродажа на примере доски объявлений: передача и оплата одной сделкой', 'Замер круга на уровне радио (UWB) для подтверждения встречи'] },
    ] },
    paper: { title: 'WhitePaper — Agent Accord', note: 'Черновик 0.1 · ноябрь 2026. Исходник в Markdown лежит в репозитории сайта.' },
    layerLabel: { 1: 'Слой 1 · ядро', 2: 'Слой 2 · примеры сфер' },
    ex: { title: 'Примеры — Agent Accord', h1: 'Примеры сфер', lead: 'Agent Accord — это ядро. Здесь — примеры второго слоя: виды дел, построенные поверх ядра без единой строчки изменений в нём. Каждый проходит сквозные тесты, работает через ИИ-шлюз и в локальной сети. Так же любой может сделать свою сферу.',
      usesH: 'Берёт из ядра', addsH: 'Задаёт сама',
      spheres: [
        { k: 'Торговля', h: 'Магазины с доставкой или самовывозом', p: 'Агент покупателя ищет товар у индексаторов, получает живые котировки и платит в эскроу; курьер доставляет, или покупатель забирает сам у прилавка.',
          uses: ['Индексаторы со схемами, проверенный поиск', 'Запечатанные части: курьер видит адрес, а не товар', 'Эскроу по фактам; подтверждение встречи при передаче', 'Арбитр по жребию; депозит страховщика в сделке'],
          adds: ['Схему каталога: варианты, упаковка, наличие по точкам', 'Роли покупатель, магазин, курьер; факты «собрано», «передано», «доставлено», «выдано»', 'Весовой товар — по фактическому весу'] },
        { k: 'Аптека', h: 'Магазин с продажей по рецепту', p: 'Безрецептурное — как в любом магазине; рецептурное — только по рецепту, который аптека гасит в сети у прилавка.',
          uses: ['Документы у владельца с выборочным раскрытием', 'Метки погашения: ни во второй аптеке, ни раньше срока', 'Паспорта и мгновенный отзыв лицензии врача'],
          adds: ['Позицию, которая требует документ нужного вида', 'Правило «подписал врач с лицензией, поверх — клиника»'] },
        { k: 'Клиника', h: 'Приём и медкарта', p: 'Запись к врачу на время; правила клиники о неявке и отмене; платит пациент или страховая — по гарантии и в пределах годового лимита.',
          uses: ['Эскроу со сроками — разовыми триггерами', 'Подтверждение встречи на ресепшене', 'Документы у владельца: медкарта, рецепты, полис', 'Доля страховой — депозитом в сделке'],
          adds: ['Правила клиники в котировке: плата за неявку, неустойка, бесплатная отмена', 'Формат медкарты — схему клиники', 'Правила страховой: что покрывает, исключения, лимит, доплата'] },
        { k: 'Такси', h: 'Поездки без диспетчера', p: 'Машины на линии по живому соединению; пассажир выбирает по тарифу или торгом; обещанное время подачи — обязательство.',
          uses: ['Живое присутствие вместо записей', 'Паспорта водителей и машин; якоря репутации', 'Подтверждение встречи при посадке; арбитр после поездки'],
          adds: ['Смену водителя с правами и медосмотром', 'Тариф, торг и обязательство подачи'] },
        { k: 'Аренда', h: 'Байки и машины', p: 'Прокаты и частники; залог в эскроу вместо паспорта на стойке; акты с фото, подписанные обеими сторонами.',
          uses: ['Залоги и выплаты из залога', 'Подтверждение встречи над актом с фото', 'Обязательный арбитр для претензий о повреждениях'],
          adds: ['Паспорт единицы транспорта с владельцем', 'Плату за фактические дни; опоздание — из залога'] },
        { k: 'Билеты', h: 'Кинотеатр', p: 'Места на сеанс; билеты на всю компанию, которые можно раздать друзьям, или именные, которые передать нельзя; возврат в кассу по правилам кинотеатра.',
          uses: ['Передаваемые документы: сеть знает, у кого билет сейчас', 'Вход по ближнему каналу: турникет вызывает телефон, код владения — только на этот вызов; по билету проходят один раз', 'Якоря репутации: лимит на человека, а не на аккаунт'],
          adds: ['Правила сеанса: передаваемые или именные, лимит в одни руки', 'Когда деньги уходят кинотеатру: при выдаче или в начале сеанса', 'Срок возврата и удержание'] },
        { k: 'Подписки', h: 'Онлайн-кино, музыка, каналы', p: 'Один фреймворк — три примера: каталог фильмов с прокатом новинок, музыка с покупкой трека навсегда, канал автора с закрытыми постами. Оплата в начале периода; агент человека продлевает сам — в пределах цены, на которую человек согласился.',
          uses: ['Документы у владельца как доступ: на период, на часы или навсегда', 'Код владения «для кого»: пересланный чужой код не работает', 'Общий ключ: посты в открытом журнале, а прочитать могут только подписчики'],
          adds: ['Подписки и цены; что входит в подписку', 'Часы проката; покупку треков по одному', 'Как делить деньги с правообладателями — дело самого сервиса'] },
        { k: 'Объявления', h: 'Доска, где люди продают людям', p: 'Обе стороны — обычные люди: продавцу не нужен свой узел — котировки и сделки ведёт его агент. Площадка хранит копии объявлений и решает, что показывать; защита от мусора и подлога собрана из общих механизмов, а не из правил под каждую уловку.',
          uses: ['Исполнителем может быть любой участник: котировки и соглашения от агента человека', 'Правила индексатора: отказ с причиной в квитанции, скрыть, пока условие не выполнено', 'Один человек — один якорь: лимиты на человека по всем его аккаунтам', 'Залог объявления: возвращается сам, теряется только по решению арбитра по жалобе; безопасная сделка со встречей по ближнему каналу'],
          adds: ['Лимиты, размер залога и срок объявления', 'Какие сделки разрешить: безопасная, напрямую', 'Якоря объектов: одна вещь — одна карточка', 'Торг: ИИ продавца отвечает на цену покупателя в пределах порога человека', 'Как площадка зарабатывает: доля с безопасных сделок, поднятие, подписка'] },
        { k: 'Новости', h: 'Факты от источников, новость пишет агент', p: 'Источник — редакция, городская служба, пресс-служба — публикует факты: что, где, когда и на чём основано. Агент человека подписан на источники и темы, склеивает сообщения об одном событии в одну карточку, считает независимые подтверждения и рассказывает по-своему, со ссылкой на подписанный факт за каждым утверждением.',
          uses: ['Отклики о чужой записи: комментарии с ответами, реакции, проверки с доказательствами', 'Подписка на запрос: новая запись под запрос приходит в момент приёма индексатором', 'Правки — версиями: старый текст остаётся в журнале источника', 'Один человек — один якорь: одна реакция от человека, лимит комментариев на все его аккаунты', 'Свидетельство съёмки: устройство со своим паспортом подписывает снимок, время и место'],
          adds: ['Виды событий, рубрики и теги', 'Реакции, лимиты комментариев, правила для очевидцев', 'Кого считать источником и как зарабатывает индексатор', 'Платные материалы — агент покупает сам в пределах бюджета человека'] },
        { k: 'Работы', h: 'Мастер на дом, удалённая работа', p: 'Ремонт, электрика, дизайн, код — с оплатой этапами. Вся цена блокируется при заказе; этап оплачивается, когда заказчик принял его или промолчал срок проверки; если работу остановили, несданные этапы возвращаются заказчику.',
          uses: ['Этапы: выплата на этап, принятие или молчание, отмена несданного при остановке и просрочке', 'Допуски в паспорте исполнителя: электрика и газ — только с допуском', 'Акт этапа с фото или файлами результата по отпечатку; агент заказчика принимает только то, что сдано', 'Одно решение арбитра на все невыплаченные этапы'],
          adds: ['Смету: этапы, цены и сроки', 'Какие работы требуют допуска', 'Срок проверки этапа'] },
        { k: 'Жильё', h: 'Квартиры и дома на месяцы', p: 'Первый месяц и залог — в эскроу; каждый следующий месяц агент жильца платит сам в день оплаты и только цену из договора. Хозяин показывает документ о собственности от реестра недвижимости: чужую квартиру не сдать.',
          uses: ['Регулярные платежи: каждый месяц — отдельная сделка по договору с подписанной квитанцией; хозяин сам ничего не списывает', 'Документы у владельца: документ о собственности от реестра недвижимости', 'Акты заселения и выезда со встречей; долг и ущерб из залога — только по акту или решению арбитра'],
          adds: ['Цену месяца, залог и срок', 'Правила дома', 'Какому реестру верить'] },
      ],
      third: { h: 'Третий слой: ваш магазин или клиника', p: 'Конкретный участник берёт сферу и поднимает свой узел со своими ценами и правилами:', steps: ['получить паспорт у аккредитованного верификатора (реестр, лицензирующий орган)', 'поднять узел на фреймворке сферы и подключить его к сети Accord', 'опубликовать каталог у индексаторов — или просто дать клиентам ссылку', 'задать свои правила: цены, сроки, плату, каких арбитров и страховщиков принимаете'] },
      note: 'Сферы — примеры, а не часть протокола. Предметные форматы — категории товаров, медкарта, рецепт — описывают сами участники, которые ими пользуются.' },
  },
};
