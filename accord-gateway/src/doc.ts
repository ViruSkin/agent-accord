// /accord.md — plain-text instructions for any agent, even one without MCP and A2A.
import { z } from 'zod';
import { GUIDE } from './guide.ts';
import type { Tool } from './tools.ts';

const card = (t: Tool) => `### \`${t.name}\` — ${t.title}\n${t.description}\n\n\`\`\`json\n${JSON.stringify(z.toJSONSchema(t.input), null, 2)}\n\`\`\``;

export function accordDoc(base: string, tools: Tool[], spheres: { name: string; title: string; about: string; tools: Tool[] }[] = []): string {
  const list = tools.map(card).join('\n\n');
  const sph = spheres.map(s => `## Sphere \`${s.name}\` — ${s.title}\n${s.about}\n\n${s.tools.map(card).join('\n\n')}`).join('\n\n');
  return `${GUIDE}
## How to connect

| Protocol | Address |
|---|---|
| MCP (specification 2026-07-28, Streamable HTTP) | \`${base}/mcp\` |
| A2A v1.0 (JSON-RPC, SSE stream) | card \`${base}/.well-known/agent-card.json\`, calls \`${base}/a2a\` |
| Accord (the protocol itself) | participant card \`${base}/.well-known/accord.json\` |

**Key.** MCP and A2A calls need a connection key: the header
\`Authorization: Bearer <key>\`. The person issues the key in their gateway (\`cli client add <name>\`) and
can revoke it at any moment. Without a key the answer is 401.

**MCP:** connect \`${base}/mcp\` as a remote server. The tools are below; events are the resource
\`accord://events\` (subscription) or the tool \`accord_next_event\`.

**A2A:** call a skill with a message that has a \`data\` part: \`{ "tool": "<name>", "arguments": { … } }\`.
Use streaming (\`SendStreamingMessage\`): statuses and the result arrive
immediately. A purchase stays in progress until the person confirms it, then completes with the deal
id. For deal events use the skill \`accord_watch\` (a stream; cancel it when you no longer need it).

## Core tools

${list}

${sph}
`;
}
