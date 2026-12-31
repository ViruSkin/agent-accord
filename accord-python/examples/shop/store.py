"""The state of the shop on disk: the secrets, quotes with the keys of their deals, agreements."""
import json
import os
import secrets
from pathlib import Path

from accord.identity import Identity, commitment


class Store:
    def __init__(self, folder):
        self.folder = Path(folder)
        for name in ("quotes", "deals"):
            (self.folder / name).mkdir(parents=True, exist_ok=True)
        self.folder.chmod(0o700)
        self.quotes = {p.stem: json.loads(p.read_text()) for p in (self.folder / "quotes").glob("*.json")}
        self.deals = {d["id"]: d for d in (json.loads(p.read_text()) for p in (self.folder / "deals").glob("*.json"))}

    def write(self, name, value):
        """Whole or not at all, and on the disk before anybody hears about it."""
        path = self.folder / name
        temporary = path.with_suffix(".tmp")
        with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump(value, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        temporary.replace(path)

    def read(self, name):
        path = self.folder / name
        return json.loads(path.read_text()) if path.exists() else None

    def identity(self) -> Identity:
        """The next-key secret lies in its own file: keep it off this machine."""
        keys = self.read("identity.json")
        if not keys:
            next_seed = secrets.token_bytes(32)
            keys = {"seed": secrets.token_hex(32), "next": commitment(next_seed)}
            self.write("next-key.json", {"seed": next_seed.hex()})
            self.write("identity.json", keys)
        return Identity(bytes.fromhex(keys["seed"]), keys["next"])

    def save_quote(self, record):
        self.quotes[record["quote"]["id"]] = record
        self.write(f"quotes/{record['quote']['id']}.json", record)

    def save_deal(self, deal):
        self.deals[deal["id"]] = deal
        self.write(f"deals/{deal['id'].removeprefix('sha256:')}.json", deal)
