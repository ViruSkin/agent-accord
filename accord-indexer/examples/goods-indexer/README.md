# Example: a goods indexer

A particular indexer on the `accord-indexer` framework: it accepts shops with an organization
passport and their catalogs under the schema [schema.json](schema.json).

The schema describes the shop profile, locations (warehouses, shops, pickup points), catalog
listings with variants, and carrier profiles (service area and rates). It covers piece, packaged and weighed goods, stock by
location and delivery constraints. This is an **example**, not a standard: another indexer
will publish its own schema.

```bash
bun run cli init --data data/goods --schema examples/goods-indexer/schema.json \
  --accreditor <accreditor did>=http://127.0.0.1:7100 --claims organization,legal_name
bun run cli serve --data data/goods --port 7300
bun run cli participants --data data/goods
bun run cli records <shop did> --data data/goods
```

## v0.3
- Every variant has a **package** (`package`): weight, dimensions, fragility, storage. Delivery cannot be priced without it.
- **Attributes by category** (`attribute_sets`, checked on admission); the sets are not strict (other attributes are allowed too):
  - food (`food`, `food.dairy`) — ingredients, allergens, storage, shelf life, nutrition facts, "best before";
  - clothing (`apparel`, `apparel.shoes`) — size INT / RU / EU, color, height, gender, material, season;
  - electronics (`electronics`, `.laptops`, `.phones`, `.appliances`) — model, warranty (required), specifications;
  - furniture, paints, lamps, hoses, fasteners.
- **A carrier** declares the maximum weight and side, whether it accepts fragile items, and the surcharge per kilogram.
- The grocery schema is stricter — `examples/food-indexer`.
