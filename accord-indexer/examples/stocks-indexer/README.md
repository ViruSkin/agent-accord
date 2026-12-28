# Example: a securities indexer

The `stocks` schema (ADR 0093): the venue profile `stocks.venue` and securities `stocks.listing` (ISIN, name, settlement
currency). The catalog has no prices: a price is the result of a call auction period, which the venue signs and hands out to the participants.
