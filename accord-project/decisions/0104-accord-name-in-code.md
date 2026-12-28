# 0104. The name in code: Accord instead of AOX

- Status: accepted
- Date: 2026-12-28

## Context
The project is called Agent Accord, and so are the site and the common repository. The working name AOX remained in the
code, the protocol and the documentation. The code is open, and two names are confusing; the later we change it, the
more of other people's links will break.

## Decision
| What | Was | Became |
|---|---|---|
| Repositories and packages | `aox-*` | `accord-*` |
| Participant identifier | `did:aox:z…` | `did:accord:z…` |
| Signature and key derivation labels | `aox/<what>/vN` | `accord/<what>/vN` |
| Message and record kinds | `aox.*` | `accord.*` |
| AP2 payment method | `aox.accord` | `accord.money` |
| Gateway skills | `aox_*` | `accord_*` |
| Introduction | `/.well-known/aox.json`, `/aox.md`, `/aox/v0/messages` | `/.well-known/accord.json`, `/accord.md`, `/accord/v0/messages` |
| Signature in JOSE | `AOX-HYBRID` | `ACCORD-HYBRID` |
| Environment variables | `AOX_*` | `ACCORD_*` |

In texts it is Accord; the full name of the project is Agent Accord.

## Consequences
- The labels are part of the signed bytes and of key derivation: the same seed yields a different `did`, and old
  signatures do not verify. There is no compatibility with the old name: there were no releases. The test vectors were
  rebuilt.
- Local network data created before the renaming does not fit: `bun run local` starts from a clean state.
- The earlier ADRs were rewritten for the new name; the meaning of the decisions did not change.
- The proof circuits (Noir) were not rebuilt: they do not contain the name, except in the author line.

## Alternatives considered
- **Rename only the texts and repositories.** Rejected: the old name would stay in the protocol, where it cannot be
  changed later.
- **The prefix `agent-accord-`.** Rejected: it is long, and "Accord network" and "Accord currency" are already in the
  glossary.
