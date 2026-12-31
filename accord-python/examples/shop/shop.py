#!/usr/bin/env python3
"""A shop with pickup by the profile commerce/v1: quotes, agreements, the fact `ready`, claiming the money."""
import argparse
import asyncio
import json
import logging
import secrets
import signal
import sys
from pathlib import Path

import aiohttp
from aiohttp import web

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parents[1]), str(HERE)]

from accord import agreements, records, sealed, settlement, shielded  # noqa: E402
from accord.core import AccordError, Invalid, canonical, fields, hash_id, is_did, need, now_ms, rfc3339, to_ms  # noqa: E402
from accord.credentials import Trust, check_credential  # noqa: E402
from accord.identity import Identity  # noqa: E402
from accord.network import Network  # noqa: E402
from accord.participant import Participant, Peer  # noqa: E402
from store import Store  # noqa: E402

PROFILE = "commerce/v1"
MINUTE = 60_000
QUOTE_TTL, PAY_BY = 10 * MINUTE, 30 * MINUTE
HOUR = 60 * MINUTE
log = logging.getLogger("shop")


def pickup_plan(handover_ms, pickup_ms, objection_ms):
    """The payment plan of commerce/v1 §Pickup without an arbiter."""
    collected = {"cosigned": {"fact": "collected", "by": "seller", "with": "buyer", "near": True}}
    received = {"fact": "received", "by": "buyer"}

    def back(*conditions):  # nothing has been handed over, and …
        return {"all": [*conditions, {"not": collected}, {"not": received}]}

    return {
        "payer": "buyer",
        "payouts": [{
            "to": "seller",
            "amount_from": [{"fact": "settlement", "by": "buyer", "field": "seller"}, {"fact": "picked", "by": "seller", "field": "amount"}],
            "release": {"any": [
                received,
                {"all": [collected, {"after": {"fact": "collected", "by": "seller", "ms": objection_ms}},
                         {"not": {"fact": "disputed", "by": "buyer"}}]},
                {"agree": {"fact": "settlement", "by": ["buyer", "seller"]}}]}}],
        "dispute_event": "disputed",
        "settlement_event": "settlement",
        "refund_all": {"any": [
            back({"deadline": {"ms": handover_ms}}, {"not": {"fact": "ready", "by": "seller"}}),
            back({"deadline": {"ms": pickup_ms}}),
            back({"fact": "cancel", "by": "buyer"})]}}


def check_pickup_plan(plan):
    """Exactly the plan of the profile: any addition may be a way to take the money back. Only the terms are free."""
    back = plan["refund_all"]["any"]
    terms = (back[0]["all"][0]["deadline"]["ms"], back[1]["all"][0]["deadline"]["ms"],
             plan["payouts"][0]["release"]["any"][1]["all"][1]["after"]["ms"])
    need(all(type(t) is int for t in terms) and canonical(plan) == canonical(pickup_plan(*terms)), "the plan does not follow the profile")
    handover, pickup, objection = terms
    need(HOUR <= handover <= pickup and objection <= 30 * 24 * HOUR, "the terms of the plan do not suit us")


