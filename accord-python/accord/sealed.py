"""Values sealed for some of the readers (spec 04 §Private terms)."""
import secrets

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .core import Invalid, b64u, canonical, fields, need, parse, sha256, unb64u
from .identity import agree_from, agree_to

ALG = "x25519-mlkem1024-hkdf-sha256-aes256gcm"
AAD = b"accord/sealed/v1"


def _commit(key, contents):
    return b64u(sha256(b"accord/sealed-commit/v1\n" + key + sha256(contents)))


def seal(value, readers):
    """`readers`: [(did, key set), …]."""
    contents, key, nonce = canonical(value), secrets.token_bytes(32), secrets.token_bytes(12)
    recipients = []
    for did, keyset in readers:
        epk, kct, wrap = agree_to(did, keyset["kem"], "sealed")
        n = secrets.token_bytes(12)
        recipients.append({"to": did, "epk": b64u(epk), "kct": b64u(kct), "nonce": b64u(n),
                           "key": b64u(AESGCM(wrap).encrypt(n, key, AAD))})
    return {"v": 1, "alg": ALG, "recipients": recipients, "nonce": b64u(nonce),
            "ct": b64u(AESGCM(key).encrypt(nonce, contents, AAD)), "commit": _commit(key, contents)}


def unseal(sealed, identity):
    fields(sealed, ("v", "alg", "recipients", "nonce", "ct", "commit"))
    need(sealed["v"] == 1 and sealed["alg"] == ALG, "unknown sealing")
    for capsule in sealed["recipients"]:
        if capsule.get("to", identity.did) != identity.did:
            continue
        try:
            wrap = agree_from(identity.did, identity.x, identity.kem, unb64u(capsule["epk"], 32),
                              unb64u(capsule["kct"], 1568), "sealed")
            key = AESGCM(wrap).decrypt(unb64u(capsule["nonce"], 12), unb64u(capsule["key"]), AAD)
            contents = AESGCM(key).decrypt(unb64u(sealed["nonce"], 12), unb64u(sealed["ct"]), AAD)
        except (InvalidTag, KeyError):
            continue
        need(_commit(key, contents) == sealed["commit"], "the commitment does not match the contents")
        return parse(contents)
    raise Invalid("not sealed for this reader")
