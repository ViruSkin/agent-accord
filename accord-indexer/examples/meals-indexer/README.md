# Example: a meal delivery indexer (schema `meals`)

Profile `food/v0` (`accord-protocol/spec/domains/food`, ADR 0038).

- `meals.kitchen` — the kitchen's profile: name, cuisine (`thai`, `japanese`…), place.
- `meals.dish` (key — `code`): name, cuisine, price, vegetarian or not, the kitchen's place.
- `meals.courier` — a courier: place, radius, price per trip.

The indexer does not check the food license: the buyer's agent checks it by the kitchen's passport in the quote.

Not to be confused with `food-indexer`: that is a grocery catalog of shops (ingredients, allergens, shelf life).
