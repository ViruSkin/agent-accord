#!/usr/bin/env python3
"""Runs the test vectors of accord-protocol for what is implemented here and prints the counts per file."""
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from accord import agreements, audit, chain, credentials, envelope, identity, poseidon, records, sealed, settlement, shielded  # noqa: E402
from accord.core import Invalid, canonical, hash_id, sha256, to_ms  # noqa: E402
from accord.identity import Identity  # noqa: E402
from examples.shop.shop import pickup_plan  # noqa: E402

VECTORS = Path(os.environ.get("ACCORD_VECTORS_DIR", ROOT.parent / "accord-protocol/test-vectors/v0"))
failed = 0


class File:
    def __init__(self, name):
        self.name, self.passed, self.wrong = name, 0, []
        self.data = json.loads((VECTORS / f"{name}.json").read_text())

    def __enter__(self):
        identity.known_rotations.clear()
        return self

    def equal(self, what, got, expected=True):
        if got == expected:
            self.passed += 1
        else:
            self.wrong.append(what)

    def accepts(self, what, call):
        try:
            result = call()
            self.passed += 1
            return result
        except Invalid as e:
            self.wrong.append(f"{what}: {e}")

    def refuses(self, what, call):
        try:
            call()
            self.wrong.append(f"{what}: accepted")
        except Invalid:
            self.passed += 1

    def __exit__(self, kind, *_):
        global failed
        failed += len(self.wrong) + bool(kind)
        print(f"{self.name}.json: {self.passed} passed, {len(self.wrong)} failed")
        for w in self.wrong:
            print("   ", w)


def key_checks(f, keys):
    ids = {}
    for k in keys:
        me = Identity(bytes.fromhex(k["seed_hex"]))
        if "next_seed_hex" not in k:  # the private values of a one-time key are not in the specification
            f.equal(f"did of {k['name']}", me.did, k["did"])
        ids[k["name"]] = me
    return ids


with File("records") as f:
    for k in f.data["keys"]:
        f.equal(f"key set of {k['name']}", Identity(bytes.fromhex(k["seed_hex"])).keyset, k["keyset"])
    key_checks(f, f.data["keys"])
    for v in f.data["valid"]:
        r = v["record"]
        f.accepts("a valid record", lambda: records.check_record(r))
        f.equal("bytes to sign", (records.PREFIX + canonical(records.header(r))).hex(), v["signing_input_hex"])
        f.equal("canonical form", canonical(r).decode(), v["canonical"])
        f.equal("id", records.record_id(r), v["id"])
    for v in f.data["invalid"]:
        f.refuses(v["reason"], lambda: records.check_record(v["record"]))

with File("logs") as f:
    for v in f.data["valid"]:
        head = f.accepts(v["name"], lambda: records.check_chain(v["records"], v.get("anchor")))
        f.equal(v["name"] + ": head", {k: head[k] for k in ("author", "seq", "id")}, v["expected_head"])
    for v in f.data["invalid"]:
        f.refuses(v["name"], lambda: records.check_chain(v["records"], v.get("anchor")))
    for v in f.data["forks"]:
        f.equal(v["name"], records.is_fork(*v["records"]))

with File("logs-redacted") as f:
    key_checks(f, f.data["keys"])
    for v in f.data["views"]:
        head = f.accepts(v["reader"], lambda: records.check_chain(v["records"]))
        f.equal("head", {k: head[k] for k in ("author", "seq", "id")}, v["expected_head"])
        f.equal("redacted", ["redacted" in r for r in v["records"]], v["expected_redacted"])
    for v in f.data["invalid"]:
        f.refuses(v["reason"], lambda: records.check_chain(v["records"]))

with File("envelopes") as f:
    at = to_ms(f.data["verify_at"])
    for v in f.data["valid"]:
        e = v["envelope"]
        f.accepts(v["name"], lambda: envelope.check_envelope(e, v["receiver"], at))
        f.equal("bytes to sign", (envelope.PREFIX + canonical(envelope.unsigned(e))).hex(), v["signing_input_hex"])
    for v in f.data["invalid"]:
        f.refuses(v["name"], lambda: envelope.check_envelope(v["envelope"], v["receiver"], at))

