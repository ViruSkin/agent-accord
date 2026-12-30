# agentaccord-site — the Agent Accord Project website

agentaccord.org: what Agent Accord is, capabilities, examples, roadmap and the WhitePaper.

- Astro 7, static build; styles are Tailwind CSS 4 (`@tailwindcss/vite`) and `@tailwindcss/typography` for the WhitePaper. Light theme.
- Page texts: `src/content/site.ts`. Shared interface texts: `src/ui.ts`.
- WhitePaper: `src/content/whitepaper.md` — this is the source of the document.
- Documentation (`/docs/`): built from the neighbouring repositories by `src/docs.ts`, nothing is copied; a site built without them has no such pages.
- Shared layout: `src/layouts/Base.astro`; Tailwind classes go straight into markup, repeated patterns (`.card`, `.btn`…) into `src/styles/global.css`.

```bash
bun install
bun run dev      # http://localhost:4321
bun run build    # static site in dist/
```

Deployment: any static file server can serve `dist/`; the error page is `404.html`.
Caddy: `root * /var/www/agentaccord`, `file_server`, `handle_errors { rewrite * /404.html` and `file_server }`.
nginx: `try_files $uri $uri/ =404; error_page 404 /404.html;`.

## License
Site code — [Apache 2.0](LICENSE). Texts (pages, WhitePaper) — [CC BY 4.0](LICENSE-CONTENT), with attribution
(Agent Accord Project).
