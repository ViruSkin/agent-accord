# 0126. Job board: anonymous cards and invitations

- Status: accepted
- Date: 2026-12-28
- Extends: [0040](0040-domain-hire.md) (hiring), [0114](0114-one-time-tokens-and-transit.md) (one-time tokens)

## Context
Vacancies and unlinkable applications were there, but only one side could search. A person also wants to say "this is what I can do" and be found. On ordinary
job sites this costs a lot: the CV with a name and a phone number is copied by everybody, and the present employer finds it too. Employers, in turn, see invented
diplomas and hundreds of cards of one person.

## Decision
1. **A job board is a job indexer that also keeps cards of candidates.** Vacancies stay ordinary records in the employers' journals; the profile stays `hire/v0`.
2. **A card is anonymous**: placed and signed by a one-time key, with no name and no contacts (both the agent and the board refuse them), the place rounded to an area.
3. **One person — a few cards a period.** The board gives blind tokens against a passport, one batch per anchor; a card costs a token. The board knows who took tokens but
   the token does not tell whose card it is. The token key of a period is published in the journal once, so a separate key for one person is noticed.
4. **Documents on a card are genuine**: a separate copy of a diploma, a license or a work reference with only the chosen fields. A revoked one takes the card down
   at once.
5. **Only organizations registered at the board** see cards. The board does not have to be believed: an employer checks the signature and the documents itself.
6. **An invitation is for a published open vacancy**, sealed for the card, one per vacancy and with a daily limit. The person's agent takes the vacancy from the catalog,
   not from the invitation.
7. **The answer is an ordinary application** with a signature of the card key. The name is revealed, as before, to the employer whose offer the person asks for.
8. The list of employers a person does not want to hear from stays with their agent: telling the board "hide me from this one" would give the person away.

## Consequences
- The core did not change.
- The present employer can see the card and guess from the text. The gateway's AI is told not to write what gives the person away; nobody can guarantee more.
- Taking tokens and placing a card one after another from one address can be compared by time. Tokens can be taken in advance.
- A card's documents show the issuer: a rare university narrows the circle. Which documents to show is up to the person.
- Deferred: people who hire people (a nanny, a gardener), payment for placing or for search, a talk before the application.
