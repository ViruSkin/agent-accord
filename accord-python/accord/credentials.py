"""Passports and the chain of trust behind them (spec 09)."""
from .core import canonical, fields, hash_id, is_did, is_hash, need, to_ms, unb64u
from .identity import verify

FIELDS = ("v", "id", "kind", "issuer", "subject", "audience", "issued_at", "expires_at", "digests", "sig")


class Trust:
    """What the journals of trusted accreditors and of verifiers say. The caller checks the chains (records.check_chain)."""

    def __init__(self, accreditors):
        self.accreditors = set(accreditors)
        self.accreditations, self.withdrawn, self.revoked = {}, {}, set()

    def add(self, record_id, record):
        if record.get("redacted"):
            return
        body, author = record["body"], record["author"]
        if record["type"] == "accord.accreditation" and author in self.accreditors:
            self.accreditations[(author, record_id)] = body
        elif record["type"] == "accord.accreditation.revoke":
            self.withdrawn[(author, body["accreditation"])] = to_ms(body["since"])
        elif record["type"] == "accord.credential.revoke":
            self.revoked.update((author, i) for i in [body["credential"], *body.get("copies", [])])

    def accredited(self, verifier, kind, at):
        for key, a in self.accreditations.items():
            if a["verifier"] == verifier and kind in a["kinds"] and to_ms(a["valid_from"]) <= at < to_ms(a["valid_until"]) \
                    and at < self.withdrawn.get(key, at + 1):
                return True
        return False


def check_credential(c, disclosures, trust, now, subject=None, me=None):
    """Returns the disclosed claims { name: value }."""
    fields(c, FIELDS)
    unb64u(c["id"], 16)
    need(c["v"] == 0 and is_did(c["issuer"]) and is_did(c["subject"]), "bad passport")
    need(c["digests"] == sorted(set(c["digests"])) and all(map(is_hash, c["digests"])), "bad hashes of the claims")
    issued, expires = to_ms(c["issued_at"]), to_ms(c["expires_at"])
    verify(c["issuer"], b"accord/credential/v0\n" + canonical({k: v for k, v in c.items() if k != "sig"}), c["sig"], at=issued)
    need(subject is None or c["subject"] == subject, "the passport of another participant")
    need(c["audience"] is None or c["audience"] == me, "the passport is for another recipient")
    need(issued <= now < expires, "the passport is not in force")
    need(trust.accredited(c["issuer"], c["kind"], issued) and trust.accredited(c["issuer"], c["kind"], now),
         "the verifier is not accredited")
    need((c["issuer"], c["id"]) not in trust.revoked, "the passport is revoked")
    claims = {}
    for d in disclosures:
        fields(d, ("salt", "name", "value"))
        need(hash_id(d) in c["digests"], "a claim that is not in the passport")
        need(d["name"] not in claims, "a claim is disclosed twice")
        claims[d["name"]] = d["value"]
    return claims
