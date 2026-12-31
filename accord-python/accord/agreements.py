"""Quotes, offers, acceptances and agreements (spec 04)."""
from .core import canonical, fields, hash_id, is_did, need, now_ms, random_id, rfc3339, to_ms, unb64u
from .identity import verify

QUOTE = b"accord/quote/v0\n"
OFFER = b"accord/offer/v0\n"
ACCEPTANCE = b"accord/acceptance/v0\n"
DEAL_KEY = b"accord/deal-key/v2\n"


def signed(identity, prefix, value):
    return value | {"sig": identity.sign(prefix + canonical(value))}


def check_signed(did, prefix, value, at=None):
    return verify(did, prefix + canonical({k: v for k, v in value.items() if k != "sig"}), value["sig"], at)


def make_quote(identity, to, profile, request, terms, ttl):
    now = now_ms()
    issued = rfc3339(now)
    if "deal_key" in terms:  # "this key is mine", with the time of the quote
        binding = {"deal_key": terms["deal_key"], "issuer": identity.did, "at": issued}
        terms = terms | {"deal_key_proof": identity.sign(DEAL_KEY + canonical(binding))}
    return signed(identity, QUOTE, {"v": 0, "id": random_id(), "issuer": identity.did, "to": to, "profile": profile,
                                    "request": request, "terms": terms, "issued_at": issued, "expires_at": rfc3339(now + ttl)})


def check_quote(q):
    fields(q, ("v", "id", "issuer", "to", "profile", "request", "terms", "issued_at", "expires_at", "sig"))
    need(q["v"] == 0 and is_did(q["issuer"]) and is_did(q["to"]), "bad quote")
    unb64u(q["id"], 16)
    need(to_ms(q["issued_at"]) < to_ms(q["expires_at"]), "bad lifetime of the quote")
    check_signed(q["issuer"], QUOTE, q, to_ms(q["issued_at"]))


def make_offer(identity, profile, roles, terms, quotes, ttl):
    now = now_ms()
    return signed(identity, OFFER, {"v": 0, "id": random_id(), "author": identity.did, "profile": profile, "roles": roles,
                                    "terms": terms, "quotes": quotes, "created_at": rfc3339(now),
                                    "expires_at": rfc3339(now + ttl)})


def check_offer(o):
    """Form, signatures and quotes; returns the id of the offer and of the future agreement."""
    fields(o, ("v", "id", "author", "profile", "roles", "terms", "quotes", "created_at", "expires_at", "sig"), ("principals",))
    need(o["v"] == 0 and isinstance(o["roles"], dict) and all(map(is_did, o["roles"].values())), "bad offer")
    need(isinstance(o["quotes"], list) and isinstance(o["terms"], dict) and isinstance(o["profile"], str), "bad offer")
    unb64u(o["id"], 16)
    need(o["author"] in o["roles"].values(), "the author holds no role")
    created = to_ms(o["created_at"])
    need(created < to_ms(o["expires_at"]), "bad lifetime of the offer")
    for q in o["quotes"]:
        check_quote(q)
        need(q["to"] == o["author"], "a quote issued to somebody else")
        need(q["issuer"] in o["roles"].values(), "a quote of an outsider")
        need(to_ms(q["issued_at"]) <= created < to_ms(q["expires_at"]), "the quote was not in force")
    check_signed(o["author"], OFFER, o, created)
    return hash_id(o)


def accept(identity, offer_id):
    return signed(identity, ACCEPTANCE, {"v": 0, "offer": offer_id, "party": identity.did, "accepted_at": rfc3339(now_ms())})


def check_agreement(agreement):
    """Returns (id, [parties that have not accepted])."""
    fields(agreement, ("offer", "acceptances"))
    offer = agreement["offer"]
    offer_id = check_offer(offer)
    waiting = set(offer["roles"].values()) - {offer["author"]}
    for a in agreement["acceptances"]:
        fields(a, ("v", "offer", "party", "accepted_at", "sig"), ("principal",))
        need(a["v"] == 0 and a["offer"] == offer_id, "the acceptance of another offer")
        need(a["party"] in waiting, "an acceptance from an outsider or a second one")
        at = to_ms(a["accepted_at"])
        need(to_ms(offer["created_at"]) <= at < to_ms(offer["expires_at"]), "accepted outside the term of the offer")
        check_signed(a["party"], ACCEPTANCE, a, at)
        waiting.remove(a["party"])
    return offer_id, sorted(waiting)
