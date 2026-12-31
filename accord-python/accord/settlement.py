"""Facts, payment plans, conditions and meeting proofs (spec 05), as far as a deal of two sides needs them."""
import re

from .agreements import signed
from .core import Invalid, canonical, fields, is_hash, need, now_ms, rfc3339, to_ms, unb64u
from .identity import verify

FACT = b"accord/fact/v0\n"
MEETING = b"accord/meeting/v0\n"


def make_fact(identity, agreement, role, event, data=None):
    return signed(identity, FACT, {"v": 0, "agreement": agreement, "party": identity.did, "role": role, "event": event,
                                   "data": data, "at": rfc3339(now_ms())})


def check_fact(f, agreement, roles):
    """`roles`: { role: did }, in a shielded escrow the keys of the roles."""
    fields(f, ("v", "agreement", "party", "role", "event", "data", "at", "sig"))
    need(f["v"] == 0 and f["agreement"] == agreement, "a fact about another agreement")
    need(isinstance(f["event"], str) and re.fullmatch(r"[a-z][a-z0-9_]*", f["event"]), "bad event")
    need(roles.get(f["role"]) == f["party"], "the role is held by somebody else")
    verify(f["party"], FACT + canonical({k: v for k, v in f.items() if k != "sig"}), f["sig"], at=to_ms(f["at"]))


def check_meeting(token, key, escrow, now, about=None, peer=None, challenge=None):
    fields(token, ("role", "escrow", "nonce", "at", "sig"), ("about", "challenge", "peer"))
    need(is_hash(token["escrow"]) and token["escrow"] == escrow, "a meeting about another deal")
    unb64u(token["nonce"], 16)
    need(token.get("about") == about, "another act")
    need(peer is None or token.get("peer") == peer, "a token for another side")
    need(challenge is None or token.get("challenge") == challenge, "another challenge")
    need(token["at"] <= now + 60_000, "the token is from the future")
    need("challenge" in token or now - token["at"] <= 300_000, "the token is out of date")
    verify(key, MEETING + canonical({k: v for k, v in token.items() if k != "sig"}), token["sig"], at=token["at"])


# A fact as the network knows it: { role, event, data, received_at }.

def _facts(facts, event, role):
    return [f for f in facts if f["event"] == event and f["role"] == role]


def holds(cond, facts, funded_at, now) -> bool:
    (kind, x), *more = [(k, v) for k, v in cond.items() if k != "by" or "fact" not in cond]
    need(not more, "an unknown condition")
    if kind == "fact":
        return bool(_facts(facts, x, cond["by"]))
    if kind == "all":
        return all(holds(c, facts, funded_at, now) for c in x)
    if kind == "any":
        return any(holds(c, facts, funded_at, now) for c in x)
    if kind == "not":
        return not holds(x, facts, funded_at, now)
    if kind == "after":
        found = _facts(facts, x["fact"], x["by"])
        return bool(found) and now >= found[0]["received_at"] + x["ms"]
    if kind == "deadline":
        return now >= funded_at + x["ms"]
    if kind == "time":
        return now >= x["at"]
    if kind == "agree":
        last = [_facts(facts, x["fact"], role)[-1:] for role in x["by"]]
        return all(last) and len({canonical(f[0]["data"]) for f in last}) == 1
    if kind == "cosigned":
        tokens = [(f["data"] or {}).get("cosign") for f in _facts(facts, x["fact"], x["by"])]
        return any(t and t["role"] == x["with"] and (not x.get("near") or "challenge" in t) for t in tokens)
    raise Invalid(f"a condition this program does not know: {kind}")


def roles_of(cond) -> set:
    """All the roles a condition mentions."""
    if isinstance(cond, list):
        return set().union(*map(roles_of, cond))
    if not isinstance(cond, dict):
        return set()
    named = {r for k in ("by", "with") for r in ([cond[k]] if isinstance(cond.get(k), str) else cond.get(k, []))}
    return named.union(*(roles_of(v) for k, v in cond.items() if k not in ("by", "with")))


def check_plan(plan, roles):
    """The plan of an open escrow names only the roles of the agreement."""
    need(plan["payer"] in roles, "the payer is not a role")
    need(plan["payouts"], "no payouts")
    for p in plan["payouts"]:
        need(p["to"] in roles, "a payout to a role outside the agreement")
        need(type(p["cap"]) is int and p["cap"] > 0, "bad amount")
        need(roles_of([p["release"], p.get("cancel"), p.get("amount_from")]) <= set(roles), "a condition on an unknown role")
    need(roles_of(plan["refund_all"]) <= set(roles), "a condition on an unknown role")


def payout_amount(payout, facts):
    sources = payout.get("amount_from") or []
    for s in sources if isinstance(sources, list) else [sources]:
        found = _facts(facts, s["fact"], s["by"])
        if found:
            return min(payout["cap"], found[0]["data"][s["field"]])
    return payout["cap"]
