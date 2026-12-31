"""Key sets, did, hybrid signatures, key agreement and rotation (spec 01)."""
import secrets
import struct
from dataclasses import dataclass

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA87PrivateKey, MLDSA87PublicKey
from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM1024PrivateKey, MLKEM1024PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from . import slhdsa
from .core import (Invalid, b64u, base58, canonical, fields, hash_id, is_did, is_hash, need, now_ms, parse, rfc3339,
                   sha256, to_ms, unb64u)

NO_NEXT = "sha256:" + "0" * 64
SIGN = {"ed25519": (32, 64), "ml-dsa-87": (2592, 4627), "slh-dsa-sha2-256f": (64, 49856)}  # key, signature
KEM = {"x25519": 32, "ml-kem-1024": 1568}


def hkdf(secret, info, size=32, salt=None):
    return HKDF(hashes.SHA256(), size, salt, info.encode()).derive(secret)


def keys_hash(keyset):
    return hash_id({"sign": keyset["sign"], "kem": keyset["kem"]})


def head_of(keyset):
    return {"v": 1, "keys": keys_hash(keyset), "next": keyset["next"]}


def did_of(head):
    return "did:accord:z" + base58(sha256(canonical(head)))


def check_keys(sign, kem):
    need([k.get("alg") for k in sign] in (list(SIGN)[:2], list(SIGN)), "wrong signature algorithms")
    need([k.get("alg") for k in kem] == list(KEM), "wrong key agreement algorithms")
    for key in sign + kem:
        fields(key, ("alg", "pk"))
        unb64u(key["pk"], SIGN[key["alg"]][0] if key in sign else KEM[key["alg"]])


# ── One-time signature LM-OTS, SHA-256, n = 32, w = 8 (RFC 8554) ──

OTS_TYPE = struct.pack(">I", 4)


def _ots_digits(identifier, c, message):
    q = sha256(identifier + bytes(4) + b"\x81\x81" + c + message)
    return q + struct.pack(">H", sum(255 - b for b in q))


def _ots_chain(identifier, i, value, start, end):
    for j in range(start, end):
        value = sha256(identifier + bytes(4) + struct.pack(">HB", i, j) + value)
    return value


def _ots_public(identifier, ends):
    return b64u(sha256(identifier + bytes(4) + b"\x80\x80" + b"".join(ends)))


def ots_recover(signature: bytes, message: bytes) -> str:
    """The public value of the one-time key that made the signature."""
    need(len(signature) == 1140 and signature[16:20] == OTS_TYPE, "not a one-time signature")
    identifier, c = signature[:16], signature[20:52]
    digits = _ots_digits(identifier, c, message)
    return _ots_public(identifier, [_ots_chain(identifier, i, signature[52 + 32 * i:84 + 32 * i], digits[i], 255)
                                    for i in range(34)])


def _ots_secrets(secret):
    identifier = hkdf(secret, "accord/python/ots", 16)
    return identifier, [sha256(identifier + bytes(4) + struct.pack(">HB", i, 255) + secret) for i in range(34)]


def ots_public(secret: bytes) -> str:
    identifier, xs = _ots_secrets(secret)
    return _ots_public(identifier, [_ots_chain(identifier, i, x, 0, 255) for i, x in enumerate(xs)])


def ots_sign(secret: bytes, message: bytes) -> bytes:
    """MUST be used once for a secret."""
    identifier, xs = _ots_secrets(secret)
    c = secrets.token_bytes(32)
    digits = _ots_digits(identifier, c, message)
    return identifier + OTS_TYPE + c + b"".join(_ots_chain(identifier, i, x, 0, digits[i]) for i, x in enumerate(xs))


# ── Rotation of keys ──

def rotation_bytes(rotation):
    return b"accord/keys/v1\n" + canonical({k: v for k, v in rotation.items() if k != "sig"})


