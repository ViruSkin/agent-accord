# agentaccord-site — сайт Agent Accord Project

Сайт agentaccord.org: что такое Agent Accord, возможности, дорожная карта и WhitePaper. Английский — основной (`/`),
русский — `/ru/`. Черновик: о выкладке пока не думаем.

- Astro 7, статическая сборка, без других зависимостей.
- Тексты страниц — `src/content/site.ts` (оба языка в одной структуре).
- WhitePaper — `src/content/whitepaper/en.md` и `ru.md`: это и есть исходник документа.
- Общий шаблон — `src/layouts/Base.astro`, стили — `src/styles/global.css`.

```bash
bun install
bun run dev      # http://localhost:4321
bun run build    # статический сайт в dist/
```
