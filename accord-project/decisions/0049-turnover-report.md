# 0049. An organization's turnover report

- Status: accepted
- Date: 2026-12-04
- Extends: [0023](0023-audit-by-warrant.md) (audit by warrant)

## Context
Money is in shielded wallets: the network sees neither amounts nor people, and auditors open transactions only together
and only by warrant. But the tax authority needs each organization's revenue for a period, without a warrant for every
deal and without disclosing the buyers. A deal's closure certificate contains no amounts, so it is not enough on its
own.

## Decision
1. **The network remembers the payout note.** When a line of a shielded escrow is claimed as a payout, `pay` stays in
   the line: the commitment of the note that went to the recipient, `H(amount, currency, owner, randomness)`. It does
   not contain the payer.
2. **The organization names its payouts itself:** deal, line, amount, randomness — and signs the report.
3. **The tax authority checks every line against the network without trusting the organization or a node:** a proof of
   the deal leaf under a decision of the validator quorum, the line was claimed in this period, the note matches the
   amount and the organization as owner. A line cannot be overstated, understated, repeated, or taken from someone
   else's payout.
4. **Completeness comes from spot checks by warrant.** A payout can be left out of the report, but the audit copy of the
   lock in every deal names the recipient: a check by warrant finds the underpayment, and the organization answers under
   the law of the jurisdiction.

## Consequences
- In the state root, a shielded escrow line gained the `pay` field; the network's test vectors were regenerated.
- The core (`accord-core`) did not change; the report is in `accord-chain` (`buildTurnoverReport`,
  `verifyTurnoverReport`).
- A report on expenses and on payouts received outside deals (transfers) is deferred.

## Alternatives considered
- **A zero-knowledge proof of the sum over all payouts.** It would prove completeness only together with an accumulator
  of all payouts to the recipient, which reveals the recipient's link to every deal in the network. Deferred.
- **A report based on closure certificates.** The certificate has no amounts, and adding them would reveal every deal's
  amounts to everyone.
