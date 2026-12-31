"""Audit copies and tags that every shielded transaction carries (spec 11)."""
import hashlib
import hmac
import secrets
from itertools import combinations

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .core import b64u, canonical, hash_id, parse, sha256, unb64u
from .identity import agree_from, agree_to

ALG = "shamir-gf256+x25519-mlkem1024+aes256gcm"


def _mul(a, b):
    out = 0
    while b:
        out ^= a * (b & 1)
        a, b = (a << 1) ^ (0x11b * (a >> 7)), b >> 1
    return out


def split(secret: bytes, n, k):
    """Shares x = 1…n; any k give the secret."""
    coefficients = [secret] + [secrets.token_bytes(len(secret)) for _ in range(k - 1)]
    out = []
    for x in range(1, n + 1):
        y = bytes(len(secret))
        for c in reversed(coefficients):
            y = bytes(_mul(v, x) ^ w for v, w in zip(y, c))
        out.append((x, y))
    return out


def combine(shares) -> bytes:
    out = bytes(len(shares[0][1]))
    for x, y in shares:
        weight = 1
        for other, _ in shares:
            if other != x:
                quotient = other
                for _ in range(254):  # division by (other - x)
                    quotient = _mul(quotient, other ^ x)
                weight = _mul(weight, quotient)
        out = bytes(a ^ _mul(b, weight) for a, b in zip(out, y))
    return out


def _share_hash(context, x, share):
    return b64u(sha256(b"accord/audit-share/v2\n" + context + b"\n" + str(x).encode() + b"\n" + share))


def context_of(commitments) -> bytes:
    """What the copy is sealed for: a copy moved to another transaction does not open."""
    return hash_id({"cms": commitments}).encode()


def seal_copy(value, commitments, members, k):
    """`members`: [(did, key set), …] in the order of the jurisdiction."""
    context = context_of(commitments)
    aad, key = b"accord/audit/v2\n" + context, secrets.token_bytes(32)
    shares = []
    for (did, keyset), (x, share) in zip(members, split(key, len(members), k)):
        epk, kct, wrap = agree_to(did, keyset["kem"], "audit-share")
        nonce = secrets.token_bytes(12)
        shares.append({"to": did, "x": x, "h": _share_hash(context, x, share), "epk": b64u(epk), "kct": b64u(kct),
                       "nonce": b64u(nonce), "ct": b64u(AESGCM(wrap).encrypt(nonce, share, aad))})
    nonce = secrets.token_bytes(12)
    return {"v": 1, "alg": ALG, "k": k, "shares": shares, "nonce": b64u(nonce),
            "ct": b64u(AESGCM(key).encrypt(nonce, canonical(value), aad))}


def open_copy(copy, commitments, identities):
    """For auditors (and tests): `identities` { did: Identity }."""
    context = context_of(commitments)
    aad, shares = b"accord/audit/v2\n" + context, []
    for s in copy["shares"]:
        if s["to"] in identities:
            who = identities[s["to"]]
            wrap = agree_from(who.did, who.x, who.kem, unb64u(s["epk"]), unb64u(s["kct"]), "audit-share")
            share = AESGCM(wrap).decrypt(unb64u(s["nonce"]), unb64u(s["ct"]), aad)
            if _share_hash(context, s["x"], share) == s["h"]:
                shares.append((s["x"], share))
    return parse(AESGCM(combine(shares[:copy["k"]])).decrypt(unb64u(copy["nonce"]), unb64u(copy["ct"]), aad))


def tag(keys, sets, k):
    """`keys`: the tag key each auditor has given us, `sets`: the numbers of their key sets."""
    r = secrets.token_bytes(16)
    t = [hmac.new(sha256(b"accord/audit-tag-set/v0\n" + b"".join(s)), r, hashlib.sha256).digest()[:16]
         for s in combinations(keys, k)]
    return {"r": b64u(r), "t": [b64u(x) for x in t], "g": sets}
