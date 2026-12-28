# accord-storage — storage

A core role (spec 13, ADR 0032): it holds and serves on behalf of a participant what the participant cannot or does not want to serve itself.

- **Files by digest.** A file's address is the SHA-256 of its content. An upload is a signed `storage.put` message and the bytes
  under a one-time token; the response is a storage receipt. Serving is `GET /blob/<digest>` with permanent caching: any CDN
  can serve a copy, and the recipient checks the digest.
- **Journal mirrors.** An author asks with `storage.mirror { url }`; the storage subscribes to their journal (by event)
  and serves it on the author's behalf — `storage.log.get` and the subscription `storage.log.subscribe`. The records are signed by the author
  and cannot be forged; private ones arrive as redacted records, and the storage does not see their content.
- **Who may use it:** owners under a storage contract (`owners` in the settings; `any` — whoever asks) with a quota for files, the
  mirror and sealed copies together, and a limit for all owners (`--total-mb`). When the journal no longer fits into the quota, the mirror
  ends and its readers are told (`storage.log.closed`, reason `quota`).
- **Addresses.** An author's address inside a private network is refused: the storage would connect there itself. `--allow-local`
  permits it; a storage that listens on 127.0.0.1 permits it by itself.
- **Removal by court decision** (spec 13, ADR 0061): on a warrant from a court listed in `courts` (`--courts` at `init`) the file answers 451,
  the record in the mirror becomes a redacted one, and the execution is a `storage.removed` record in the storage's journal.

The storage does not need to be trusted: everything is verified by the author's signature and the file digest. It can only refuse or
lag behind — the reader takes the longest verified chain from the author and their mirrors (`fetchLogAny` in the core).

## Running
```bash
bun install
bun test
bun run cli init  --data data/storage --owners did:accord:…,did:accord:… --term-days 30 --quota-mb 1024
bun run cli serve --data data/storage --port 7800
```

A node sets up a mirror with `node.useStorage(storage, url)`, a person's agent with `agent.useStorage(storage, url, publicUrl)`;
reading is `agent.readLog(author, { url, mirrors })`. An indexer reports the author's mirrors in its results (`hit.mirrors`).

A storage contract with payment by deadlines and proofs (profile `storage/v0`, ADR 0058) —
[examples/contract](examples/contract/storage-desk.ts).

## License
[Apache 2.0](LICENSE): free to use, modify and deploy, including in commercial and government
systems; the license includes a patent grant from the contributors.
