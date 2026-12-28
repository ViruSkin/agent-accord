# 0124. The "state payments" sphere: benefits in money or in shares

- Status: accepted
- Date: 2026-12-28
- Extends: [0039](0039-domain-gov.md) (public services), [0091](0091-securities.md) (securities)

## Context
A state pays people: for a child, for a disability, in old age. The same three things go wrong everywhere: a person has to prove the same thing again
and again, somebody receives twice under two names, and nobody outside sees how much was really paid. Pensions have one more: they are a promise
that depends on how many people work later. An alternative is much discussed — giving people shares, so that they build up property of their own.

## Decision
1. **Profile `benefits/v0`.** A program: the unit, the amount, the period and the right — the type of a document, its accepted issuers, the
   fields shown and their values. Nothing else may be asked.
2. **The unit is a currency or an ISIN.** A payment in shares is the same payment: a pension in shares needs no other mechanism.
3. **The agent checks the agency first**, by its passport; only then the documents go to it, sealed, with only the required fields.
4. **One person — one payment** per program and period: a person is recognized by the anchor of the passport, whatever account they come from.
5. **The right is checked for every period**, including the revocation of the document in the network. A refusal names its reason and reaches the person
   at once. The money goes to the person in the block where it is locked.
6. **A public total.** After a period the agency publishes in its journal how many payments there were and how much, without people.

## Consequences
- The agency knows whom it pays (it must), but not how the money is spent.
- The core did not change.
- The total is the agency's statement; whether it is true is checked by audit (ADR 0049), not by the reader of the journal.
- Deferred: an appeal against a refusal (the court of ADR 0039 fits), amounts that depend on income, one register of payments for several agencies.
