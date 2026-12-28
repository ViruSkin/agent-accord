# 0028. Licenses: CC BY 4.0 and Apache 2.0

- Status: accepted
- Date: 2026-11-28

## Context
The project is a concept that others must be able to take and deploy: states, banks, developers. Without a license,
by law nobody has the right to use the specification or run the code.

## Decision
- **Texts, the specification, schemas, reference examples** (`accord-protocol`, `accord-project`, the texts of the site
  and the WhitePaper) — CC BY 4.0: free to use, modify and deploy, including commercially, with attribution.
- **Code** (`accord-core`, all participants, `accord-e2e`, `accord-sim`, `accord-observer`, the site's code) — Apache
  2.0: the same plus an explicit grant of contributors' patents and protection against patent claims.
- Attribution is to the "Agent Accord Project".

## Rejected
- MIT — no patent grant: an adopting institution needs clarity.
- Licenses that require derivatives to be open (GPL, CC BY-SA) — they hinder adoption in closed government and
  banking systems.