def check_rotations(inception, rotations):
    """Follows the history from the first set; returns (hash of the keys, commitment) of the current one."""
    fields(inception, ("v", "keys", "next"))
    need(inception["v"] == 1 and is_hash(inception["keys"]) and is_hash(inception["next"]), "bad head of a key set")
    did, prev, keys, following, at = did_of(inception), hash_id(inception), inception["keys"], inception["next"], 0
    for n, r in enumerate(rotations, 1):
        fields(r, ("v", "did", "n", "prev", "keys", "next", "at", "leaked", "sig"))
        need(r["v"] == 1 and r["did"] == did and r["n"] == n and r["prev"] == prev, "the rotation does not continue the history")
        need(is_hash(r["keys"]) and is_hash(r["next"]) and isinstance(r["leaked"], bool), "bad rotation")
        need(to_ms(r["at"]) >= at, "the rotation is earlier than the previous one")
        need(following != NO_NEXT, "this set cannot be rotated")
        ots = ots_recover(unb64u(r["sig"]), rotation_bytes(r))
        need(hash_id({"keys": r["keys"], "ots": ots}) == following, "the rotation was not announced")
        prev, keys, following, at = hash_id(r), r["keys"], r["next"], to_ms(r["at"])
    return keys, following


@dataclass
class Signer:
    did: str
    keyset: dict
    rotations: list


# The history of keys first seen for a did; the record of the network replaces it (`network_rotations`).
known_rotations: dict[str, list] = {}


def network_rotations(did, items):
    """`[{ id, time, leaked }]` from the network: its order and its time are the right ones."""
    known_rotations[did] = [{"id": r["id"], "at": r["time"], "leaked": r["leaked"], "network": True} for r in items]


def verify(did, message: bytes, signature, at=None) -> Signer:
    """Spec 01 §Signature. `at` None: it is happening now; otherwise the time (ms) the object carries."""
    raw = unb64u(signature)
    need(raw[:4] == b"AXS3", "not an Accord signature")
    position = 4

    def part():
        nonlocal position
        need(position + 4 <= len(raw), "the signature is cut")
        size = int.from_bytes(raw[position:position + 4])
        position += 4 + size
        need(position <= len(raw), "the signature is cut")
        return raw[position - size:position]

    head_bytes = part()
    head = parse(head_bytes)
    fields(head, ("inception", "rotations", "sign", "kem"))
    need(canonical(head) == head_bytes, "the key set is not canonical")
    need(all(isinstance(head[k], list) for k in ("rotations", "sign", "kem")), "bad key set")
    check_keys(head["sign"], head["kem"])
    keys, following = check_rotations(head["inception"], head["rotations"])
    need(is_did(did) and did_of(head["inception"]) == did, "the signature is by another did")
    need(keys == hash_id({"sign": head["sign"], "kem": head["kem"]}), "the set does not follow from the history")
    data = b"accord/sig/v1\n" + did.encode() + b"\n" + message
    for key in head["sign"]:
        value, pk = part(), unb64u(key["pk"])
        need(len(value) == SIGN[key["alg"]][1], "wrong length of a signature")
        try:
            if key["alg"] == "ed25519":
                Ed25519PublicKey.from_public_bytes(pk).verify(value, data)
            elif key["alg"] == "ml-dsa-87":
                MLDSA87PublicKey.from_public_bytes(pk).verify(value, data)
            else:
                need(slhdsa.verify(pk, data, value), "the slh-dsa signature is wrong")
        except (InvalidSignature, ValueError) as e:
            raise Invalid(f"the {key['alg']} signature is wrong") from e
    need(position == len(raw), "extra bytes in the signature")
    _check_known(did, head["rotations"], at)
    return Signer(did, {"v": 1, "sign": head["sign"], "kem": head["kem"], "next": following}, head["rotations"])


def _check_known(did, rotations, at):
    mine = [{"id": hash_id(r), "at": to_ms(r["at"]), "leaked": r["leaked"]} for r in rotations]
    known = known_rotations.get(did, [])
    shorter = min(len(mine), len(known))
    need([r["id"] for r in mine[:shorter]] == [r["id"] for r in known[:shorter]], "another history of keys is known")
    if len(mine) >= len(known):
        known_rotations[did] = known + mine[len(known):]
        return
    need(at is not None, "the keys have been replaced")
    later = known[len(mine):]
    need(later[0]["at"] > at, "the keys had been replaced before that")
    need(not any(r["leaked"] for r in later), "the keys have leaked")


