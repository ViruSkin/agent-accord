# Tender board (example)

The `supply` schema (ADR 0167, profile `supply/v0`): who supplies what (`supply.supplier`), announced tenders (`supply.tender`, key — `code`, the lot of the auction), answers to questions (`supply.answer`) and, in public
procurement, awards with all bids (`supply.award`). Suppliers subscribe with a standing query (`indexer.query.watch`, spec 03) by category, place or
the claims required, and learn of a new tender at the moment it is published. `lot` holds the whole lot as text: what the buyer later tells a bidder must be the same.
