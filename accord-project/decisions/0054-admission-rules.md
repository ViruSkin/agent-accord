# 0054. Record admission rules: a general mechanism against spam

- Status: accepted
- Date: 2026-12-05

## Context
Every example had its own spam protection: the classifieds board counted limits and deposits in its code, news in its
own. An author could not know in advance whether an indexer would accept their record, and a refusal looked arbitrary.

## Decision
1. **The rules are public.** An indexer publishes its admission rules as an `accord.admission` record in its journal and
   returns them on the `indexer.admission` request. It may refuse only under published rules; the reason is in the
   receipt.
2. **Limits are per person, not per account.** Counting goes by the sphere's document anchor (ADR 0012), and for an
   organization by its registration number. New dids give a spammer nothing.
3. **A common set of restrictions:** the kind of passport, active records per person, new ones per hour, one active
   record with the same field value, a bond/v0 deposit per record. What counts as "active" is defined by the sphere.
4. The indexer framework provides the mechanism (`useAdmission`); the classifieds board has been moved to it.

## Consequences
- The author's agent checks the rules before publishing; indexers can be compared by their rules.
- The price of spam is a person's document and money held as a deposit, not computation (we do not use proof-of-work: it
  is cheap for a botnet and expensive for a phone).
- One indexer's rules do not restrict others: a record rejected by one stays in the author's journal.

## Alternatives considered
- **A fee for every record.** Makes publishing paid for everyone, not just spammers; a deposit is returned to the
  honest.
- **Proof-of-work.** Does not depend on the number of people behind the accounts.
