"""Canonical JSON, hash ids, encodings and time (spec 02 §Canonical serialization)."""
import base64
import hashlib
import json
import re
import secrets
import time
from datetime import datetime, timezone

MAX_INT = 2**53 - 1
B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
DID = re.compile(r"did:accord:z[1-9A-HJ-NP-Za-km-z]{32,44}")
HASH_ID = re.compile(r"sha256:[0-9a-f]{64}")
TIME = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z")


class Invalid(Exception):
    """An object that MUST NOT be accepted."""


class AccordError(Exception):
    """A refusal that is sent to the other side as `accord.error`."""

    def __init__(self, code, message):
        super().__init__(f"{code}: {message}")
        self.code, self.message = code, message


def need(ok, why):
    if not ok:
        raise Invalid(why)


def _check(value):
    if value is None or isinstance(value, bool):
        return
    if isinstance(value, int):
        need(abs(value) <= MAX_INT, "a number is not a safe integer")
    elif isinstance(value, str):
        need(not any(0xD800 <= ord(c) <= 0xDFFF for c in value), "a lone surrogate in a string")
    elif isinstance(value, list):
        for item in value:
            _check(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            need(isinstance(key, str), "a key is not a string")
            _check(key)
            _check(item)
    else:
        raise Invalid(f"not Accord data: {type(value).__name__}")


def _ordered(value):
    if isinstance(value, dict):  # JCS sorts keys by UTF-16 code units
        return {k: _ordered(value[k]) for k in sorted(value, key=lambda k: k.encode("utf-16-be"))}
    return [_ordered(v) for v in value] if isinstance(value, list) else value


def canonical(value) -> bytes:
    """JCS (RFC 8785); numbers are safe integers only."""
    _check(value)
    return json.dumps(_ordered(value), ensure_ascii=False, separators=(",", ":")).encode()


def parse(data):
    """JSON of a message. `1.0` is the integer 1, as in JCS; other fractions are refused."""

    def number(text):
        need(float(text).is_integer(), "a fractional number")
        return int(float(text))

    def constant(text):
        raise Invalid(text)

    try:
        return json.loads(data, parse_float=number, parse_constant=constant)
    except (ValueError, OverflowError, RecursionError) as e:
        raise Invalid("not JSON") from e


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def hash_id(value) -> str:
    return "sha256:" + sha256(canonical(value)).hex()


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64u(text, size=None) -> bytes:
    need(isinstance(text, str) and re.fullmatch(r"[A-Za-z0-9_-]*", text), "not base64url")
    try:
        data = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except ValueError as e:
        raise Invalid("not base64url") from e
    need(b64u(data) == text, "not canonical base64url")
    need(size is None or len(data) == size, "wrong length")
    return data


def random_id() -> str:
    return b64u(secrets.token_bytes(16))


def base58(data: bytes) -> str:
    n, out = int.from_bytes(data), ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(data) - len(data.lstrip(b"\0"))) + out


def is_did(value) -> bool:
    return isinstance(value, str) and bool(DID.fullmatch(value))


def is_hash(value) -> bool:
    return isinstance(value, str) and bool(HASH_ID.fullmatch(value))


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def rfc3339(ms: int) -> str:
    return datetime.fromtimestamp(ms // 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{ms % 1000:03d}Z"


def to_ms(text) -> int:
    need(isinstance(text, str) and TIME.fullmatch(text), "not an RFC 3339 time in UTC")
    try:
        whole = datetime.strptime(text[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    except ValueError as e:
        raise Invalid("not a time") from e
    fraction = text[20:-1] if text[19] == "." else ""
    return int(whole.timestamp()) * 1000 + int((fraction + "000")[:3])


def fields(value, required, optional=()):
    """The object has exactly these fields."""
    need(isinstance(value, dict), "not an object")
    missing = set(required) - set(value)
    extra = set(value) - set(required) - set(optional)
    need(not missing, f"missing fields: {sorted(missing)}")
    need(not extra, f"extra fields: {sorted(extra)}")
