# Example: a grocery indexer

It has its own `food` schema, stricter than the general `goods`: only `food.*` categories, and every listing
must have:
- ingredients, allergens, storage conditions, shelf life (days), energy and nutrition facts per 100 g;
- a "best before" date for every variant;
- how many hours it may be in transit (`delivery_constraints.max_hours`).

Attributes that are not described are not accepted (`strict`).

A search for "no nuts and no milk" is the filter `{ path: "specs.allergens", op: "none", values: ["nuts", "milk"] }`.

Schemas are set by indexers (ADR 0005). A shop publishes the same listing as a separate record
for each schema: a shorter one for the general schema, a more detailed one for the grocery schema.
