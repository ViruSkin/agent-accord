// Page texts of the site; the pages render them with shared templates.

type Card = { k?: string; h: string; p?: string; li?: string[] };
type Phase = { h: string; st: 'done' | 'wip' | 'todo'; status: string; li: string[]; layer?: 1 | 2 };
/** An example sphere (layer 2): what it takes from the core and what it defines itself. */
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

export const text: SiteText = {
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
      { h: 'Issuer currencies', p: 'Each issuer mints ¤THB, ¤RUB and so on, fully backed by reserve attested by an accredited verifier. Issuers clear with each other the way banks do. Pay straight from your bank account: the bank issues exactly what the deal needs at the moment you pay, and payouts go back to the account.' },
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
    end: { h: 'Open from the start', p: 'The specification, reference implementation and documentation are published on GitHub: code under Apache 2.0, texts under CC BY 4.0.' },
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
      { h: 'Reputation anchors', p: 'A pseudonym derived from a once-in-a-lifetime document (or a VIN) with a sphere key held by the accreditor, who never sees the document number: a new key does not wipe history, and spheres cannot be linked.' },
      { h: 'Reviews from real deals', p: 'A review needs a closure certificate signed by more than two thirds of validators and a signature by the author\'s role key in that deal. The author can stay anonymous, even to the party reviewed; one person still has one vote.' },
      { h: 'Power of attorney', p: 'One person makes a deal for another — a parent for a child, a son for his mother — with a document signed by the principal or by a body that appoints representatives by law. It names the spheres, roles and term; every counterparty checks it before agreeing, and a revocation on the network stops the next deal at once. The principal can also set aside an allowance on the network: the representative spends it only into deals, never into a wallet, and refunds and the rest return to the principal.' },
      { h: 'Devices that order by themselves', p: 'An appliance, a vehicle or a bot is a participant of its own: it searches, agrees and pays for its owner, even while the owner is offline. The owner gives it a power of attorney, a sum set aside on the network and rules: buy without asking up to a ceiling, ask first, or never. A question waits until the owner connects, and a yes comes with the money for exactly that order.' },
    ] },
    { h: 'Agreements and settlement', sub: 'Money moves on facts, not on promises.', cards: [
      { h: 'Escrow plans', p: 'A small condition language — facts, deadlines, "after", "all/any/not", agreement of parties, deposits, co-signed facts — describes when each payout is released or refunded.' },
      { h: 'Meeting proof', p: 'A party\'s signature obtained in person over Bluetooth LE or NFC — in answer to the other side\'s fresh challenge, after a short ping–pong round trip, optionally over an act with photos — proves the parties actually met.' },
      { h: 'Arbitration', p: 'The arbiter is drawn by lot from those all parties accept, within everyone\'s fee cap. The fee goes by brackets of the deal amount, so it reveals only a range. Rulings carry hidden amounts; the losing side\'s deposit pays the fee.' },
      { h: 'Insurance', p: 'An insurer\'s promise is backed by a deposit in the deal itself: it pays its share of a deal or compensates a loss on an independent ruling.' },
      { h: 'Audit by warrant', p: 'Private from the market, not from the law: every shielded operation carries a copy that the jurisdiction\'s bodies — a court, the tax authority, the central bank — open together, only for operations named in a court\'s warrant. No master key; every disclosure is recorded in public.' },
      { h: 'Tax in the deal', p: 'The tax authority sets a rate per currency on the network; a taxable payout reaches the seller net of tax, and the tax goes to the treasury at the same moment. Amount and currency stay hidden: a proof checks the share against the rate table.' },
      { h: 'Secret ballot', p: 'Anyone with a passport on the network\'s anonymous list votes once; the vote comes from a one-time key with a passport tag, so nobody — not the network, not the organiser — can tell who voted how. The result is final at the deadline.' },
      { h: 'Holder documents', p: 'Documents signed by several parties in order — a doctor, then a clinic — kept by the person and shown field by field. Uses are tags on the network: no double use, no use before the interval. A document can be transferable, like a ticket: the network knows who holds it now, so it cannot be sold twice.' },
    ] },
    { h: 'Accord Network', sub: 'A purpose-built network for fiat-backed money.', cards: [
      { h: 'Consensus', p: 'Tendermint-style BFT among accredited validators; final in one block; deterministic integer state; blocks only when there is work. A validator that votes twice loses its role and stake.' },
      { h: 'Issuers and clearing', p: 'Issuer currencies with attested full reserve, redemption and inter-issuer clearing.' },
      { h: 'Shielded wallets', p: 'Notes and nullifiers in a Poseidon2 Merkle tree; Noir circuits proven with UltraHonk for transfers, escrow locks and claims.' },
      { h: 'Rate limits instead of fees', p: 'Per-passport token buckets, with an anonymous mode in the spirit of RLN so that operations do not reveal who made them.' },
    ] },
    { h: 'Deals together', sub: 'What a single deal cannot do alone.', cards: [
      { h: 'Groups with a threshold', p: 'Many deals refer to one network group that decides at a set moment: enough members, or a hidden sum of at least the target, proven without revealing any amount. Not reached — everyone is refunded at once.' },
      { h: 'Line move', p: 'Money locked in one deal moves into another named by a fact of the first — without passing through a wallet, so whoever committed it cannot take it back and walk away.' },
      { h: 'Pooled deal and hidden move', p: 'Lines of many payers can move into one shared deal. A hidden move names the destination only by a hash: the network cannot tell which deals a shared deal came from. Not moved in time — the money returns to its payer.' },
      { h: 'Securities', p: 'A depository records securities by ISIN in the network; orders are sealed and matched on a schedule at one price; settlement is securities against money directly.' },
    ] },
  ] },
  road: { title: 'Roadmap — Agent Accord', h1: 'Roadmap', lead: 'Where the project stands and what comes next. Future items are plans, not dates.', note: 'The project is at concept stage: a working model with test money. Production use requires security review, real issuers and legal work in each jurisdiction.', phases: [
    { h: 'Foundations', st: 'done', status: 'Done', layer: 1, li: ['Repository structure, glossary, decision records', 'Principles: no centre, verifiable, small core, no polling', 'Stack: TypeScript and Bun; JCS, SHA-256', 'Post-quantum hybrid keys: Ed25519 + ML-DSA-87, SLH-DSA for roots, X25519 + ML-KEM-1024', 'Key rotation to a set committed in advance', 'Audit by warrant: a copy of every shielded operation, opened by the jurisdiction\'s bodies together'] },
    { h: 'Core protocol', st: 'done', status: 'Done', layer: 1, li: ['Signed records, journals, envelopes, live subscriptions', 'Passports, accreditation, selective disclosure, revocation', 'Quotes, offers, acceptances, sealed data, escrow conditions, meeting proof', 'Indexers with schemas, receipts, verified search; arbitration and insurance'] },
    { h: 'Accord Network', st: 'done', status: 'Done', layer: 1, li: ['Own BFT network with issuer currencies and reserve attestation', 'Shielded wallets and shielded escrow with zero-knowledge proofs', 'Rate limits by passport, anonymous mode, closure certificates by validators', 'Groups with a threshold by count or hidden sum; securities and call auctions', 'Line move between deals, pooled deals, hidden move'] },
    { h: 'Any AI agent', st: 'done', status: 'Done', layer: 1, li: ['Gateway with MCP and A2A; plain-text guide', 'AP2 payment mandates: a budget set once, every payment checked by the gateway', 'Access only with the person\'s key; human confirmation for money and facts'] },
    { h: 'Power of attorney', st: 'done', status: 'Done', layer: 1, li: ['A deal for another person: by the principal\'s consent or by law', 'Limits by sphere, role and term; checked by every counterparty before agreeing', 'Revocation on the network: the next deal is refused at once; earlier ones stand', 'The result stays with the principal: documents are issued to the principal\'s key', 'Allowance: the principal\'s money, spent by the representative only into deals and only up to the sum the network holds', 'Revoking the power closes its allowance at once; the rest returns to the principal', 'A representative on the answering side too: the power travels in the acceptance, and the money goes to the principal', 'Powers in the AI gateway: the representative\'s AI buys or sells for the principal, the person confirms'] },
    { h: 'Device agents', st: 'done', status: 'Done', layer: 1, li: ['An appliance, a vehicle or a bot searches, agrees and pays by itself', 'Works while the owner is offline; questions wait until the owner connects', 'If something is wrong, it stops the payout; a dispute is the owner\'s decision', 'Rules: without asking up to a ceiling per order and per period; ask first; or never', 'The sum is held by the network; a yes gives the money for exactly one order', 'The permission is taken back on the network, even if the device is offline'] },
    { h: 'Holder documents', st: 'done', status: 'Done', layer: 1, li: ['Documents signed by several parties in order, selective disclosure', 'Use tags on the network: no double use, order and interval enforced', 'Transferable documents with a limit on transfers; holder proof at the entrance', 'Revocation by a signer: a checker learns at presentation or by an event', 'Copy batches on one-time keys: two checkers cannot link presentations'] },
    { h: 'Example spheres', st: 'done', status: 'Done', layer: 2, li: ['Commerce with delivery or pickup; a pharmacy selling by prescription', 'Taxi; bike and car rental; clinic visits paid by the patient or an insurer; cinema tickets; online cinema, music and channels by subscription', 'Classifieds, news, works paid by stages, monthly rent, food delivery, public services, hiring, telecom, hotels', 'Property with registration, currency exchange, credit, group tours, crowdfunding, securities, utilities, repairs and dry cleaning, parking', 'Each runs end-to-end in tests; eight of them also through the AI gateway — no domain code in the core'] },
    { h: 'Clean-up and open source', st: 'wip', status: 'Now', li: ['Specification, reference implementation and documentation published on GitHub', 'This website and the WhitePaper', 'Code renamed from its working name, AOX, to Accord'] },
    { h: 'Demonstration world', st: 'wip', status: 'Now', li: ['A generated city on the Accord Network: shops, delivery services and buyers paying from bank accounts — working', 'Observer ("god mode") to watch the economy live — working', 'Next: other example spheres in the same city'] },
    { h: 'Review and hardening', st: 'todo', status: 'Planned', li: ['Public specification draft and call for review', 'Security review of cryptography and the network', 'Multi-validator network run by accredited organisations'] },
    { h: 'Beyond', st: 'todo', status: 'Planned', li: ['Resale through a classifieds example: transfer and payment in one deal', 'Radio-level distance measurement (UWB) for meeting proof'] },
  ] },
  paper: { title: 'WhitePaper — Agent Accord', note: 'Draft 0.2 · December 2026. The Markdown source is in the project repository on GitHub.' },
  layerLabel: { 1: 'Layer 1 · core', 2: 'Layer 2 · example spheres' },
  ex: { title: 'Examples — Agent Accord', h1: 'Example spheres', lead: 'Agent Accord is a core. These are examples of the second layer — kinds of business built on top of it without changing a line of the core. Each runs end-to-end in tests, and some also through the AI gateway and on a local network. Anyone can build their own sphere the same way.',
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
        uses: ['Holder documents as access for a period, for hours or forever', 'Holder proof addressed to the requester: a forwarded code does not work', 'A group key: posts in the open journal, readable only by subscribers', 'Purchase by power of attorney: a son pays, his mother holds the access'],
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
      { k: 'Food', h: 'Restaurants with delivery', p: 'One order from two kitchens and a courier is one deal. Nobody starts cooking until every side has confirmed; if one kitchen is closed, all the money goes back and nothing is wasted. After that each part lives on its own.',
        uses: ['A composite order: one agreement, a line for each side, atomic by confirmation', 'Network events: kitchens start the moment the last confirmation lands', 'A sealed bag per kitchen; handing over confirmed by a meeting at the door'],
        adds: ['Menus and cooking times', 'Courier prices', 'A food licence in the kitchen\'s passport'] },
      { k: 'Public services', h: 'Certificates, extracts, permits', p: 'The state fee is held in escrow until the agency issues the document by the statutory term; if it does not, the fee comes back by itself and the delay stays on record. Documents from other agencies are shown by the person, only the fields needed. A revoked act revokes the permit issued on it, and everyone relying on it learns at once.',
        uses: ['Holder documents with selective disclosure', 'Document revocation: checked at presentation, delivered as a network event', 'Escrow with a statutory deadline as a one-shot trigger'],
        adds: ['Services, fees and terms', 'Which documents a service needs and which fields', 'Which agencies the state registry recognises'] },
      { k: 'Hiring', h: 'Diplomas, licences, job offers', p: 'Diplomas and licences come as batches of copies on one-time keys. Each employer gets its own copy, its own application key and only the fields the vacancy asks for, so employers comparing notes cannot tell it was the same person. A diploma from an issuer the registry does not recognise is rejected. The person reveals who they are only to the employer they agree to work for; a suspended licence reaches that employer as a network event.',
        uses: ['Holder documents with selective disclosure', 'Copy batches and holder codes bound to the checker', 'Document revocation as a network event'],
        adds: ['Vacancies and the documents they need', 'Which issuers may sign diplomas and licences', 'Job offer terms'] },
      { k: 'Telecom', h: 'Mobile (eSIM only) and home internet', p: 'A plan is paid per period; unlimited means a promised speed, and both sides measure it. No phone number is needed to sign up: the operator sees a one-time key, not a person.',
        uses: ['Regular payments per period', 'Two-sided measurement as signed facts', 'A one-time key instead of a phone number'],
        adds: ['Plans, speeds and coverage', 'What counts as a breach of the promised speed', 'Installation visit confirmed by a meeting'] },
      { k: 'Hotels', h: 'Stays by the night', p: 'The full price is locked at booking; cancellation rules are part of the payment plan, so a refund follows the rule without asking. Check-in and check-out are meetings; the room key is a holder document.',
        uses: ['Escrow with deadlines as one-shot triggers', 'Meeting proof at check-in and check-out', 'Holder documents as a digital key'],
        adds: ['Rates per night and cancellation rules', 'Deposit for damage', 'House rules'] },
      { k: 'Property', h: 'Sale with registration', p: 'Homes, land, cars, boats: the money is released only when the registry records the new owner. Earnest money, a pledged item paid off from the price, purchase on credit, auctions with sealed bids, seller installments, foreclosure by a court warrant.',
        uses: ['Payout on a registry fact', 'Earnest money and preliminary agreement in the plan', 'Several payers in one deal: buyer and the buyer\'s bank', 'Court warrant as a document'],
        adds: ['Registry extract with encumbrances', 'Hand-over by a meeting', 'Auction rules and installment schedules'] },
      { k: 'Currency exchange', h: 'Two currencies in one deal', p: 'A client and an exchanger each lock their currency in one deal; both payouts happen together or neither does. The exchanger\'s deposit has to meet a hidden condition from the plan, so the network checks the amount without seeing it.',
        uses: ['Two currencies in one shielded deal', 'Deposits with a hidden condition', 'Issuer currencies with attested reserve'],
        adds: ['Rates and limits', 'Which currencies are offered'] },
      { k: 'Credit', h: 'A loan the network keeps honest', p: 'The borrower locks collateral, the lender deposits the loan, and each installment is a deposit with a hidden condition. All installments paid — the collateral comes back; one missed past its grace period — it goes to the lender. Nobody has to trust the other side\'s word.',
        uses: ['Deposits with hidden conditions', 'Deadlines as one-shot triggers', 'Licensed lenders by passport'],
        adds: ['Rates, terms and collateral share', 'Who they lend to'] },
      { k: 'Utilities', h: 'A bill nobody has to take on trust', p: 'The meter signs its own readings with its own key, and a lab document vouches for it until its verification expires. The price comes from the regulator as a signed document. At the end of each period the agent takes a reading, works out the bill itself and pays exactly that. Once verification lapses, the period is billed by the regulator\'s norm.',
        uses: ['Readings signed by the device itself', 'Documents from a lab and a regulator', 'Recurring payments by one-shot triggers'],
        adds: ['Resource, zone and tariff', 'Which meters and labs they accept'] },
      { k: 'Repairs', h: 'Your things in someone else\'s hands', p: 'Shoes, a watch, a dress for dry cleaning: before taking the item, the workshop locks its full value. The price comes after inspection and never above the limit agreed up front; you accept it or take the item back for the inspection fee. Not returned on time — the value of the item is yours.',
        uses: ['The workshop\'s deposit in the deal', 'Hand-over and return as meetings under a signed act', 'Deadlines as one-shot triggers'],
        adds: ['What it repairs and for how much', 'The most expensive item it will answer for'] },
      { k: 'Parking', h: 'No ticket to lose', p: 'Entry and exit are meetings at the gate under a time both sides signed. Both compute the bill from the tariff in the quote, and the phone confirms nothing else. Whatever was locked above the bill comes back at once, and the car park never learns who you are.',
        uses: ['Meeting proof that also covers the hidden sum', 'Escrow with a limit, the rest returned', 'One-shot reminder before time runs out'],
        adds: ['Tariff, free minutes and daily maximum', 'Number of spaces'] },
      { k: 'Group tours', h: 'A trip that happens only with enough people', p: 'Each seat is its own deal; a network group with a threshold decides whether the tour runs. Not enough people — everyone is refunded at once. The guide is paid per person who showed up, confirmed by a meeting.',
        uses: ['Network groups with a threshold by count', 'Refund to all by a one-shot trigger', 'Meeting proof as attendance'],
        adds: ['Itinerary, minimum and maximum group size', 'Deadline for the decision'] },
      { k: 'Crowdfunding', h: 'All or nothing', p: 'Each pledge is its own deal with a hidden amount; the organiser proves to the network that the pledges reach the target without revealing any of them. Reached — the money goes on; not — everyone is refunded. With a contractor, all pledges move into one shared contract, and the network cannot tell which pledges it came from.',
        uses: ['Network groups with a threshold by sum, amounts hidden', 'Pooled deal: lines of many payers in one contract', 'Hidden move of a line between deals'],
        adds: ['Target, minimum pledge, withdrawal window', 'How the contractor is chosen and paid'] },
      { k: 'Securities', h: 'Orders matched on a schedule', p: 'Orders are sealed until the period closes, then matched at one price. An order is covered by money locked in advance; on a match the cover moves straight into settlement — securities against money, directly, with no broker holding either.',
        uses: ['Securities in the network: depository and ISIN', 'Call auction with sealed orders', 'Line move: the cover goes to settlement without touching a wallet'],
        adds: ['Instruments and trading periods', 'Penalty for an order that was not honoured'] },
    ],
    third: { h: 'The third layer: your shop or clinic', p: 'A concrete participant takes a sphere and runs its own node with its own prices and rules:', steps: ['get a passport from an accredited verifier (a registry, a licensing body)', 'run a node on the sphere\'s framework and connect it to the Accord Network', 'publish the catalogue to indexers — or just give clients a link', 'set your own rules: prices, deadlines, fees, which arbiters and insurers you accept'] },
    note: 'Spheres are examples, not part of the protocol. Formats that belong to a domain — product categories, a medical record, a prescription — are described by the participants who use them.' },
};
