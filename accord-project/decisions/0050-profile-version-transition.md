# 0050. Moving a concluded deal to a new profile version

- Status: accepted
- Date: 2026-12-05

## Context
A profile is a name with a version. Long deals (renting a home for a year, a subscription, staged works) outlive the
release of a new version. Can such a deal be moved to the new version, and what does a participant do that has already
adopted the new version?

## Decision
1. A deal lives by the version it was concluded under: the profile is part of the signed offer. A participant may accept
   new deals only in the new version, but must serve open deals of the previous one until they close.
2. A deal can be moved only by a new agreement with the consent of all parties: `terms.supersedes` is the id of the
   previous one, the profile has the same name and a different version, and all previous parties signed the new one. The
   check is `supersedeErrors` in the core.
3. The previous deal closes by its own plan, the new one is paid by its own. The network does not move money from escrow
   to escrow: a refund under the previous one, a payment under the new one.

## Consequences
- The core has `supersedeErrors` and `profileName`; the agreement format did not change (the reference is in the terms).
- A migration "quietly, by one party's decision" is impossible, and that is intentional.

## Alternatives considered
- **A `supersedes` field in the core offer.** Changes the offer signature format and the test vectors for the sake of a
  field that is rarely needed; in the terms it is checked just as well.
- **Moving the escrow remainder into the new deal with a network transaction.** A new network transaction for a rare case; a
  refund and a new payment give the same result.
