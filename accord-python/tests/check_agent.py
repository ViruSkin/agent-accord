#!/usr/bin/env python3
"""Passes `accord-check agent`: takes the honest answers for true and the forged ones for false."""
import asyncio
import secrets
import sys
from pathlib import Path

import aiohttp

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from accord import records  # noqa: E402
from accord.core import AccordError, Invalid, need  # noqa: E402
from accord.identity import Identity  # noqa: E402
from accord.participant import Peer  # noqa: E402


async def main(url):
    async with aiohttp.ClientSession() as session:
        checker = await Peer.meet(Identity(secrets.token_bytes(32)), session, url)
        accepted = []
        for case in (await checker.ask("check.start", {}, "check.cases"))["cases"]:
            try:
                body = await checker.ask("check.case", {"case": case["id"]})
                if case["kind"] == "journal":
                    head = records.check_chain(body["records"])
                    need(head and head["author"] == checker.did, "the journal of another author")
                    need(body["head"] in (None, {k: head[k] for k in ("author", "seq", "id")}), "another head")
                accepted.append(case["id"])
            except (Invalid, AccordError) as x:
                print("refused:", x)
        result = await checker.ask("check.verdict", {"accepted": accepted}, "check.result")
        print(result)
        return 0 if result["passed"] else 1


sys.exit(asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:7900")))