with File("identity") as f:
    d, k = f.data, f.data["keys"][0]
    message, before = bytes.fromhex(d["message_hex"]), to_ms(d["before_at"])
    head = identity.head_of(k["inception_keyset"])
    f.equal("did", identity.did_of(head), k["did"])
    seed, _ = identity.next_secrets(bytes.fromhex(k["next_seed_hex"]))
    f.equal("the next set from its secret", identity.keys_hash(Identity(seed).keyset), identity.keys_hash(d["keyset_after"]))
    f.accepts("the signature before the rotation", lambda: identity.verify(k["did"], message, d["signature_before"]))
    f.accepts("the rotation", lambda: identity.check_rotations(head, [d["rotation"]]))
    signer = f.accepts("the signature after it", lambda: identity.verify(k["did"], message, d["signature_after"]))
    f.equal("the current set", signer.keyset, d["keyset_after"])
    f.refuses("the former set, live", lambda: identity.verify(k["did"], message, d["signature_before"]))
    f.accepts("the former set, before the rotation", lambda: identity.verify(k["did"], message, d["signature_before"], before))
    f.refuses("the former set, after the rotation",
              lambda: identity.verify(k["did"], message, d["signature_before"], to_ms(d["rotation"]["at"]) + 1))
    for v in d["invalid"]:
        f.refuses(v["reason"], lambda: identity.check_rotations(head, [v["rotation"]]))
    secret = bytes(range(32))
    me = Identity(secret, identity.commitment(sha256(secret)))
    new = f.accepts("own rotation", lambda: identity.rotate(me, sha256(secret)))
    f.accepts("a signature after own rotation", lambda: identity.verify(me.did, b"x", new.sign(b"x")))

with File("credentials") as f:
    d = f.data
    key_checks(f, d["keys"])
    trust = credentials.Trust(d["trust_roots"])
    f.accepts("journal of the accreditor", lambda: records.check_chain(d["accreditor_log"]))
    for r in d["accreditor_log"]:
        trust.add(records.record_id(r), r)
    p = d["presentation"]
    e, at = p["envelope"], to_ms(p["verify_at"])
    f.accepts("the envelope", lambda: envelope.check_envelope(e, p["self"], at))

    def present(body, now=at, subject=e["from"]):
        return credentials.check_credential(body["credential"], body["disclosures"], trust, now, subject, p["self"])

    f.equal("claims", f.accepts("the passport", lambda: present(e["body"])), p["expected_claims"])
    f.accepts("all claims", lambda: present({"credential": d["credential"], "disclosures": d["disclosures"]}))
    f.refuses("a changed claim", lambda: present(e["body"] | {"disclosures": [e["body"]["disclosures"][0] | {"value": False}]}))
    f.refuses("another holder", lambda: present(e["body"], subject=p["self"]))
    f.accepts("journal of the verifier", lambda: records.check_chain(d["revocation"]["verifier_log"]))
    for r in d["revocation"]["verifier_log"]:
        trust.add(records.record_id(r), r)
    f.refuses("a revoked passport", lambda: present(e["body"], to_ms(d["revocation"]["verify_at"])))

with File("agreements") as f:
    d = f.data
    key_checks(f, d["keys"])
    f.accepts("the quote", lambda: agreements.check_quote(d["quote"]))
    f.equal("the id", f.accepts("the offer", lambda: agreements.check_offer(d["offer"])), d["offer_id"])
    unsigned = {k: v for k, v in d["offer"].items() if k != "sig"}
    f.equal("bytes to sign", (agreements.OFFER + canonical(unsigned)).hex(), d["offer_signing_input_hex"])
    for v in d["agreements"]:
        if v["expected"]["ok"]:
            got = f.accepts(v["name"], lambda: agreements.check_agreement(v["agreement"]))
            f.equal(v["name"] + ": result", got, (v["expected"]["id"], v["expected"]["missing"]))
        else:
            f.refuses(v["name"], lambda: agreements.check_agreement(v["agreement"]))

