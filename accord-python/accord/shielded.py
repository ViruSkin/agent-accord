"""Notes, lines and wallets of the shielded part of the network (spec 12 §Shielded wallets, §Shielded escrow)."""
import secrets

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM1024PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .core import Invalid, b64u, canonical, need, parse, sha256, unb64u
from .identity import agree_from, agree_to, hkdf
from .poseidon import P, hash_fields

NOTE, NF, LINE, AMOUNT, RHO, SEEN, VIEW, AUTH, ADDRESS = 1, 2, 5, 6, 18, 19, 20, 21, 22


def field_of(data: bytes) -> int:
    return int.from_bytes(sha256(data)) % P


def asset_of(currency: str) -> int:
    return int.from_bytes(currency.encode())


def hexed(x: int) -> str:
    return f"0x{x:064x}"


def unhex(text) -> int:
    need(isinstance(text, str) and len(text) == 66 and text[:2] == "0x", "not a field element")
    try:
        x = int(text[2:], 16)
    except ValueError as e:
        raise Invalid("not a field element") from e
    need(x < P and hexed(x) == text, "not a field element")
    return x


def random_field() -> int:
    return secrets.randbelow(P)


def note(value, currency, owner, rho) -> int:
    return hash_fields([value, asset_of(currency), owner, rho], NOTE)


def amount(value, blind) -> int:
    return hash_fields([value, blind], AMOUNT)


def line(o, escrow, index) -> int:
    """The hash of a payout line from its opening."""
    return hash_fields([o["cap"], asset_of(o["currency"]), field_of(escrow.encode()), index,
                        unhex(o["recipient"]["owner"]), unhex(o["payer"]["owner"]), unhex(o["blind"])], LINE)


class Wallet:
    """The shielded wallet of a participant: its address and the notes that come to it."""

    def __init__(self, identity):
        self.identity = identity
        self.sk = field_of(sha256(identity.seed + b"accord/shielded/sk/v0"))
        self.nk = hash_fields([self.sk], VIEW)
        self.owner = hash_fields([self.nk, hash_fields([self.sk], AUTH), 0], ADDRESS)
        seed = sha256(identity.seed + b"accord/shielded/view/v0")
        self.x = X25519PrivateKey.from_private_bytes(hkdf(seed, "accord/key/v1 x25519"))
        self.kem = MLKEM1024PrivateKey.from_seed_bytes(hkdf(seed, "accord/key/v1 ml-kem-1024", 64))
        view = self.x.public_key().public_bytes_raw() + self.kem.public_key().public_bytes_raw()
        self.address = {"did": identity.did, "owner": hexed(self.owner), "view": b64u(view)}

    def nullifier(self, cm) -> int:
        return hash_fields([self.nk, cm], NF)

    def mine(self, output):
        """The note if this output `{ index, cm, note }` of the pool belongs to the wallet, or None."""
        n = self.open(output["note"])
        try:
            if n and unhex(n["owner"]) == self.owner and \
                    hexed(note(n["value"], n["currency"], self.owner, unhex(n["rho"]))) == output["cm"]:
                return n | {"nf": hexed(self.nullifier(unhex(output["cm"])))}
        except (Invalid, KeyError, TypeError):
            pass
        return None

    def open(self, box):
        """What is encrypted for this wallet (by its viewing key or by its did), or None."""
        for did, x, kem in ((view_name(self.address["view"]), self.x, self.kem),
                            (self.identity.did, self.identity.x, self.identity.kem)):
            try:
                return open_box(box, did, x, kem)
            except InvalidTag:
                pass
        return None


def view_name(view):
    return "view:" + sha256(unb64u(view, 1600)).hex()


def open_box(box, did, x, kem):
    key = agree_from(did, x, kem, unb64u(box["epk"], 32), unb64u(box["kct"], 1568), "note")
    return parse(AESGCM(key).decrypt(unb64u(box["nonce"], 12), unb64u(box["ct"]), None))


def box_for(address, value):
    """Encrypts for a shielded address."""
    view = unb64u(address["view"], 1600)
    epk, kct, key = agree_to(view_name(address["view"]), [{"pk": b64u(view[:32])}, {"pk": b64u(view[32:])}], "note")
    nonce = secrets.token_bytes(12)
    return {"epk": b64u(epk), "kct": b64u(kct), "nonce": b64u(nonce), "ct": b64u(AESGCM(key).encrypt(nonce, canonical(value), None))}


class Claim:
    """The values of the `claim` circuit for a line: `public` as in the transaction, `private` for the prover, both notes."""


def claim(o, mode, stated=None, src_cm=None) -> Claim:
    """`o` — the opening; `mode` 0 payout, 1 refund; `stated` — (amount, blind) if a fact has named the amount."""
    cap, currency, blind = o["cap"], o["currency"], unhex(o["blind"])
    payee, payer = unhex(o["recipient"]["owner"]), unhex(o["payer"]["owner"])
    cm = line(o, o["escrow"], o["index"])
    value, src_blind = stated or (0, None)
    paid = 0 if mode else min(cap, value) if stated else cap
    rest = cap - paid
    rho = [hash_fields([blind, cm, side], RHO) for side in (1, 2)]
    seen = [hash_fields([blind, cm, side], SEEN) for side in (1, 2)]
    out = Claim()
    out.paid, out.rest = paid, rest
    out.public = {"escrow": hexed(field_of(o["escrow"].encode())), "index": o["index"], "line_cm": hexed(cm), "mode": mode,
                  "src_cm": src_cm or hexed(0), "cm_pay": hexed(note(paid, currency, payee, rho[0])),
                  "cm_rest": hexed(note(rest, currency, payer, rho[1])), "drawn": 0,
                  "pay_seen": hexed((paid + seen[0]) % P), "rest_seen": hexed((rest + seen[1]) % P)}
    out.private = {"cap": cap, "asset": hexed(asset_of(currency)), "recipient": hexed(payee), "payer": hexed(payer),
                   "blind": hexed(blind), "src_value": value, "src_blind": src_blind or hexed(0),
                   "rho_pay": hexed(rho[0]), "rho_rest": hexed(rho[1])}
    out.notes = [{"value": v, "currency": currency, "rho": hexed(r), "owner": hexed(w)}
                 for v, r, w in ((paid, rho[0], payee), (rest, rho[1], payer))]
    return out
