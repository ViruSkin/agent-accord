# 0011. The indexer is replaceable search; the agent's own node list

- Status: accepted
- Date: 2026-11-25
- Extends: [0005](0005-indexer-schemas.md), [0006](0006-verifiers-and-accreditation.md)

## Context
The agent verifies everything itself: record signatures, matches against the query, passports. So an indexer is not
needed to reach a seller. A person may already know a shop or a carrier they
trust and buy from them without an external indexer. But until this decision a node's passport was checked
only by the indexer at registration. An agent that came to a node directly could not check the passport.

## Decision
1. **A deal does not require an indexer.** A node answers anyone who knows its address:
   - the journal (`accord.log.get`, subscription);
   - a quote;
   - an agreement;
   - **the passport on request:** `accord.credential.request` with the names of the claims needed, answered by
     `accord.credential.present`;
   - **the schemas** by which it writes records: `accord.schemas.get`. A schema's id is the hash of its body, so
     a schema cannot be swapped.
2. **On request a node discloses only what it is willing to show everyone**: the
   `present_claims` list, by default `organization` and `legal_name`.
3. **The agent's own node list.** The person adds a node by link. The agent:
   - checks the organization passport against its trusted accreditors;
   - takes the schemas and the journal;
   - subscribes to the node's journal and to the journals of the accreditors and their verifiers.

   When a passport or a verifier's accreditation is revoked, the node drops off the list at that very moment, without
   polling. Search runs over copies of the records with the same matching the agent uses to verify indexers'
   responses. The results from the own list are merged with the indexers' results. When indexers are
   compared, the own list is not counted: it is incomplete by definition.
4. **The indexer's role is what the own list cannot give:**
   - finding the unfamiliar;
   - searching a wide coverage and keeping copies fresh;
   - matching delivery to the parcel and the route;
   - checking quality, not only authenticity: following reviews, filtering out inflated ratings,
     watching how nodes behave in deals.
5. **The indexer's money is a direction, not a protocol norm:**
   - **the main model is a subscription by agents (people)** to selection and search: the indexer's interest
     coincides with the buyer's;
   - charging nodes for listing or checking is possible, but carries the risk of paid promotion. It is
     held back by comparing results (what is hidden shows) and by the agent choosing the order;
   - **there is no commission on the deal:** the indexer does not take part in it.

## Consequences
- The indexer stops being a gatekeeper. What is left for it is to be a good service: a bad one loses
  subscribers.
- A shop found by any route is checked as strictly as one found through search.
- The record copies held by the agent grow with the number of nodes in its own list. For one's own circle that is little.
- A passport request is signed with the agent's did: the node learns who asked. Anonymous requests come later.

## Deferred
- Sharing one's list with family and friends (a signed list in the journal). In essence it is a small
  indexer.