with File("fulfillment") as f:
    d = f.data
    key_checks(f, d["keys"])
    roles = d["offer"]["roles"]
    f.equal("agreement", f.accepts("the offer", lambda: agreements.check_offer(d["offer"])), d["agreement_id"])
    f.accepts("the plan", lambda: settlement.check_plan(d["plan"], roles))
    for v in d["invalid_plans"]:
        f.refuses(v["reason"], lambda: settlement.check_plan(v["plan"], roles))
    for name, fact in d["facts"].items():
        f.accepts(name, lambda: settlement.check_fact(fact, d["agreement_id"], roles))
    for name, expected in d["fact_signing_input_hex"].items():
        unsigned = {k: v for k, v in d["facts"][name].items() if k != "sig"}
        f.equal("bytes to sign", (settlement.FACT + canonical(unsigned)).hex(), expected)
    for v in d["invalid_facts"]:
        f.refuses(v["name"], lambda: settlement.check_fact(v["fact"], d["agreement_id"], roles))

    def known(items):
        return [d["facts"][x["fact"]] | {"received_at": x["received_at"]} for x in items]

    for v in d["conditions"]:
        f.equal(v["name"], settlement.holds(v["cond"], known(v["facts"]), v["funded_at"], v["now"]), v["expected"])
    for v in d["payout_amounts"]:
        f.equal(v["name"], settlement.payout_amount(d["plan"]["payouts"][v["payout"]], known(v["facts"])), v["expected"])
    for v in d["meeting"]["cases"]:
        (f.accepts if v["expected_ok"] else f.refuses)(v["name"], lambda: settlement.check_meeting(v["token"], **v["check"]))
    for v in d["meeting"]["cosigned"]:
        fact = v["fact"] | {"received_at": d["funded_at"]}
        f.equal(v["name"], settlement.holds(v["cond"], [fact], d["funded_at"], d["funded_at"]), v["expected"])

with File("audit") as f:  # the copy only: warrants are for auditors
    ids = {i.did: i for i in key_checks(f, f.data["keys"]).values()}
    d = f.data["shamir"]
    shares = [(s["x"], bytes.fromhex(s["y_hex"])) for s in d["shares"]]
    for v in d["combine"]:
        f.equal("shares", audit.combine([shares[i] for i in v["use"]]).hex(), v["expected_hex"])
    f.equal("too few shares", audit.combine([shares[i] for i in d["too_few"]["use"]]).hex() == d["secret_hex"], False)
    members = [(i, ids[i].keyset) for i in f.data["sealed"]["members"]]
    f.equal("own copy", audit.open_copy(audit.seal_copy({"a": 1}, ["0x01"], members, 2), ["0x01"], ids), {"a": 1})

with File("audit-copies") as f:
    ids = {k["did"]: Identity(bytes.fromhex(k["seed_hex"])) for k in f.data["keys"]}
    x = shielded.unhex
    for c in f.data["cases"]:
        v, note = c["content"], lambda n: shielded.hexed(shielded.note(n["value"], v["currency"], x(n["owner"]), x(n["rho"])))

        def line(escrow, one):
            opening = {"cap": one["cap"], "currency": v["currency"], "recipient": one, "payer": v, "blind": one["blind"]}
            return shielded.hexed(shielded.line(opening, escrow, one["index"]))

        first = {"pool": lambda: [note(n) for n in v["outs"]], "claim": lambda: [note(v["pay"]), note(v["rest"])],
                 "lock": lambda: [note(v["change"] | {"owner": v["owner"]})], "move": lambda: [line(v["from"]["escrow"], v["rem"])]}[v["kind"]]()
        f.equal(f"commitments of {v['kind']}", first + [line(v["escrow"], one) for one in v.get("lines", [])], c["cms"])
        f.equal(f"context of {v['kind']}", audit.context_of(c["cms"]).decode(), c["context"])
        f.equal(f"copy of {v['kind']}", audit.open_copy(c["copy"], c["cms"], ids), v)

with File("sealed") as f:
    for k, opens in zip(f.data["keys"], f.data["opens"]):
        reader = Identity(bytes.fromhex(k["seed_hex"]))
        if opens:
            f.equal("opened", sealed.unseal(f.data["sealed"], reader), f.data["value"])
        else:
            f.refuses("a stranger", lambda: sealed.unseal(f.data["sealed"], reader))

with File("root-signature") as f:
    m = bytes.fromhex(f.data["message_hex"])
    f.accepts("root", lambda: identity.verify(f.data["did"], m, f.data["signature"]))
    for v in f.data["invalid"]:
        f.refuses(v["reason"], lambda: identity.verify(f.data["did"], m, v["signature"]))

