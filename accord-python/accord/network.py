"""A connection to a node of the Accord Network: the subscription /watch, transactions, proven leaves, proofs (spec 12)."""
import asyncio
import json
import logging
import os
from pathlib import Path
from urllib.parse import quote, urljoin

import aiohttp

from . import audit, shielded
from .chain import WATCH, LightClient, make_tx
from .core import canonical, hash_id, need, parse, unb64u
from .identity import network_rotations
from .participant import Peer
from .sealed import unseal

log = logging.getLogger("accord")
ROOT = Path(__file__).resolve().parents[1]
# where the circuits, the common parameters and the proof libraries are
CHAIN_DIR = os.environ.get("ACCORD_CHAIN", str(ROOT.parent / "accord-chain"))


async def prove(circuit, inputs):
    """An UltraHonk proof (base64url) by the Node helper: the values are all computed here, it only proves them."""
    p = await asyncio.create_subprocess_exec("node", str(ROOT / "tools/prove.mjs"), circuit, env=os.environ | {"ACCORD_CHAIN": CHAIN_DIR},
                                             stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    out, err = await p.communicate(json.dumps({"inputs": inputs}).encode())
    need(p.returncode == 0, f"the proof has failed: {err.decode()[-500:]}")
    return parse(out.splitlines()[-1])["proof"]


class Network:
    """`changed(ids)` is called with the ids of the shielded deals an event is about, None — any of them."""

    def __init__(self, identity, wallet, session, url, chain, changed):
        self.identity, self.wallet, self.session = identity, wallet, session
        self.url, self.chain, self.changed = url, chain, changed
        self.account, self.outputs, self.spent = {}, {}, set()
        self.waiting, self.ready, self.tag_keys = {}, asyncio.Event(), {}

    async def _get(self, path):
        async with self.session.get(urljoin(self.url, path)) as r:
            need(r.status == 200, f"{path}: HTTP {r.status}")
            return parse(await r.read())

    async def start(self):
        self.genesis = await self._get("/genesis")
        need(self.genesis["chain"] == self.chain, "another network")
        self.light = LightClient(self.genesis)
        return asyncio.create_task(self._run())

    async def leaf(self, key):
        """A leaf of the state, proven under the signatures of the validators."""
        return self.light.check(await self._get("/proof?key=" + quote(json.dumps(key, separators=(",", ":")))), key)

    # ── The subscription ──

    async def _run(self):
        pause = 0
        while True:
            try:
                async with self.session.ws_connect(urljoin(self.url, "/watch"), max_msg_size=0, heartbeat=25) as ws:
                    async for message in ws:
                        event = parse(message.data)
                        if event["t"] == "challenge":
                            hello = {"chain": self.chain, "did": self.identity.did, "c": event["c"]}
                            hello["sig"] = self.identity.sign(WATCH + canonical(hello))
                            await ws.send_str(json.dumps(hello))
                        else:
                            pause = 0
                            self._apply(event)
            except (aiohttp.ClientError, ConnectionError) as x:
                log.warning("the network node: %s", x)
            pause = min(60, pause * 2 or 1)  # the connection is lost, not a poll: the next one brings a new snapshot
            await asyncio.sleep(pause)

    def _apply(self, event):
        if event.get("account"):
            self.account = event["account"]
        if event["t"] == "snapshot":
            self.outputs, self.spent = {}, set(event["pool"]["nullifiers"])
            for did, rotations in event["keys"].items():
                network_rotations(did, rotations)
            for o in event["pool"]["outputs"]:
                self._output(o)
            self.ready.set()
            self.changed(None)
            return
        for e in event["events"]:
            self._event(e)

    def _output(self, o):
        self.outputs[o["cm"]] = self.wallet.mine(o)

    def _event(self, e):
        if e["kind"] == "tx" and e["id"] in self.waiting and not self.waiting[e["id"]].done():
            self.waiting[e["id"]].set_result(e)
        elif e["kind"] == "pool":
            for o in e["outputs"]:
                self._output(o)
            self.spent.update(e.get("nullifiers", ()))
        elif e["kind"] == "pescrow":
            self.changed([e["id"]])

    def balance(self):
        """{ currency: amount } of the notes that are not spent."""
        out = {}
        for n in self.outputs.values():
            if n and n["nf"] not in self.spent:
                out[n["currency"]] = out.get(n["currency"], 0) + n["value"]
        return out

    # ── Transactions ──

    async def submit(self, identity, kind, body):
        """Sends a transaction and waits for its result, which comes as an event."""
        tx = make_tx(identity, self.chain, kind, body)
        result = asyncio.get_running_loop().create_future()
        self.waiting[hash_id(tx)] = result
        try:
            async with self.session.post(urljoin(self.url, "/tx"), json=tx) as r:
                need(r.status in (200, 202), f"/tx: HTTP {r.status} {(await r.read())[:200]}")
            return await asyncio.wait_for(result, 60)
        finally:
            self.waiting.pop(hash_id(tx), None)

    async def claim(self, role, opening, number, line, notes, copy):
        """Claims a due line. `notes` — the boxes for both sides, `copy` — the function that makes the audit copy of a claim."""
        c = shielded.claim(opening, line["mode"], src_cm=line["src_cm"])
        body = {"escrow": opening["escrow"], "line": number, "inputs": c.public, "notes": [notes[0](c.notes[0]), notes[1](c.notes[1])]}
        body |= await copy(c)
        binding = shielded.field_of(b"accord/proof-binding/v1\n" + canonical(
            {"chain": self.chain, "from": role.did, "type": "shield.escrow.claim", "body": body}))
        body["proof"] = await prove("claim", c.private | c.public | {"binding": shielded.hexed(binding)})
        return c, await self.submit(role, "shield.escrow.claim", body)

    # ── Audit copies ──

    async def audit_fields(self, code, value, commitments):
        """`audit` and `audit_tag` of a shielded transaction for the jurisdiction of its currency."""
        j = next(j for j in self.genesis["audit"]["jurisdictions"] if j["code"] == code)
        members = [(m["did"], m["keyset"]) for m in j["members"]]
        if code not in self.tag_keys:
            keys = []
            for m in j["members"]:
                auditor = await Peer.meet(self.identity, self.session, m["url"], m["did"])
                answer = await auditor.ask("audit.tagkey", {"set": 0}, "audit.tagkey")
                keys.append(unb64u(unseal(answer["sealed"], self.identity)["key"]))
            self.tag_keys[code] = keys
        return {"audit": {code: audit.seal_copy(value, commitments, members, j["k"])},
                "audit_tag": {code: audit.tag(self.tag_keys[code], [0] * len(members), j["k"])}}