class Shop:
    def __init__(self, config, store, options):
        self.config, self.store, self.options = config, store, options
        self.identity = store.identity()
        self.journal = records.Journal(self.identity, store.folder / "journal.jsonl")
        self.wallet = shielded.Wallet(self.identity)
        self.participant = Participant(self.identity, self.journal, "node", config["shop"]["name"])
        self.participant.credential = store.read("passport.json")
        self.participant.public_claims = ("organization", "legal_name")
        self.participant.handlers |= {"node.quote.request": self.quote, "agreement.propose": self.propose,
                                      "agreement.complete": self.complete, "accord.schemas.get": self.schemas}
        self.variants = {v["sku"]: (l, v) for l in config["listings"] for v in l["variants"]}
        self.locks, self.tasks = {}, set()

    # ── Opening ──

    async def open(self, session):
        o = self.options
        self.session = session
        self.indexer = await Peer.meet(self.identity, session, o.indexer)
        await self.get_passport()
        await self.publish()
        self.network = Network(self.identity, self.wallet, session, o.network, o.chain, self.changed)
        await self.network.start()
        await self.network.ready.wait()
        await self.bind_passport()
        receipt = await self.indexer.ask("indexer.register", {"url": o.url, **self.participant.credential}, "indexer.receipt")
        self.check_receipt(receipt)
        log.info("open: %s %s", o.url, self.identity.did)
        self.show_balance()

    async def journal_of(self, peer):
        """The whole journal of a participant, checked."""
        out, head = [], None
        while True:
            page = await peer.ask("accord.log.get", {"from_seq": len(out)}, "accord.log.records")
            head = records.check_chain(page["records"], head)
            need(not head or head["author"] == peer.did, "the journal of another participant")
            out += page["records"]
            if not page["records"] or head["seq"] >= page["head"]["seq"]:
                return out

    async def get_passport(self):
        accreditor = await Peer.meet(self.identity, self.session, self.options.accreditor)
        verifier = await Peer.meet(self.identity, self.session, self.options.verifier)
        trust = Trust([accreditor.did])
        for peer in (accreditor, verifier):
            for r in await self.journal_of(peer):
                trust.add(records.record_id(r), r)

        def check(p):
            return check_credential(p["credential"], p["disclosures"], trust, now_ms(), self.identity.did)

        try:
            if self.participant.credential:
                return check(self.participant.credential)
        except Invalid as x:
            log.info("a new passport is needed: %s", x)
        claims = {"organization": True, "legal_name": self.config["legal_name"]}
        application = {"kind": "organization", "claims": sealed.seal(claims, [(verifier.did, verifier.keyset)])}
        state = await verifier.ask("verifier.apply", application, "verifier.application")
        if "sealed" not in state:  # the decision comes by itself
            async with verifier.subscribe("verifier.watch", {"id": state["id"]}) as events:
                async for _, state in events:
                    if state["status"] != "pending":
                        break
        need(state["status"] == "approved", f"the passport is refused: {state.get('reason')}")
        passport = sealed.unseal(state["sealed"], self.identity)
        check(passport)
        self.store.write("passport.json", passport)
        self.participant.credential = passport

    async def publish(self):
        """Puts into the journal what is new in the profile, the location and the listings."""
        answer = await self.indexer.ask("indexer.schemas", {}, "indexer.schema_list")
        for r in answer["schemas"]:
            records.check_record(r)
            if r["author"] == self.indexer.did and r["body"]["name"] == "goods":
                self.schema = r["body"]
        self.schema_id = hash_id(self.schema)
        self.write_record("commerce.shop", None, self.config["shop"])
        self.write_record("commerce.location", "code", self.config["location"])
        for listing in self.config["listings"]:
            self.publish_listing(listing)

    def publish_listing(self, listing):
        def left(v):
            return v | {"stock": [v["stock"][0] | {"quantity": v["stock"][0]["quantity"] - self.taken(v["sku"], sold=True)}]}

        self.write_record("commerce.listing", "product_code", listing | {"variants": [left(v) for v in listing["variants"]]})

    def write_record(self, kind, key, body):
        same = [r for r in self.journal.records
                if (r["type"], r["schema"]) == (kind, self.schema_id) and (not key or r["body"][key] == body[key])]
        if not same or same[-1]["body"] != body:
            self.journal.append(kind, body, self.schema_id)

    def check_receipt(self, receipt):
        agreements.check_signed(self.indexer.did, b"accord/receipt/v0\n", receipt, to_ms(receipt["accepted_at"]))
        need(receipt["indexer"] == self.indexer.did and receipt["author"] == self.identity.did, "a receipt of others")
        need(receipt["head"] == records.record_id(self.journal.records[receipt["seq"]]), "the indexer sees another history")
        for r in receipt["rejected"]:
            log.warning("the indexer has rejected %s: %s", r["id"], r["errors"])
        log.info("receipt: %d accepted, up to seq %d", len(receipt["accepted"]), receipt["seq"])

    async def bind_passport(self):
        if not self.network.account.get("passport"):
            c = self.participant.credential
            shown = [d for d in c["disclosures"] if d["name"] == "organization"]
            result = await self.network.submit(self.identity, "passport.bind", {"credential": c["credential"], "disclosures": shown})
            if not result["ok"]:  # the shop needs only the keys of its roles, which have an allowance of their own
                log.info("the passport is not bound: %s", result.get("error"))

    async def schemas(self, e, _):
        return "accord.schemas", {"schemas": [self.schema]}

    # ── Quotes ──

    def taken(self, sku, sold=False):
        """How many are sold and, without `sold`, reserved by quotes and by deals that wait for the payment."""
        count, now = 0, now_ms()
        for q in self.store.quotes.values():
            deal = self.store.deals.get(q.get("agreement"))
            if deal and deal.get("state") != "cancelled" and (deal.get("state") or (not sold and now < q["pay_by"])) \
                    or not deal and not sold and now < to_ms(q["quote"]["expires_at"]):
                count += sum(i["quantity"] for i in q["quote"]["request"]["items"] if i["sku"] == sku)
        return count

    async def quote(self, e, signer):
        request = e["body"]
        fields(request, ("items", "fulfillment"), ("near",))
        if request["fulfillment"] != "pickup":
            raise AccordError("bad_request", "pickup only")
        need(isinstance(request["items"], list) and 1 <= len(request["items"]) <= 50, "items: from 1 to 50")
        items, total, currencies = [], 0, set()
        for i in request["items"]:
            fields(i, ("product_code", "sku", "quantity"))
            need(type(i["quantity"]) is int and 1 <= i["quantity"] <= 1000, "quantity: a number of pieces")
            listing, variant = self.variants.get(i["sku"]) if isinstance(i["sku"], str) and i["sku"] in self.variants else (None, None)
            if not listing or listing["product_code"] != i["product_code"]:
                raise AccordError("not_found", "there is no such product")
            need(i["sku"] not in [x["sku"] for x in items], "the same product twice")
            if variant["stock"][0]["quantity"] - self.taken(i["sku"]) < i["quantity"]:
                raise AccordError("unavailable", f"{i['sku']}: not enough in stock")
            price = variant["price"]
            cost = {"amount": price["amount"] * i["quantity"], "currency": price["currency"]}
            total += cost["amount"]
            currencies.add(price["currency"])
            items.append(i | {"title": listing["title"], "sale_unit": listing["sale_unit"], "unit_price": price,
                              "total": cost, "max_total": cost})
        need(len(currencies) == 1, "one currency in an order")
        money = {"amount": total, "currency": currencies.pop()}
        goods = {"items": items, "goods_total": money, "goods_max_total": money}
        role_key = secrets.token_bytes(32)
        now, place = now_ms(), self.config["location"]
        terms = {"goods": sealed.seal(goods, [(e["from"], signer.keyset), (self.identity.did, self.identity.keyset)]),
                 "fulfillment": "pickup", "pickup_at": {k: place[k] for k in ("code", "name", "geo", "address", "hours")},
                 "reserved_until": rfc3339(now + QUOTE_TTL), "pay_by": rfc3339(now + PAY_BY),
                 "deal_key": Identity(role_key).did, "pay_to": self.wallet.address, "arbiters": []}
        q = agreements.make_quote(self.identity, e["from"], PROFILE, request, terms, QUOTE_TTL)
        self.store.save_quote({"quote": q, "role_key": role_key.hex(), "total": money, "pay_by": now + PAY_BY})
        return "node.quote", {"quote": q}

    # ── Agreements ──

    def check_terms(self, offer, record):
        """The offer is exactly our quote and the plan of the profile; returns the currency."""
        q, terms = record["quote"], offer["terms"]
        need("principals" not in offer, "powers of attorney are not checked here")
        need(offer["profile"] == PROFILE and set(offer["roles"]) == {"buyer", "seller"}, "another profile or roles")
        need(offer["roles"]["buyer"] == offer["author"] and offer["roles"]["seller"] == self.identity.did, "wrong roles")
        fields(terms, ("fulfillment", "pickup", "seller_quote", "goods", "payment"),
               ("total_max", "arbiter_pool", "arbiter_fee_cap", "arbiter_quotes", "arbiter_urls"))
        need(not terms.get("arbiter_quotes") and not terms.get("arbiter_urls"), "we have no common arbiters")
        need(terms["seller_quote"] == q["id"] and terms["fulfillment"] == "pickup", "the terms do not match the quote")
        # the buyer seals the same goods anew
        need(sealed.unseal(terms["goods"], self.identity) == sealed.unseal(q["terms"]["goods"], self.identity), "other goods or prices")
        need(isinstance(terms["pickup"], dict) and terms["pickup"].get("at") == q["terms"]["pickup_at"], "another place of pickup")
        pay, o = terms["payment"], self.options
        fields(pay, ("mode", "chain", "currency", "plan", "keys", "pay_to"), ("chain_url",))
        need(pay["mode"] == "chain-escrow" and pay["chain"] in (o.ledger, o.chain), "another network")
        need(pay["currency"] == record["total"]["currency"], "another currency")
        fields(pay["keys"], ("buyer", "seller"))
        fields(pay["pay_to"], ("buyer", "seller"))
        need(pay["keys"]["seller"] == q["terms"]["deal_key"] and is_did(pay["keys"]["buyer"])
             and pay["keys"]["buyer"] != pay["keys"]["seller"], "wrong keys of the roles")
        need(pay["pay_to"]["seller"] == q["terms"]["pay_to"], "another address for our money")
        check_pickup_plan(pay["plan"])

    async def propose(self, e, _):
        fields(e["body"], ("offer",))
        offer = e["body"]["offer"]
        offer_id = agreements.check_offer(offer)
        known = self.store.deals.get(offer_id)
        if known:  # the same offer again
            return "agreement.accept", {"acceptance": known["acceptance"]}
        if e["from"] != offer["author"]:
            raise AccordError("forbidden", "the offer of another participant")
        if len(offer["quotes"]) != 1 or offer["quotes"][0]["id"] not in self.store.quotes:
            raise AccordError("forbidden", "the offer needs our quote and no other")
        record = self.store.quotes[offer["quotes"][0]["id"]]
        if record["quote"] != offer["quotes"][0]:
            raise AccordError("forbidden", "this is not our quote")
        now = now_ms()
        if now >= min(to_ms(offer["expires_at"]), to_ms(record["quote"]["expires_at"])):
            raise AccordError("expired", "the offer or the quote has expired")
        need(to_ms(offer["created_at"]) <= now + 2 * MINUTE, "the offer is from the future")
        if record.get("agreement"):
            raise AccordError("conflict", "the quote has gone into another agreement")
        try:
            self.check_terms(offer, record)
        except (Invalid, LookupError, TypeError, AttributeError, ValueError) as x:
            log.info("refused: %s", x)
            raise AccordError("forbidden", str(x) if isinstance(x, Invalid) else "malformed terms") from x
        acceptance = agreements.accept(self.identity, offer_id)
        record["agreement"] = offer_id
        self.store.save_quote(record)
        self.store.save_deal({"id": offer_id, "quote": record["quote"]["id"], "offer": offer, "acceptance": acceptance, "state": None})
        log.info("accepted %s", offer_id)
        return "agreement.accept", {"acceptance": acceptance}

    async def complete(self, e, _):
        fields(e["body"], ("agreement",))
        agreement = e["body"]["agreement"]
        agreement_id, missing = agreements.check_agreement(agreement)
        need(not missing, "not everybody has accepted")
        deal = self.store.deals.get(agreement_id)
        if not deal:
            raise AccordError("not_found", "this agreement is not known here")
        if not deal.get("agreement"):
            if now_ms() > to_ms(agreement["offer"]["expires_at"]) + 10 * MINUTE:
                raise AccordError("expired", "the offer expired long ago")
            deal["agreement"] = agreement
            self.store.save_deal(deal)
        return "agreement.stored", {"agreement": agreement_id}

    # ── The network ──

    def changed(self, ids):
        """Something has happened to these deals (None — perhaps to any): look at each, one step at a time."""
        for deal in list(self.store.deals.values()):
            if (ids is None or deal["id"] in ids) and deal["state"] not in ("claimed", "cancelled"):
                task = asyncio.create_task(self.follow(deal))
                self.tasks.add(task)
                task.add_done_callback(self.tasks.discard)

    async def follow(self, deal):
        async with self.locks.setdefault(deal["id"], asyncio.Lock()):
            try:
                await self.step(deal)
            except (Invalid, AccordError, aiohttp.ClientError, TimeoutError) as x:
                log.error("%s: %s", deal["id"], x)

    def set_state(self, deal, state):
        if deal["state"] != state:
            deal["state"] = state
            self.store.save_deal(deal)
            log.info("%s: %s", deal["id"], state)

    async def step(self, deal):
        """Acts on the proven state of the deal in the network; a repeat is harmless."""
        record = self.store.quotes[deal["quote"]]
        escrow = await self.network.leaf(["pescrow", deal["id"]])
        if not escrow:
            return
        payment = deal["offer"]["terms"]["payment"]
        need(escrow["plan"] == payment["plan"] and escrow["keys"] == payment["keys"], "a deal with another plan or keys is not ours")
        number, line = next(((n, x) for n, x in enumerate(escrow["lines"]) if x["payout"] == 0), (None, None))
        need(line, "there is no line for us")
        opening = self.check_line(deal, record, line)
        role = Identity(bytes.fromhex(record["role_key"]))
        done = any(f["fact"]["event"] == "ready" and f["fact"]["role"] == "seller" for f in escrow["facts"])
        if line["state"] == "locked" and not done:
            need(escrow["funded_at"] <= record["pay_by"], "paid after the deadline of the quote")
            self.set_state(deal, "paid")
            for i in record["quote"]["request"]["items"]:
                self.publish_listing(self.variants[i["sku"]][0])
            fact = settlement.make_fact(role, deal["id"], "seller", "ready")
            await self.submit(role, "shield.escrow.fact", {"fact": fact})
            log.info("%s: ready for collection", deal["id"])
        elif line["state"] == "claimed":
            self.set_state(deal, "claimed" if line["mode"] == 0 else "cancelled")
        elif line["mode"] == 0:  # released to us
            await self.claim(deal, role, number, line, opening)
        elif line["mode"] == 1:  # goes back to the buyer, who claims it
            self.set_state(deal, "cancelled")

    def check_line(self, deal, record, line):
        """The opening belongs to the line, and the line pays us what the quote says."""
        o = self.wallet.open(line["opening"])
        need(o, "the opening of the line is not for us")
        need(o["escrow"] == deal["id"] and o["index"] == 0, "the opening of another line")
        need(shielded.hexed(shielded.line(o, deal["id"], 0)) == line["cm"], "the opening does not match the line")
        need({"amount": o["cap"], "currency": o["currency"]} == record["total"], "the locked amount is not the one of the quote")
        need(o["recipient"]["owner"] == self.wallet.address["owner"], "the money goes to somebody else")
        return o

    async def claim(self, deal, role, number, line, opening):
        """Takes the money of a due line. Only a payout of the whole line is taken: the profile names no smaller amount here."""
        need(int(line["src_cm"], 16) == 0, "a fact names another amount: this shop does not handle it")
        buyer = deal["offer"]["terms"]["payment"]["pay_to"]["buyer"]
        need(opening["payer"]["owner"] == buyer["owner"], "the remainder belongs to somebody else")
        before = self.network.balance()

        async def copy(c):
            code = next(j["code"] for j in self.network.genesis["audit"]["jurisdictions"] if opening["currency"] in j["currencies"])
            sides = [{"to": who["did"]} | {k: n[k] for k in ("owner", "value", "rho")} for who, n in zip((self.wallet.address, buyer), c.notes)]
            value = {"v": 0, "kind": "claim", "by": self.identity.did, "currency": opening["currency"], "escrow": deal["id"],
                     "pay": sides[0], "rest": sides[1]}
            return await self.network.audit_fields(code, value, [c.public["cm_pay"], c.public["cm_rest"]])

        boxes = [lambda n: shielded.box_for(self.wallet.address, n), lambda n: shielded.box_for(buyer, n)]
        log.info("%s: proving the claim", deal["id"])
        c, result = await self.network.claim(role, opening, number, line, boxes, copy)
        need(result["ok"], f"claim: {result.get('error')}")
        self.set_state(deal, "claimed")
        log.info("%s: claimed %s %s; balance %s -> %s", deal["id"], c.paid, opening["currency"], before, self.network.balance())

    async def submit(self, identity, kind, body):
        result = await self.network.submit(identity, kind, body)
        need(result["ok"], f"{kind}: {result.get('error')}")

    def show_balance(self):
        log.info("balance: %s", self.network.balance())