# ── An identity with secrets ──

class Identity:
    """Keys derived from a 32-byte secret. `next` commits to the set that will replace it."""

    def __init__(self, seed: bytes, next_commitment=NO_NEXT):
        need(len(seed) == 32, "the secret is 32 bytes")
        self.seed = seed
        self.ed = Ed25519PrivateKey.from_private_bytes(hkdf(seed, "accord/key/v1 ed25519"))
        self.ml = MLDSA87PrivateKey.from_seed_bytes(hkdf(seed, "accord/key/v1 ml-dsa-87"))
        self.x = X25519PrivateKey.from_private_bytes(hkdf(seed, "accord/key/v1 x25519"))
        self.kem = MLKEM1024PrivateKey.from_seed_bytes(hkdf(seed, "accord/key/v1 ml-kem-1024", 64))

        def key(alg, private):
            return {"alg": alg, "pk": b64u(private.public_key().public_bytes_raw())}

        self.keyset = {"v": 1, "sign": [key("ed25519", self.ed), key("ml-dsa-87", self.ml)],
                       "kem": [key("x25519", self.x), key("ml-kem-1024", self.kem)], "next": next_commitment}
        self.inception, self.rotations = head_of(self.keyset), []
        self.did = did_of(self.inception)

    def sign(self, message: bytes) -> str:
        head = canonical({"inception": self.inception, "rotations": self.rotations,
                          "sign": self.keyset["sign"], "kem": self.keyset["kem"]})
        data = b"accord/sig/v1\n" + self.did.encode() + b"\n" + message
        return b64u(b"AXS3" + b"".join(struct.pack(">I", len(p)) + p for p in (head, self.ed.sign(data), self.ml.sign(data))))


def next_secrets(next_seed: bytes):
    return hkdf(next_seed, "accord/key/v1 set"), hkdf(next_seed, "accord/key/v1 rotation")


def commitment(next_seed: bytes) -> str:
    """`next`: the keys of the next set and the one-time key that will announce it."""
    set_seed, ots_seed = next_secrets(next_seed)
    return hash_id({"keys": keys_hash(Identity(set_seed).keyset), "ots": ots_public(ots_seed)})


def rotate(identity: Identity, next_seed: bytes, following=NO_NEXT, leaked=False) -> Identity:
    """The identity after the rotation; `next_seed` MUST be destroyed then."""
    set_seed, ots_seed = next_secrets(next_seed)
    new = Identity(set_seed, following)
    record = {"v": 1, "did": identity.did, "n": len(identity.rotations) + 1,
              "prev": hash_id(identity.rotations[-1] if identity.rotations else identity.inception),
              "keys": keys_hash(new.keyset), "next": following, "at": rfc3339(now_ms()), "leaked": leaked}
    record["sig"] = b64u(ots_sign(ots_seed, rotation_bytes(record)))
    new.did, new.inception, new.rotations = identity.did, identity.inception, identity.rotations + [record]
    check_rotations(new.inception, new.rotations)
    return new


# ── Key agreement ──

def agree_to(did, kem_keys, purpose):
    """For a sender: (epk, kct, key)."""
    own = X25519PrivateKey.generate()
    epk = own.public_key().public_bytes_raw()
    shared = own.exchange(X25519PublicKey.from_public_bytes(unb64u(kem_keys[0]["pk"], 32)))
    secret, kct = MLKEM1024PublicKey.from_public_bytes(unb64u(kem_keys[1]["pk"], 1568)).encapsulate()
    return epk, kct, hkdf(shared + secret, "accord/kem/v1 " + purpose, salt=epk + kct + did.encode())


def agree_from(did, x, kem, epk: bytes, kct: bytes, purpose):
    """For the recipient `did` with the secrets `x` and `kem`."""
    shared = x.exchange(X25519PublicKey.from_public_bytes(epk))
    return hkdf(shared + kem.decapsulate(kct), "accord/kem/v1 " + purpose, salt=epk + kct + did.encode())
