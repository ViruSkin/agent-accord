# Example: an indexer of property sale listings (schema `property`)

The title transfer sphere (ADR 0078, profile `property/v0`). There is one record, `property.listing`: an object in the title registry
(`property` is its number, the record key), kind (`realty`, `land`, `vehicle`, `vessel`), description, price, place; for a car —
make, model, year, mileage, for a home — area.

The indexer neither checks nor stores the seller's right: the buyer's agent compares the seller's title document with a
fresh registry statement. After the sale the seller takes the listing down.
