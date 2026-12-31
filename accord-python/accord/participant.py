"""A participant with an address (spec 10): the card, messages over HTTP, subscriptions over WebSocket, and its client side."""
import asyncio
import json
import logging
import traceback
from contextlib import asynccontextmanager
from urllib.parse import urljoin

import aiohttp
from aiohttp import web

from .core import AccordError, Invalid, canonical, fields, need, parse
from .envelope import Replay, ReplayGuard, answer_body, check_envelope, seal_envelope
from .identity import verify

INFO = b"accord/info/v0\n"
LIMIT = 1 << 20  # of a message
BATCH = LIMIT - (1 << 16)
JSON = "application/accord+json"
log = logging.getLogger("accord")


def dump(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class Participant:
    """`handlers`: { message type: async (envelope, signer) → (type, body) }."""

    def __init__(self, identity, journal, role, name):
        self.identity, self.journal, self.guard = identity, journal, ReplayGuard()
        self.credential = None  # { credential, disclosures } once there is a passport
        self.public_claims = ()
        self.handlers = {"accord.log.get": self._log_get, "accord.credential.request": self._present}
        card = {"v": 0, "did": identity.did, "role": role, "name": name, "docs": None,
                "endpoints": {"messages": "/accord/v0/messages", "ws": "/accord/v0/ws"}}
        self.card = card | {"sig": identity.sign(INFO + canonical(card))}

    def app(self):
        app = web.Application(client_max_size=LIMIT)
        app.add_routes([web.get("/.well-known/accord.json", lambda _: web.json_response(self.card)),
                        web.post("/accord/v0/messages", self._post), web.get("/accord/v0/ws", self._ws)])
        return app

    def reply(self, e, kind, body):
        return seal_envelope(self.identity, e["from"], kind, body, e["id"])

    def receive(self, data):
        e = parse(data)
        signer = check_envelope(e, self.identity.did)
        self.guard.accept(e)
        return e, signer

    async def answer(self, e, signer):
        try:
            handler = self.handlers.get(e["type"])
            if not handler:
                raise AccordError("unknown_type", f"{e['type']} is not served here")
            return self.reply(e, *await handler(e, signer))
        except AccordError as x:
            code, message = x.code, x.message
        except Invalid as x:
            code, message = "bad_request", str(x)
        except Exception:
            log.error("%s\n%s", e["type"], traceback.format_exc())
            code, message = "internal", "an unexpected failure"
        return self.reply(e, "accord.error", {"code": code, "message": message})

    async def _post(self, request):
        def refuse(status, why):
            return web.json_response({"errors": [why]}, status=status)

        if "Early-Data" in request.headers:
            return refuse(425, "not in early data")
        try:
            e, signer = self.receive(await request.read())
        except web.HTTPRequestEntityTooLarge:
            return refuse(413, "too large")
        except Replay:
            return refuse(409, "already accepted")
        except Invalid as x:
            return refuse(400, str(x))
        return web.Response(text=dump(await self.answer(e, signer)), content_type=JSON)

    # ── The journal ──

    def _page(self, reader, start, limit):
        """Records from `start`, no more than fits into one message."""
        page, size = [], 0
        for r in self.journal.records[start:start + limit]:
            r = self.journal.view(r, reader)
            size += len(dump(r).encode())
            if page and size > BATCH:
                break
            page.append(r)
        return {"head": self.journal.public_head(), "records": page}

    async def _log_get(self, e, _):
        fields(e["body"], ("from_seq",), ("limit",))
        start, limit = e["body"]["from_seq"], e["body"].get("limit", 100)
        need(type(start) is int and start >= 0 and type(limit) is int and limit > 0, "bad from_seq or limit")
        return "accord.log.records", self._page(e["from"], start, min(limit, 200))

    async def _ws(self, request):
        ws = web.WebSocketResponse(heartbeat=25, max_msg_size=LIMIT, compress=False)
        await ws.prepare(request)
        subscriptions = []
        try:
            async for message in ws:
                if message.type != aiohttp.WSMsgType.TEXT:
                    break
                try:
                    e, signer = self.receive(message.data)
                except (Invalid, Replay) as x:
                    await ws.close(code=1008, message=str(x).encode()[:100])
                    break
                if e["type"] == "accord.log.subscribe":
                    start = e["body"].get("from_seq") if isinstance(e["body"], dict) else None
                    if type(start) is int and start >= 0 and len(subscriptions) < 16:
                        subscriptions.append(asyncio.create_task(self._push(ws, e, start)))
                        continue
                    await ws.send_str(dump(self.reply(e, "accord.error", {"code": "bad_request", "message": "from_seq"})))
                else:
                    await ws.send_str(dump(await self.answer(e, signer)))
        finally:
            for s in subscriptions:
                s.cancel()
        return ws

    async def _push(self, ws, e, position):
        """The history at once (an empty batch if there is none), then each record at the moment it appears."""
        fresh = asyncio.Event()
        listener = lambda _: fresh.set()  # noqa: E731
        self.journal.listeners.append(listener)
        try:
            first = True
            while True:
                fresh.clear()
                page = self._page(e["from"], position, 200)
                if page["records"] or first:
                    await ws.send_str(dump(self.reply(e, "accord.log.push", page)))
                    position += len(page["records"])
                    first = False
                if not page["records"]:
                    await fresh.wait()
        except (ConnectionError, RuntimeError, aiohttp.ClientError):  # the subscriber has gone
            pass
        finally:
            self.journal.listeners.remove(listener)

    # ── The passport ──

    async def _present(self, e, _):
        fields(e["body"], ("claims",))
        if not self.credential:
            raise AccordError("not_found", "there is no passport yet")
        asked = e["body"]["claims"]
        need(isinstance(asked, list), "claims: a list of names")
        shown = [d for d in self.credential["disclosures"] if d["name"] in asked and d["name"] in self.public_claims]
        return "accord.credential.present", {"credential": self.credential["credential"], "disclosures": shown}


class Peer:
    """Another participant, known by its signed card."""

    def __init__(self, identity, session, url, card, keyset):
        self.identity, self.session, self.did, self.keyset = identity, session, card["did"], keyset
        self.messages = urljoin(url, card["endpoints"]["messages"])
        self.ws = urljoin(url, card["endpoints"]["ws"])

    @classmethod
    async def meet(cls, identity, session, url, did=None):
        async with session.get(urljoin(url, "/.well-known/accord.json")) as r:
            card = parse(await r.read())
        signer = verify(card["did"], INFO + canonical({k: v for k, v in card.items() if k != "sig"}), card["sig"])
        need(did in (None, card["did"]), "another participant answers at this address")
        return cls(identity, session, url, card, signer.keyset)

    async def ask(self, kind, body, expect=None):
        e = seal_envelope(self.identity, self.did, kind, body)
        async with self.session.post(self.messages, data=dump(e).encode(), headers={"Content-Type": JSON}) as r:
            data = await r.read()
            need(r.status == 200, f"{kind}: HTTP {r.status} {data[:200]!r}")
        a = parse(data)
        check_envelope(a, self.identity.did)
        return answer_body(a, e["id"], self.did, expect)

    @asynccontextmanager
    async def subscribe(self, kind, body):
        """Gives an iterator over (type, body) of the events."""
        e = seal_envelope(self.identity, self.did, kind, body)
        async with self.session.ws_connect(self.ws, max_msg_size=0) as ws:
            await ws.send_str(dump(e))

            async def events():
                async for message in ws:
                    need(message.type == aiohttp.WSMsgType.TEXT, "not a text frame")
                    a = parse(message.data)
                    check_envelope(a, self.identity.did)
                    yield a["type"], answer_body(a, e["id"], self.did, None)

            yield events()
