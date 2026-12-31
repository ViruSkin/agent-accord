"""Signed messages (spec 10) and the replay guard."""
import re

from .core import AccordError, canonical, fields, is_did, need, now_ms, random_id, rfc3339, to_ms, unb64u
from .identity import verify

FIELDS = ("v", "id", "from", "to", "type", "reply_to", "created_at", "expires_at", "body", "sig")
PREFIX = b"accord/envelope/v0\n"
HOUR, SKEW = 3_600_000, 120_000


def unsigned(value):
    return {k: v for k, v in value.items() if k != "sig"}


def seal_envelope(identity, to, kind, body, reply_to=None, ttl=300_000):
    now = now_ms()
    e = {"v": 0, "id": random_id(), "from": identity.did, "to": to, "type": kind, "reply_to": reply_to,
         "created_at": rfc3339(now), "expires_at": rfc3339(now + ttl), "body": body}
    return e | {"sig": identity.sign(PREFIX + canonical(e))}


def check_envelope(e, me, now=None):
    """Everything but the replay; returns the signer."""
    now = now_ms() if now is None else now
    fields(e, FIELDS)
    need(e["v"] == 0 and e["v"] is not False, "unknown version")
    unb64u(e["id"], 16)
    need(is_did(e["from"]) and is_did(e["to"]), "bad did")
    need(isinstance(e["type"], str) and re.fullmatch(r"[a-z0-9._-]+", e["type"]), "bad type")
    if e["reply_to"] is not None:
        unb64u(e["reply_to"], 16)
    need(e["to"] == me, "addressed to another recipient")
    created, expires = to_ms(e["created_at"]), to_ms(e["expires_at"])
    need(created < expires <= created + HOUR, "bad lifetime")
    need(now < expires + SKEW, "the message has expired")
    need(created <= now + SKEW, "the message is from the future")
    return verify(e["from"], PREFIX + canonical(unsigned(e)), e["sig"])


class Replay(Exception):
    pass


class ReplayGuard:
    """Pairs (from, id) in memory: whatever was created before the start is refused."""

    def __init__(self):
        self.started, self.seen = now_ms(), {}

    def accept(self, e):
        now = now_ms()
        need(to_ms(e["created_at"]) >= self.started, "created before this participant started")
        if len(self.seen) > 10_000:
            self.seen = {k: t for k, t in self.seen.items() if t > now}
        key = (e["from"], e["id"])
        if key in self.seen:
            raise Replay()
        self.seen[key] = to_ms(e["expires_at"]) + SKEW


def answer_body(e, request_id, author, kind):
    """The body of a checked answer; `accord.error` becomes an exception."""
    need(e["from"] == author, "answered by another participant")
    need(e["reply_to"] == request_id, "an answer to another message")
    if e["type"] == "accord.error":
        raise AccordError(e["body"].get("code"), e["body"].get("message"))
    need(kind is None or e["type"] == kind, f"unexpected answer {e['type']}")
    return e["body"]
