"""Records, redacted records and the journal (spec 02)."""
import json
import os

from .core import (canonical, fields, hash_id, is_did, is_hash, need, now_ms, parse, random_id, rfc3339,
                   to_ms, unb64u)
from .identity import verify

PREFIX = b"accord/record/v0\n"
CONTENT = ("type", "schema", "body", "visibility", "salt")
FIELDS = ("v", "author", "seq", "prev", "created_at", *CONTENT, "sig")
REDACTED = ("v", "author", "seq", "prev", "created_at", "open", "content", "sig", "redacted")


def header(record):
    common = {k: record[k] for k in ("v", "author", "seq", "prev", "created_at")}
    if record.get("redacted"):
        return common | {"open": record["open"], "content": record["content"]}
    return common | {"open": record["visibility"] == "public", "content": hash_id({k: record[k] for k in CONTENT})}


def record_id(record):
    return hash_id(header(record) | {"sig": record["sig"]})


def redact(record):
    return header(record) | {"sig": record["sig"], "redacted": True}


def check_record(r):
    """Form and signature; returns the signer."""
    need(isinstance(r, dict), "not a record")
    if "redacted" in r:
        fields(r, REDACTED, ("removed",))
        need(r["redacted"] is True and isinstance(r["open"], bool) and is_hash(r["content"]), "bad redacted record")
        need(not r["open"] or is_hash(r.get("removed")), "a public record is being hidden")
    else:
        fields(r, FIELDS)
        need(isinstance(r["type"], str) and r["type"], "bad type")
        need(r["schema"] is None or is_hash(r["schema"]), "bad schema")
        if r["visibility"] == "public":
            need(r["salt"] is None, "salt in a public record")
        else:
            to = r["visibility"].get("to") if isinstance(r["visibility"], dict) else None
            need(r["visibility"] == "private" or (list(r["visibility"]) == ["to"] and isinstance(to, list) and to
                                                  and all(map(is_did, to))), "bad visibility")
            unb64u(r["salt"], 16)
    need(r["v"] == 0 and is_did(r["author"]), "bad version or author")
    need(type(r["seq"]) is int and r["seq"] >= 0, "bad seq")
    need(r["prev"] is None if r["seq"] == 0 else is_hash(r["prev"]), "bad prev")
    return verify(r["author"], PREFIX + canonical(header(r)), r["sig"], at=to_ms(r["created_at"]))


def check_chain(records, head=None):
    """The records continue the head `{ author, seq, id }`; returns the new head."""
    for r in records:
        signer = check_record(r)
        if head:
            need(r["author"] == head["author"] and r["seq"] == head["seq"] + 1 and r["prev"] == head["id"],
                 "the record does not continue the journal")
            need(len(signer.rotations) >= head.get("sets", 0), "signed by a set that has been rotated out")
        else:
            need(r["seq"] == 0, "the journal does not start from the first record")
        sets = max(len(signer.rotations), (head or {}).get("sets", 0))
        if r.get("type") == "accord.keys.rotated":
            need(r["visibility"] == "public", "a rotation must be public")
            sets = max(sets, r["body"]["n"])
        head = {"author": r["author"], "seq": r["seq"], "id": record_id(r), "sets": sets}
    return head


def is_fork(a, b):
    """Two different records of one author in one place, both signed."""
    check_record(a), check_record(b)
    return a["author"] == b["author"] and a["seq"] == b["seq"] and record_id(a) != record_id(b)


class Journal:
    """One's own journal: a line of JSON per record, on the disk before anybody sees it."""

    def __init__(self, identity, path):
        self.identity, self.records, self.listeners = identity, [], []
        self.file = open(path, "ab+")
        self.file.seek(0)
        self.records = [parse(line) for line in self.file]
        self.head = check_chain(self.records)
        need(not self.head or self.head["author"] == identity.did, "the journal of another author")

    def append(self, kind, body, schema=None, visibility="public"):
        r = {"v": 0, "author": self.identity.did, "seq": len(self.records),
             "prev": self.head["id"] if self.head else None, "type": kind, "schema": schema, "body": body,
             "visibility": visibility, "created_at": rfc3339(now_ms()),
             "salt": None if visibility == "public" else random_id()}
        r["sig"] = self.identity.sign(PREFIX + canonical(header(r)))
        head = check_chain([r], self.head)
        self.file.write(json.dumps(r, ensure_ascii=False).encode() + b"\n")
        self.file.flush()
        os.fsync(self.file.fileno())
        self.records.append(r)
        self.head = head
        for listener in list(self.listeners):
            listener(r)
        return r

    def view(self, record, reader):
        seen = record["visibility"]
        visible = seen == "public" or reader == self.identity.did or (isinstance(seen, dict) and reader in seen["to"])
        return record if visible else redact(record)

    def public_head(self):
        return {k: self.head[k] for k in ("author", "seq", "id")} if self.head else None
