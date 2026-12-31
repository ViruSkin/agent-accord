# Spheres

The core knows nothing about spheres. A sphere plugs in through a profile: data schemas, a way of confirming fulfillment,
a settlement mode. A sphere is an example on top of the core (the second of three layers): the profile is in
`accord-protocol/spec/domains/`, the participants in the repositories' `examples/`, the end-to-end scenarios in
`accord-e2e/test/`. Only the project owner opens new spheres.

## Criteria for choosing a sphere

- **Simple confirmation of fulfillment.** The fulfillment fact is easy to sign, or better, to check automatically.
- **A short deal cycle.** An end-to-end scenario can be run quickly.
- **Clear payment.**
- **Real usefulness.**
- **It tests the core.** It involves search, agreement, fulfillment and reputation, and at least one core mechanism that
  other spheres do not touch.

## Spheres

All are at profile version v0 and implemented with end-to-end scenarios.

| Sphere | Profile | What it tests in the core | Decisions |
|---|---|---|---|
| Commerce: shops, delivery, pickup; pharmacies — "document required" items | `commerce/v0` | a three-party deal, cargo insurance, cancellation and return, customs, a holder's document | [ADR 0002](../decisions/0002-first-domain-commerce.md), [ADR 0014](../decisions/0014-holder-documents-pharmacy.md), [ADR 0041](../decisions/0041-commerce-cancel-return.md), [ADR 0048](../decisions/0048-commerce-customs.md) |
| Taxi | `taxi/v0` | a car as a node, change of driver, a meeting over the near channel, the meter and waiting | [ADR 0012](../decisions/0012-domain-taxi.md), [ADR 0044](../decisions/0044-taxi-meter-wait-preorder.md) |
| Bike and car rental | `rental/v0` | a deposit in escrow, a handover and return report, extension, post-return fines | [ADR 0013](../decisions/0013-domain-rental.md), [ADR 0043](../decisions/0043-rental-extend-fines.md) |
| Clinic visits with an insurer | `clinic/v0` | a holder's document, the insurer pays part of the price | [ADR 0015](../decisions/0015-domain-clinic.md) |
| Tickets (example: a cinema) | `tickets/v0` | transferable documents, entry over the near channel | [ADR 0016](../decisions/0016-transferable-documents-tickets.md), [ADR 0027](../decisions/0027-entry-over-near-channel.md) |
| Digital subscriptions and purchases | `media/v0` | recurring payments without a meeting, access by document, purchase by power of attorney | [ADR 0017](../decisions/0017-digital-subscriptions.md) |
| Classifieds board | `board/v0` | a person as the provider, admission rules, a bond to the board | [ADR 0018](../decisions/0018-board-classifieds.md), [ADR 0021](../decisions/0021-bond-complaint-arbiter.md), [ADR 0054](../decisions/0054-admission-rules.md) |
| News | `news/v0` | facts from sources, a feed at the agent, responses about other people's records | [ADR 0020](../decisions/0020-news-facts-responses.md) |
| Contract work | `works/v0` | payment stages, warranty, change orders, long works through a line move | [ADR 0036](../decisions/0036-domain-works.md), [ADR 0042](../decisions/0042-works-lease-followups.md), [ADR 0094](../decisions/0094-line-move.md) |
| Monthly home rental | `lease/v0` | recurring payments, early move-out and renewal | [ADR 0037](../decisions/0037-domain-lease.md), [ADR 0042](../decisions/0042-works-lease-followups.md) |
| Restaurant food with delivery | `food/v0` | atomicity of a composite order, late delivery discount, tips | [ADR 0038](../decisions/0038-domain-food.md), [ADR 0045](../decisions/0045-food-late-tips.md) |
| Government services | `gov/v0` | issuing and revoking a document, appeal of refusal | [ADR 0039](../decisions/0039-domain-gov.md), [ADR 0046](../decisions/0046-gov-appeal.md) |
| Hiring and qualifications | `hire/v0` | a copy batch of a document, unlinkable applications, work references, a job board with anonymous cards | [ADR 0040](../decisions/0040-domain-hire.md), [ADR 0047](../decisions/0047-hire-work-reference.md), [ADR 0065](../decisions/0065-credential-copies.md), [ADR 0126](../decisions/0126-job-board.md) |
| Telecom: mobile (eSIM) and home internet | `telecom/v0` | unlimited plans with a speed, two-sided measurement, no phone number | [ADR 0075](../decisions/0075-domain-telecom.md) |
| Hotels | `stay/v0` | a stay by nights, cancellation by the rules, check-in by meeting | [ADR 0077](../decisions/0077-domain-stay.md) |
| Transfer of title | `property/v0` | money on the registry's fact, earnest money, pledge, credit, auctions, installments, foreclosure | [ADR 0078](../decisions/0078-domain-property.md), [ADR 0079](../decisions/0079-earnest-preliminary.md), [ADR 0080](../decisions/0080-pledge-payoff.md), [ADR 0081](../decisions/0081-purchase-credit.md), [ADR 0082](../decisions/0082-credit-repayment.md), [ADR 0083](../decisions/0083-foreclosure.md), [ADR 0084](../decisions/0084-auction.md), [ADR 0085](../decisions/0085-seller-installments.md) |
| Currency exchange | `exchange/v0` | two currencies in one deal, both payouts at once | [ADR 0087](../decisions/0087-domain-exchange.md) |
| Secured credit | `credit/v0` | disbursement, scheduled installments and the fate of the collateral — by the network plan | [ADR 0101](../decisions/0101-domain-credit.md) |
| Insurance | `insurance/v0` | a reserve behind promises, a posted fact paid without the person, an assessor's document | [ADR 0169](../decisions/0169-reserve-behind-promises.md), [ADR 0170](../decisions/0170-domain-insurance.md) |
| Savings | `savings/v0` | a deal of three with a guarantee fund, hidden conditions, a reserve of the bank and of the fund | [ADR 0171](../decisions/0171-domain-savings.md) |
| Nursery and nanny | `care/v0` | a hand-over by a power of attorney that can be taken back at once, a bill by the facts of the days | [ADR 0172](../decisions/0172-domain-care.md) |
| Utilities | `utility/v0` | the reading is signed by the metering device, its verification and the regulator's tariff are documents, payment by periods | [ADR 0103](../decisions/0103-domain-utility.md) |
| Repairs and dry cleaning | `repair/v0` | someone else's item against the workshop's deposit, a price after inspection within the locked amount | [ADR 0108](../decisions/0108-domain-repair.md) |
| Parking | `parking/v0` | a price by the time between two meetings, both sides compute the bill | [ADR 0109](../decisions/0109-domain-parking.md) |
| Travel: flights, trains, coaches | `travel/v0` | a common fact of a station settles every deal on board, compensation deposited in advance, a connection between carriers | [ADR 0112](../decisions/0112-common-facts-and-travel.md) |
| Parcels: post, couriers, lockers | `parcel/v0` | a chain of holders: each hand-over is a meeting under an act, the declared value is on whoever holds the parcel | [ADR 0113](../decisions/0113-domain-parcel.md) |
| City transport | `transit/v0` | a daily maximum across operators by blind one-time tokens: nobody can link the rides | [ADR 0114](../decisions/0114-one-time-tokens-and-transit.md) |
| Wages | `payroll/v0` | pay locked at the start of the period and released by the clock, tax at the payout, a part in shares at the auction price | [ADR 0123](../decisions/0123-domain-payroll.md) |
| State payments | `benefits/v0` | the right by a document, one payment per person, a payment in money or in shares, a public total | [ADR 0124](../decisions/0124-domain-benefits.md) |
| Booking a master | `appointment/v0` | free times, a move released by both sides, a replaced master | [ADR 0125](../decisions/0125-domain-appointment.md) |
| Family | no profile of its own | a joint purse: common money by rules, votes, children's pocket money, a common refrigerator, leaving with a share | [ADR 0127](../decisions/0127-joint-purse.md) |
| Enterprise | no profile of its own | a power of attorney gives the name, a joint purse the money: personal limits, one or two signatures, hiring, dismissal, budgets of departments | [ADR 0128](../decisions/0128-enterprise-as-one-party.md), [ADR 0129](../decisions/0129-budgets.md) |
| Common house | works are `works/v0` | owners decide by shares in an assembly of a joint purse; an adopted work is a right to pay once, to the chosen contractor, by stages | [ADR 0130](../decisions/0130-common-house.md), [ADR 0131](../decisions/0131-purse-moves-by-assembly.md) |
| Purchases between enterprises, public procurement | `supply/v0` | a tender board, requirements by claims, points by a formula, several winners, guarantees of both sides, a sample, each batch its own deal; who brings the goods is in the tender, delivery services are those of `parcel/v0` | [ADR 0167](../decisions/0167-domain-supply.md), [0168](../decisions/0168-tender-rules.md) |
| Group tours | `tours/v0` | a network group with a threshold by count, payment by attendance | [ADR 0088](../decisions/0088-domain-tours.md) |
| Fundraising | `fund/v0` | a network group by amount, a pooled deal, hidden move of contributions | [ADR 0089](../decisions/0089-domain-fund.md), [ADR 0094](../decisions/0094-line-move.md), [ADR 0095](../decisions/0095-hidden-move.md) |
| Securities | `stocks/v0` | a depository, call auction, coverage by line move | [ADR 0091](../decisions/0091-securities.md), [ADR 0092](../decisions/0092-call-auction.md), [ADR 0093](../decisions/0093-domain-stocks.md), [ADR 0094](../decisions/0094-line-move.md) |

## Shared core profiles

These are not spheres but profiles of core services that any sphere uses.

| Sphere | Profile | What it tests in the core | Decisions |
|---|---|---|---|
| Bond to a board | `bond/v0` | the risk of a record's author, a complaint through an arbiter | [ADR 0021](../decisions/0021-bond-complaint-arbiter.md) |
| Search subscription | `search-pass/v0` | unlinkable payment for search at an indexer | [ADR 0055](../decisions/0055-search-subscription.md), [ADR 0066](../decisions/0066-unlinkable-search-payment.md) |
