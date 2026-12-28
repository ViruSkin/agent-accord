# 0006. Verifiers, passports and accreditation

- Status: accepted as a direction
- Date: 2026-11-23

## Context

The agent and the shop need to know whom they are dealing with. Is there a living person behind the agent, or
is it a bot inflating reviews? Is the shop a real organization or a fly-by-night one?
Signatures prove only that a record was made with a key, not whose key it is.

## Decision

1. A **verifier** (certification authority) works like a notary. It checks a participant
   and issues a **passport** — a signed statement about them. Issuance MAY be paid.
2. There are two kinds of passport:
   - **agent passport** — there is a real person behind the agent;
   - **organization passport** — issued to a node and confirms that a real
     organization (a shop, a carrier) stands behind it. Nodes are checked by the same verifiers.
3. An **accreditor** keeps a **registry of accredited verifiers**. To get into the
   registry, a verifier puts up a **stake**. The stake protects against abuse:
   it can be lost for issuing false passports. It also keeps verifiers from
   multiplying without limit, because entry costs money.
4. The stake is held in the Accord ledger (ADR 0004).
5. **Protocol: there can be many accreditors.** Each agent and each indexer decides
   for itself which accreditors to trust. This is its list of trusted roots. That is how
   the ideal world works.
6. **Concept: one accreditor in the role of the state.** In the real world accreditation
   will run into the law and will be under state control anyway. So the concept
   has a single accreditor, and everyone trusts it by default. The protocol, however, is not
   tied to a single accreditor, and a second one can be added without changing the core.

## Chain of trust

```
Accreditor ──(registry: verifier V is accredited, stake is paid)──► Verifier
Verifier ──(passport: a person / organization stands behind key K)──► Participant
The agent or indexer checks: passport signature → V is in the registry → I trust the accreditor
```

## Addendum (2026-11-23): privacy

- **The passport is not published.** It is handed to its holder. Only the accreditor's journal
  of accreditations and the verifier's revocation log (by passport number) are public.
- **Selective disclosure** instead of access levels. The claims in a passport are hidden behind
  hashes, and the holder shows only the ones needed.
- **Audience-bound temporary passport** — for cases where personal data is needed: for
  a specific recipient and for a short time.
- **Unlinkability:** different dids for different recipients and a batch of passports. Zero
  knowledge is deferred.
- Revocation of an accreditation takes effect **from a date**: passports issued earlier remain
  valid.

Details — `accord-protocol/spec/09-verification.md`.

## Consequences

- The agent can require an organization passport from a shop before a deal, and the indexer at
  registration. The shop can require an agent passport from the buyer.
- Forfeiting a stake requires examining the violation, so it is tied to the arbiter (deferred).

## Deferred
- The procedure for forfeiting a stake and who decides on it.
- The size of the stake, the fee for a passport.
- Protection against one person obtaining many passports from different verifiers.
