# Decisions (ADR)

A log of architectural decisions. One file, one decision: `NNNN-short-name.md`.

## Template

```markdown
# NNNN. Title

- Status: proposed | accepted | superseded by NNNN | rejected
- Date: YYYY-MM-DD

## Context
## Decision
## Consequences
## Alternatives considered
```

## List

- [0001. Repository structure](0001-repo-structure.md) — accepted
- [0002. First sphere: commerce with delivery](0002-first-domain-commerce.md) — accepted
- [0003. Channel: HTTP API and WebSocket](0003-channel.md) — accepted
- [0004. Payment: escrow in Accord's own network](0004-payment-crypto-escrow.md) — accepted; network: `accord-chain` (0010)
- [0005. Data schemas are set by the indexer](0005-indexer-schemas.md) — accepted
- [0006. Verifiers, passports and accreditation](0006-verifiers-and-accreditation.md) — accepted as a direction
- [0007. Core stack and cryptography](0007-core-stack-and-crypto.md) — accepted, cryptography superseded by 0019
- [0008. Insurer: the obligation is backed by a deposit in the deal](0008-insurer-collateralized.md) — accepted
- [0009. Accord money: issuers' currencies in its own network without fees](0009-accord-money-issuers.md) — accepted as a direction
- [0010. Accord network: our own implementation, node consensus by Tendermint](0010-accord-chain.md) — accepted
- [0011. The indexer is replaceable search; the agent's own node list](0011-own-node-list.md) — accepted
- [0012. Second sphere: taxi](0012-domain-taxi.md) — accepted as a direction
- [0013. Third sphere: bike and car rental](0013-domain-rental.md) — accepted as a direction
- [0014. Holder documents; pharmacies and clinics](0014-holder-documents-pharmacy.md) — accepted as a direction
- [0015. Sphere: clinic appointments](0015-domain-clinic.md) — accepted as a direction
- [0016. Transferable documents; the "tickets" sphere (example: a cinema)](0016-transferable-documents-tickets.md) — accepted as a direction
- [0017. Digital subscriptions and purchases: online cinema, music, channels](0017-digital-subscriptions.md) — accepted as a direction
- [0018. Classifieds board: a person as the provider, common protection against junk and forgery](0018-board-classifieds.md) — accepted as a direction
- [0019. Post-quantum keys: hybrid signature, key set, changing the algorithm without a fork](0019-post-quantum-hybrid-keys.md) — accepted
- [0020. News: facts from sources, the feed at the agent, responses to others' records](0020-news-facts-responses.md) — accepted as a direction
- [0021. Bond to a host with complaints through an arbiter](0021-bond-complaint-arbiter.md) — accepted as a direction
- [0022. Key rotation to a set announced in advance](0022-key-rotation.md) — accepted
- [0023. Audit by warrant: a jurisdiction's auditors open transactions together and only by warrant](0023-audit-by-warrant.md) — accepted as a direction
- [0024. Arbiter's tariff: brackets by deal amount](0024-arbiter-fee-brackets.md) — accepted
- [0025. Verifiable order of the indexer's results](0025-verifiable-search-order.md) — accepted
- [0026. Meeting proof over the near channel](0026-meeting-over-near-channel.md) — accepted
- [0027. Entry by document over the near channel](0027-entry-over-near-channel.md) — accepted
- [0028. Licenses: CC BY 4.0 and Apache 2.0](0028-licenses.md) — accepted
- [0029. Private records when serving a journal](0029-redacted-records.md) — accepted
- [0030. Review of open questions before draft 1.0](0030-open-questions-review.md) — accepted
- [0031. Network state root: a sparse Merkle tree](0031-state-merkle-root.md) — accepted
- [0032. Storage is a core role](0032-storage.md) — accepted
- [0033. AP2 compatibility: payment by mandates through the gateway](0033-ap2.md) — accepted
- [0034. Validator equivocation: proof from anyone, forfeiture of the stake](0034-validator-equivocation.md) — accepted
- [0035. Review before draft 1.0: specification against code](0035-spec-code-review.md) — accepted
- [0036. The "contract works" sphere and the general rule of stages](0036-domain-works.md) — accepted as a direction
- [0037. The "home lease" sphere and the general rule of recurring payments](0037-domain-lease.md) — accepted as a direction
- [0038. The "food delivery" sphere and atomicity of a composite order](0038-domain-food.md) — accepted as a direction
- [0039. The "government services" sphere and document revocation](0039-domain-gov.md) — accepted as a direction
- [0040. The "hiring" sphere and a document's copy batch](0040-domain-hire.md) — accepted as a direction
- [0041. Order cancellation and purchase return](0041-commerce-cancel-return.md) — accepted as a direction
- [0042. Warranty and change orders in works; early move-out and lease renewal](0042-works-lease-followups.md) — accepted as a direction
- [0043. Rental extension and post-return fines in vehicle rental](0043-rental-extend-fines.md) — accepted as a direction
- [0044. Meter, paid waiting and pre-orders in taxi](0044-taxi-meter-wait-preorder.md) — accepted as a direction
- [0045. Late delivery discount and tips in food delivery](0045-food-late-tips.md) — accepted as a direction
- [0046. Appeal of refusal in government services](0046-gov-appeal.md) — accepted as a direction
- [0047. Work references in hiring](0047-hire-work-reference.md) — accepted as a direction
- [0048. Customs for purchases abroad](0048-commerce-customs.md) — accepted as a direction
- [0049. An organization's turnover report](0049-turnover-report.md) — accepted
- [0050. Moving a concluded deal to a new profile version](0050-profile-version-transition.md) — accepted
- [0051. Finding a person's transactions by warrant: transaction tags](0051-audit-search-by-person.md) — accepted
- [0052. Several jurisdictions in one network](0052-audit-jurisdictions.md) — accepted
- [0053. Anonymous review: signed with the role key](0053-anonymous-review.md) — accepted
- [0054. Record admission rules: a general mechanism against spam](0054-admission-rules.md) — accepted
- [0055. Search subscription: a pass for a one-time key](0055-search-subscription.md) — accepted
- [0056. Proof of storage: on the contract's schedule, challenge from the network beacon](0056-proof-of-storage.md) — accepted
- [0057. A person's vote in reputation: a tag based on an anonymous rate limit scheme](0057-person-vote.md) — accepted
- [0058. Storage contract: proof deadlines as payment stages](0058-storage-contract.md) — accepted
- [0059. Trust circle in reputation: the weight of your own people and a private mark on an anonymous review](0059-trust-circle.md) — accepted
- [0060. Person tag: our own circuit without a number](0060-person-circuit.md) — accepted
- [0061. Removal from storage: by court warrant, with a journal entry](0061-removal-by-warrant.md) — accepted
- [0062. Removal at the indexer: by the same court warrant](0062-indexer-removal-by-warrant.md) — accepted
- [0063. An organization's employee: a role key for one deal on their device](0063-staff-deal-keys.md) — accepted
- [0064. Hidden review: a ticket from a closed deal and a proof without the deal number](0064-hidden-review.md) — accepted
- [0065. Unlinkable passport presentations: a batch of copies](0065-credential-copies.md) — accepted
- [0066. Unlinkable payment for search: a one-time identity and a one-time wallet](0066-unlinkable-search-payment.md) — accepted
- [0067. Blind anchor: OPRF instead of HMAC at the accreditor](0067-blind-anchor.md) — accepted
- [0068. Issuers of one currency: a single currency, a successor on exit, shortfall in plain sight](0068-issuer-succession.md) — accepted
- [0069. AP2 mandates from a person's credential: signed by the person's device](0069-user-credential-mandates.md) — accepted
- [0070. Revision before draft 1.0: specification and code reconciled](0070-revision-1-0.md) — accepted
- [0071. Paging through results by cursor only](0071-cursor-only-paging.md) — accepted
- [0072. The owner's release of storage, and the owner in proof verification](0072-storage-release.md) — accepted
- [0073. The journal mirror term is enforced](0073-mirror-term.md) — accepted
- [0074. Binding AP2 to A2A](0074-ap2-a2a-binding.md) — accepted
- [0075. The "telecom" sphere: unlimited with a speed, two-sided measurement, no phone number](0075-domain-telecom.md) — accepted as a direction
- [0076. On-site handover: the act and a meeting bound to its hash](0076-on-site-handover.md) — accepted
- [0077. The "hotels" sphere: stays by the night, cancellation by the rules, check-in by meeting](0077-domain-stay.md) — accepted as a direction
- [0078. The "transfer of title" sphere: selling property with registration, money on the registry's fact](0078-domain-property.md) — accepted as a direction
- [0079. Earnest money and the preliminary agreement: a general plan rule](0079-earnest-preliminary.md) — accepted
- [0080. Selling a pledged item: the debt to the bank comes out of the price, the pledge is lifted by registration](0080-pledge-payoff.md) — accepted
- [0081. Purchase credit: the buyer's bank pays part of the price, the pledge is set by the same registration](0081-purchase-credit.md) — accepted
- [0082. Purchase credit repayment on schedule, lifting the pledge](0082-credit-repayment.md) — accepted
- [0083. Foreclosure on a pledge: a court warrant, sale by the bank, the remainder to the owner](0083-foreclosure.md) — accepted
- [0084. Auctions: sealed bids, a participation deposit, a signed result](0084-auction.md) — accepted
- [0085. Seller installments: first payment at once, the rest on schedule, the pledge held by the seller](0085-seller-installments.md) — accepted
- [0086. The deal client is in the core: a node can propose agreements too](0086-deal-client-in-core.md) — accepted
- [0087. The "currency exchange" sphere: two currencies in one deal, both payouts at once](0087-domain-exchange.md) — accepted as a direction
- [0088. The "group tours" sphere: the network checks the group threshold](0088-domain-tours.md) — accepted as a direction
- [0089. The "fundraising" sphere: a network group by amount](0089-domain-fund.md) — accepted as a direction
- [0090. Meeting without connectivity: a near channel token with no lifetime](0090-meeting-offline.md) — accepted
- [0091. Securities in the network: the depository and ISIN](0091-securities.md) — accepted
- [0092. Call auction: one price per period, orders sealed](0092-call-auction.md) — accepted
- [0093. The "securities" sphere: orders with earnest money, direct settlement](0093-domain-stocks.md) — accepted as a direction
- [0094. Moving a line: money from one deal to another, bypassing the wallet](0094-line-move.md) — accepted
- [0095. Hidden line move](0095-hidden-move.md) — accepted
- [0096. Power of attorney](0096-power-of-attorney.md) — accepted
- [0097. Allowance: spending within an amount](0097-allowance.md) — accepted
- [0098. Power of attorney on the responding side](0098-power-responder.md) — accepted
- [0099. Tax in the deal](0099-tax-in-deal.md) — accepted
- [0100. Secret ballot](0100-secret-ballot.md) — accepted
- [0101. The "secured loan" sphere](0101-domain-credit.md) — accepted
- [0102. Paying from an account at the issuer](0102-pay-from-issuer-account.md) — accepted
- [0103. The "utilities" sphere](0103-domain-utility.md) — accepted
- [0104. The name in code: Accord instead of AOX](0104-accord-name-in-code.md) — accepted
- [0105. Binding the proof to the transaction, and validator memory](0105-proof-binding-and-vote-memory.md) — accepted
- [0106. A role states an amount in the deal only once](0106-amount-named-once.md) — accepted
- [0107. The signature at a meeting also covers hidden amounts](0107-sums-in-meeting.md) — accepted
- [0108. The "item repair and dry cleaning" sphere](0108-domain-repair.md) — accepted
- [0109. The "parking" sphere](0109-domain-parking.md) — accepted
- [0110. Device agents: appliances, vehicles and bots that order by themselves](0110-device-agents.md) — accepted
- [0111. A subscription comes back after a break](0111-connection-recovery.md) — accepted
- [0112. Common facts and the "travel" sphere](0112-common-facts-and-travel.md) — accepted
- [0113. The "parcels" sphere](0113-domain-parcel.md) — accepted
- [0114. One-time blind tokens and the "city transport" sphere](0114-one-time-tokens-and-transit.md) — accepted
- [0115. The life of a key: a one-time signature on a rotation, the network as its clock](0115-key-lifecycle.md) — accepted
- [0116. The author signs the header of a record](0116-record-header.md) — accepted
- [0117. The network: nothing on one node's word](0117-nothing-on-a-nodes-word.md) — accepted
- [0118. The free share of search is for a person, not for a key](0118-free-search-per-person.md) — accepted
- [0119. A role key given to a staff member can be taken back](0119-replacing-a-role-key.md) — accepted
- [0120. Audit tag keys follow the auditor's key set](0120-audit-tag-keys-follow-the-key-set.md) — accepted
- [0121. The network's random number is made from secrets committed in advance](0121-network-random-number.md) — accepted
- [0122. The network draws the arbiter, and only when there is a dispute](0122-arbiter-drawn-after-dispute.md) — accepted
- [0123. The "wages" sphere: pay locked in advance, a part in shares](0123-domain-payroll.md) — accepted
- [0124. The "state payments" sphere: benefits in money or in shares](0124-domain-benefits.md) — accepted
- [0125. The "booking a master" sphere](0125-domain-appointment.md) — accepted
- [0126. Job board: anonymous cards and invitations](0126-job-board.md) — accepted
- [0127. Joint purse: several people act as one party](0127-joint-purse.md) — accepted
- [0128. An enterprise as one party: its people buy in its name by its rules](0128-enterprise-as-one-party.md) — accepted
- [0129. Budgets: a part of a joint purse for a department, a trip, a renovation](0129-budgets.md) — accepted
- [0130. A common house: an assembly that decides by shares, and a right to pay once](0130-common-house.md) — accepted
- [0131. The assembly replaces a purse: whoever goes no longer sees the money](0131-purse-moves-by-assembly.md) — accepted
- [0132. A note made by somebody else does not depend on their word](0132-notes-fixed-by-proof.md) — accepted
- [0133. A will: the money goes to the heirs, and nothing before that](0133-will.md) — accepted
- [0134. The proof itself seals the tax for the treasury](0134-tax-sealed-in-proof.md) — accepted
- [0135. Kinds of tax: several rates, and only the sides know which one applies](0135-kinds-of-tax.md) — accepted
- [0136. Tax back when a purchase is returned](0136-tax-back.md) — accepted
- [0137. Return of a part of a purchase](0137-partial-return.md) — accepted
- [0138. A claim after a deal is closed](0138-claim-after-closing.md) — accepted
- [0139. Returns and claims through the person's AI](0139-return-and-claim-through-ai.md) — accepted
- [0140. An organization notices a claim and answers it](0140-claims-noticed-by-organization.md) — accepted
- [0141. A person learns of a claim against them and answers it](0141-claims-against-a-person.md) — accepted
- [0142. A new address is told to the arbiters of one's deals](0142-new-address-for-arbiters.md) — accepted
- [0143. A person's gateway tells the indexers its address at every start](0143-new-address-for-indexers.md) — accepted
- [0144. The other side of a deal that has moved is found through the arbiter of the deal](0144-other-side-found-through-arbiter.md) — accepted
- [0145. The time for an answer to a claim runs from its delivery](0145-answer-time-from-delivery.md) — accepted
- [0146. An arbiter that has moved is found by its accreditor's journal](0146-arbiter-has-moved.md) — accepted
- [0147. Returns and claims for a purchase paid by somebody else](0147-return-and-claim-with-anothers-money.md) — accepted
- [0148. The principal is told what was bought with their money](0148-principal-is-told.md) — accepted
- [0149. The money of an allowance goes back to whoever has put it in](0149-allowance-goes-back-to-whoever-paid.md) — accepted
- [0150. The members of a purse see what a common device has bought and act for it](0150-members-act-for-common-purchases.md) — accepted
- [0151. A joint purse pays for a claim about its own purchase](0151-purse-pays-for-its-claim.md) — accepted
- [0152. The principal acts in an open deal made for them](0152-principal-acts-in-an-open-deal.md) — accepted
- [0153. Whoever acts in a deal finds a side that has moved](0153-everybody-finds-a-side-that-moved.md) — accepted
- [0154. Members of a purse act in an open deal made with its money](0154-purse-members-act-in-open-deals.md) — accepted
- [0155. A party shows the arbiter what is sealed](0155-party-shows-the-arbiter.md) — accepted
