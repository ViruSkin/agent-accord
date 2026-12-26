# agentaccord-site — сайт Agent Accord Project

Сайт agentaccord.org: что такое Agent Accord, возможности, дорожная карта и WhitePaper. Английский — основной (`/`),
русский — `/ru/`. Черновик: о выкладке пока не думаем.

- Astro 7, статическая сборка; стили — Tailwind CSS 4 (`@tailwindcss/vite`) и `@tailwindcss/typography` для WhitePaper. Тема светлая.
- Тексты страниц — `src/content/site.ts` (оба языка в одной структуре).
- WhitePaper — `src/content/whitepaper/en.md` и `ru.md`: это и есть исходник документа.
- Общий шаблон — `src/layouts/Base.astro`; классы Tailwind — прямо в разметке, общие узоры (`.card`, `.btn`…) — в `src/styles/global.css`.

```bash
bun install
bun run dev      # http://localhost:4321
bun run build    # статический сайт в dist/
```

## Лицензия
Код сайта — [Apache 2.0](LICENSE). Тексты (страницы, WhitePaper) — [CC BY 4.0](LICENSE-CONTENT), с указанием
источника (Agent Accord Project).
