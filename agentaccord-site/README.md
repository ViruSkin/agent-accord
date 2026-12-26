# agentaccord-site — сайт Agent Accord Project

Сайт agentaccord.org: что такое Agent Accord, возможности, дорожная карта и WhitePaper. Английский — основной (`/`),
русский — `/ru/`.

- Astro 7, статическая сборка; стили — Tailwind CSS 4 (`@tailwindcss/vite`) и `@tailwindcss/typography` для WhitePaper. Тема светлая.
- Тексты страниц — `src/content/site.ts` (оба языка в одной структуре).
- WhitePaper — `src/content/whitepaper/en.md` и `ru.md`: это и есть исходник документа.
- Общий шаблон — `src/layouts/Base.astro`; классы Tailwind — прямо в разметке, общие узоры (`.card`, `.btn`…) — в `src/styles/global.css`.

```bash
bun install
bun run dev      # http://localhost:4321
bun run build    # статический сайт в dist/
```

Выкладка: содержимое `dist/` отдаёт любой веб-сервер статических файлов; страница ошибки — `404.html`.
Caddy: `root * /var/www/agentaccord`, `file_server`, `handle_errors { rewrite * /404.html` и `file_server }`.
nginx: `try_files $uri $uri/ =404; error_page 404 /404.html;`.

## Лицензия
Код сайта — [Apache 2.0](LICENSE). Тексты (страницы, WhitePaper) — [CC BY 4.0](LICENSE-CONTENT), с указанием
источника (Agent Accord Project).
