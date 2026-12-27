// Сферы в шлюзе: ИИ сразу видит только инструменты ядра; сфера открывается поиском по её схеме или accord_open_sphere,
// у каждого подключения — свои открытые сферы, и они переживают перезапуск шлюза.
import { expect, test, afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { z } from 'zod';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Gateway, startGateway, type Sphere } from '../../accord-gateway/src/index.ts';

const dir = new URL('../.test-data/spheres/', import.meta.url).pathname;
rmSync(dir, { recursive: true, force: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let started = 0;
const sphere = (name: string, schemas?: string[]): Sphere => ({
  name, title: name, about: `пример ${name}`, schemas, start: () => { started++; },
  tools: () => [{ name: `${name}_echo`, title: 'эхо', description: 'вернуть то, что дали', input: z.object({ say: z.string() }), run: async x => ({ said: String(x.say) }) }],
});
const spheres = [sphere('alpha', ['alpha-schema']), sphere('beta'), { ...sphere('always'), always: true }];

async function connect(url: string, key: string) {
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: 'Bearer ' + key } } }));
  const names = async () => (await c.listTools()).tools.map(t => t.name);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
    if (r.isError) throw new Error(r.content[0]!.text);
    return JSON.parse(r.content[0]!.text);
  };
  return { c, names, call };
}

test('сферы: сначала только ядро; открытие — у своего подключения; accord_call; переживает перезапуск', async () => {
  const gw = await Gateway.init(dir);
  const k1 = gw.addClient('первый').token, k2 = gw.addClient('второй').token;
  let srv = await startGateway(gw, { port: 0, spheres });
  expect(started).toBe(3);                                             // сферы запускаются со шлюзом, открыты или нет
  const one = await connect(srv.mcpUrl, k1), two = await connect(srv.mcpUrl, k2);
  expect(await one.names()).toEqual(expect.arrayContaining(['accord_search', 'accord_spheres', 'accord_open_sphere', 'accord_call', 'always_echo']));
  expect(await one.names()).not.toContain('alpha_echo');
  expect((await one.call('accord_spheres')).map((s: { name: string; open: boolean }) => [s.name, s.open])).toEqual([['alpha', false], ['beta', false], ['always', true]]);

  // поиск по схеме сферы открывает её сам
  const found = await one.call('accord_search', { schema: 'alpha-schema', type: 'x' });
  expect(found.spheres_opened).toEqual(['alpha']);
  expect(await one.names()).toContain('alpha_echo');
  expect(await two.names()).not.toContain('alpha_echo');              // у второго подключения — своё

  // открыть явно; клиент, который не обновил список, вызывает через accord_call
  const opened = await two.call('accord_open_sphere', { name: 'beta' });
  expect(opened.tools.map((t: { name: string }) => t.name)).toEqual(['beta_echo']);
  expect(await two.call('accord_call', { tool: 'beta_echo', arguments: { say: 'привет' } })).toEqual({ said: 'привет' });
  await expect(two.call('accord_call', { tool: 'alpha_echo', arguments: { say: 'x' } })).rejects.toThrow(/открытых сферах/);
  await expect(two.call('accord_open_sphere', { name: 'gamma' })).rejects.toThrow(/нет сферы/);

  // /accord.md — для агентов без MCP: ядро и все сферы
  const doc = await (await fetch(srv.docUrl)).text();
  expect(doc).toContain('## Сфера `alpha`');
  expect(doc).toContain('beta_echo');

  await one.c.close(); await two.c.close(); srv.stop(true); gw.agent.close();
  const gw2 = await Gateway.open(dir);
  srv = await startGateway(gw2, { port: 0, spheres });
  const again = await connect(srv.mcpUrl, k1);
  expect(await again.names()).toContain('alpha_echo');
  expect(await again.names()).not.toContain('beta_echo');
  await again.c.close(); srv.stop(true); gw2.agent.close();
});