with File("commerce-plans") as f:
    p = f.data["periods"]
    for c in f.data["cases"]:
        f.equal("plan hash", hash_id(c["plan"]), c["plan_hash"])
        if c["fulfillment"] == "pickup" and not c["arbiter"]:
            f.equal("the plan of pickup", pickup_plan(p["handover_ms"], p["pickup_ms"], p["confirm_ms"]), c["plan"])

with File("chain") as f:  # hashes, transactions, blocks, proofs of leaves; the state is not executed
    d = f.data
    h, x = d["hash"], shielded.unhex
    key_checks(f, d["keys"])
    f.accepts("the genesis is bound to its name", lambda: chain.check_genesis(d["genesis"]))
    for b in d["blocks"]:
        f.equal("block id", chain.block_id(chain.block_header(b["block"])), b["block_id"])
        for tx, result in zip(b["block"]["txs"], b["results"]):
            f.accepts("transaction", lambda: chain.check_tx(tx, d["genesis"]["chain"]))
            f.equal("transaction id", hash_id(tx), result["id"])
    s = d["state_root"]
    for leaf in s["leaves"]:
        f.equal("leaf path", chain.leaf_path(leaf["k"]).hex(), leaf["path_hex"])
        f.equal("leaf hash", chain.leaf_hash(leaf["k"], leaf["v"]).hex(), leaf["hash_hex"])
    for v in s["proofs"]:
        f.accepts(v["name"], lambda: chain.check_leaf(v["proof"], s["root"]))
        f.refuses("changed: " + v["name"], lambda: chain.check_leaf(v["proof"] | {"value": 1}, s["root"]))
    for v in h["poseidon2_sponge"]:
        f.equal("poseidon2", poseidon.hash_fields([x(i) for i in v["xs"]], v["tag"]), x(v["out"]))
    f.equal("field of bytes", shielded.field_of(h["field_of"]["utf8"].encode()), x(h["field_of"]["out"]))
    f.equal("asset", shielded.asset_of(h["asset"]["code"]), x(h["asset"]["out"]))
    f.equal("escrow", shielded.field_of(h["escrow"]["id"].encode()), x(h["escrow"]["out"]))
    n = h["note"]
    nk = poseidon.hash_fields([x(n["sk"])], shielded.VIEW)
    f.equal("owner", poseidon.hash_fields([nk, poseidon.hash_fields([x(n["sk"])], shielded.AUTH), 0], shielded.ADDRESS), x(n["owner"]))
    f.equal("note", shielded.note(n["value"], n["asset"], x(n["owner"]), x(n["rho"])), x(n["cm"]))
    f.equal("nullifier", poseidon.hash_fields([nk, x(n["cm"])], shielded.NF), x(n["nullifier"]))
    o = h["line"]
    opening = {"cap": o["cap"], "currency": o["asset"], "blind": o["blind"], "recipient": {"owner": o["recipient"]}, "payer": {"owner": o["payer"]}}
    f.equal("line", shielded.line(opening, o["escrow"], o["index"]), x(o["cm"]))
    f.equal("hidden amount", shielded.amount(h["amount"]["value"], x(h["amount"]["blind"])), x(h["amount"]["cm"]))

with File("chain-run") as f:  # a deal in a live network: openings, notes and claims
    ids = key_checks(f, f.data["keys"])
    wallets = [shielded.Wallet(i) for i in ids.values()]
    lines, facts = {}, {}
    for b in f.data["blocks"]:
        for tx, result in zip(b["block"]["txs"], b["results"]):
            body, kind = tx["body"], tx["type"]
            if not result["ok"]:
                continue
            for box in body.get("openings") or []:
                o = next(o for o in (w.open(box) for w in wallets) if o)
                f.equal("line from its opening", shielded.hexed(shielded.line(o, o["escrow"], o["index"])), o["cm"])
                lines[o["cm"]] = o
            if kind == "shield.escrow.claim":
                i = body["inputs"]
                o = lines[i["line_cm"]]
                notes = [next(n for n in (w.open(box) for w in wallets) if n) for box in body["notes"]]
                got = shielded.claim(o, i["mode"], (notes[0]["value"], None) if x(i["src_cm"]) else None, i["src_cm"])
                f.equal("public values of a claim", got.public, i)
                f.equal("notes of a claim", got.notes, notes)
    f.equal("claims", bool(lines))

sys.exit(1 if failed else 0)
