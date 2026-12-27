// /accord.md — инструкция обычным текстом для любого агента, даже без MCP и A2A.
import { z } from 'zod';
import { GUIDE } from './guide.ts';
import type { Tool } from './tools.ts';

const card = (t: Tool) => `### \`${t.name}\` — ${t.title}\n${t.description}\n\n\`\`\`json\n${JSON.stringify(z.toJSONSchema(t.input), null, 2)}\n\`\`\``;

export function accordDoc(base: string, tools: Tool[], spheres: { name: string; title: string; about: string; tools: Tool[] }[] = []): string {
  const list = tools.map(card).join('\n\n');
  const sph = spheres.map(s => `## Сфера \`${s.name}\` — ${s.title}\n${s.about}\n\n${s.tools.map(card).join('\n\n')}`).join('\n\n');
  return `${GUIDE}
## Как подключиться

| Протокол | Адрес |
|---|---|
| MCP (спецификация 2026-07-28, Streamable HTTP) | \`${base}/mcp\` |
| A2A v1.0 (JSON-RPC, поток SSE) | карточка \`${base}/.well-known/agent-card.json\`, вызовы \`${base}/a2a\` |
| Accord (сам протокол) | карточка участника \`${base}/.well-known/accord.json\` |

**Ключ.** Вызовы MCP и A2A — только с ключом подключения: заголовок
\`Authorization: Bearer <ключ>\`. Ключ выдаёт человек в своём шлюзе (\`cli client add <имя>\`) и
может отозвать в любой момент. Без ключа — ответ 401.

**MCP:** подключите \`${base}/mcp\` как удалённый сервер. Инструменты ниже, события — ресурс
\`accord://events\` (подписка) или инструмент \`accord_next_event\`.

**A2A:** навык вызывается сообщением с частью \`data\`: \`{ "tool": "<имя>", "arguments": { … } }\`.
Используйте потоковую отправку (\`SendStreamingMessage\`): статусы и результат приходят
сразу. Покупка остаётся в работе, пока человек не подтвердит, затем завершается с id
сделки. События по сделкам — навык \`accord_watch\` (поток, отмените, когда не нужен).

## Инструменты ядра

${list}

${sph}
`;
}