def options():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--config", default=HERE / "shop.json", type=Path)
    p.add_argument("--data", default=HERE / "data", type=Path, help="keys, journal and deals")
    p.add_argument("--port", default=7480, type=int)
    p.add_argument("--url", help="the address others use, http://127.0.0.1:<port> by default")
    p.add_argument("--world", type=Path, default=HERE.parents[2] / "accord-e2e/data/network.json",
                   help="addresses of the accreditor, verifier, indexer and network (JSON)")
    o = p.parse_args()
    o.url = o.url or f"http://127.0.0.1:{o.port}"
    world = json.loads(o.world.read_text())
    o.accreditor, o.verifier, o.indexer = (world[k]["url"] for k in ("accreditor", "verifier", "indexer"))
    o.network, o.chain, o.ledger = world["chain"]["url"], world["chain"]["chain"], world["chain"]["did"]
    return o


async def main():
    o = options()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s: %(message)s")
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)
    shop = Shop(json.loads(o.config.read_text()), Store(o.data), o)
    runner = web.AppRunner(shop.participant.app())
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", o.port).start()
    stop = asyncio.Event()
    for s in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(s, stop.set)
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=60, sock_read=60)) as session:
        await shop.open(session)
        await stop.wait()
    await runner.cleanup()


if __name__ == "__main__":
    asyncio.run(main())
