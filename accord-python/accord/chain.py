"""The Accord Network seen by a participant: transactions, proofs of the state, the subscription (spec 12)."""
from .core import canonical, fields, hash_id, is_did, need, now_ms, sha256
from .identity import verify

TX = b"accord/tx/v0\n"
VOTE = b"accord/vote/v0\n"
WATCH = b"accord/watch/v1\n"


def make_tx(identity, chain, kind, body):
    tx = {"v": 0, "chain": chain, "from": identity.did, "type": kind, "body": body, "at": now_ms()}
    return tx | {"sig": identity.sign(TX + canonical(tx))}


def check_tx(tx, chain):
    fields(tx, ("v", "chain", "from", "type", "body", "at", "sig"))
    need(tx["v"] == 0 and tx["chain"] == chain and is_did(tx["from"]), "not a transaction of this network")
    verify(tx["from"], TX + canonical({k: v for k, v in tx.items() if k != "sig"}), tx["sig"], at=tx["at"])


def check_genesis(genesis):
    """The name of a network contains the hash of its genesis."""
    name, _, mark = genesis["chain"].rpartition(".")
    need(sha256(canonical(genesis | {"chain": name})).hex()[:32] == mark, "the genesis is not the one of this name")


# ── Proof of a leaf of the state ──

def block_header(block):
    return block | {"txs": hash_id(block["txs"])}


def block_id(header):
    return hash_id(header)


def leaf_path(key):
    return sha256(canonical(key))


def leaf_hash(key, value):
    return sha256(b"accord/state-leaf/v1\n" + canonical({"k": key, "v": value}))


def check_leaf(proof, root):
    """The value of the leaf under this root, None if there is no such leaf."""
    path = int.from_bytes(leaf_path(proof["key"]))
    siblings = [bytes.fromhex(s) for s in proof["siblings"]]
    depth, other = len(siblings), proof.get("other")
    need(depth <= 256 and all(len(s) == 32 for s in siblings), "bad proof")
    if proof["value"] is not None:
        need(other is None, "bad proof")
        node = leaf_hash(proof["key"], proof["value"])
    elif other is not None:
        elsewhere = int.from_bytes(leaf_path(other["k"]))
        need(other["k"] != proof["key"] and elsewhere >> (256 - depth) == path >> (256 - depth), "the other leaf is not on the path")
        node = leaf_hash(other["k"], other["v"])
    else:
        node = bytes(32)
    for level in range(depth - 1, -1, -1):
        right = (path >> (255 - level)) & 1
        pair = siblings[level] + node if right else node + siblings[level]
        node = bytes(32) if pair == bytes(64) else sha256(b"accord/state-node/v1\n" + pair)
    need("sha256:" + node.hex() == root, "the proof does not match the root of the state")
    return proof["value"]


class LightClient:
    """Believes a node only as far as a quorum of the known validators has signed."""

    def __init__(self, genesis):
        check_genesis(genesis)
        self.chain, self.height = genesis["chain"], 0
        self.validators = sorted(a["subject"] for a in genesis["accreditations"] if "validator" in a["roles"])

    def check(self, answer, key):
        block, commit = answer["block"], answer["commit"]
        need(block["chain"] == self.chain and commit["block"] == block_id(block) and commit["height"] == block["height"],
             "the decision is about another block")
        need(block["height"] >= self.height, "an answer from the past")
        voted = set()
        for vote in commit["precommits"]:
            fields(vote, ("v", "chain", "kind", "height", "round", "block", "validator", "sig"))
            same = (vote["chain"], vote["kind"], vote["height"], vote["round"], vote["block"]) == \
                   (self.chain, "precommit", block["height"], commit["round"], commit["block"])
            need(same and vote["validator"] in self.validators, "a vote about something else")
            verify(vote["validator"], VOTE + canonical({k: v for k, v in vote.items() if k != "sig"}), vote["sig"], at=block["time"])
            voted.add(vote["validator"])
        need(len(voted) >= 2 * len(self.validators) // 3 + 1, "no quorum")
        need(answer["head"]["key"] == ["head"] and answer["proof"]["key"] == key, "a proof of another leaf")
        head = check_leaf(answer["head"], block["state"])
        value = check_leaf(answer["proof"], block["state"])
        need(head and head["height"] == block["height"], "bad head")
        self.height, self.validators = block["height"], head["validators"]
        return value
