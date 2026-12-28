# Example: a hotel indexer (profile `stay`, ADR 0077)

Schema `schema.json`:
- `stay.property` — a place: name, kind (`hotel`, `guesthouse`, `apartment`, `room`), where, amenities;
- `stay.room` — a room type: place, capacity, beds, area, price per night "from", where.

The catalog has no free dates: only the host knows them and answers with a quote for the guest's dates. The agent searches for rooms nearby
(`near`) and with the needed capacity (`capacity` from).
