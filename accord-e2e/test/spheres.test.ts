// Spheres in the gateway: the AI at first sees only the core tools; a sphere is opened by a search on its schema or by accord_open_sphere,
// each connection has its own open spheres, and they survive a gateway restart.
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
  name, title: name, about: `example ${name}`, schemas, start: () => { started++; },
  tools: () => [{ name: `${name}_echo`, title: 'echo', description: 'return what was given', input: z.object({ say: z.string() }), run: async x => ({ said: String(x.say) }) }],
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

test('spheres: only the core at first; opening is per connection; accord_call; survives a restart', async () => {
  const gw = await Gateway.init(dir);
  const k1 = gw.addClient('first').token, k2 = gw.addClient('second').token;
  let srv = await startGateway(gw, { port: 0, spheres });
  expect(started).toBe(3);                                             // spheres start with the gateway, open or not
  const one = await connect(srv.mcpUrl, k1), two = await connect(srv.mcpUrl, k2);
  expect(await one.names()).toEqual(expect.arrayContaining(['accord_search', 'accord_spheres', 'accord_open_sphere', 'accord_call', 'always_echo']));
  expect(await one.names()).not.toContain('alpha_echo');
  expect((await one.call('accord_spheres')).map((s: { name: string; open: boolean }) => [s.name, s.open])).toEqual([['alpha', false], ['beta', false], ['always', true]]);

  // a search on the sphere's schema opens it by itself
  const found = await one.call('accord_search', { schema: 'alpha-schema', type: 'x' });
  expect(found.spheres_opened).toEqual(['alpha']);
  expect(await one.names()).toContain('alpha_echo');
  expect(await two.names()).not.toContain('alpha_echo');              // the second connection has its own

  // open explicitly; a client that has not refreshed the list calls through accord_call
  const opened = await two.call('accord_open_sphere', { name: 'beta' });
  expect(opened.tools.map((t: { name: string }) => t.name)).toEqual(['beta_echo']);
  expect(await two.call('accord_call', { tool: 'beta_echo', arguments: { say: 'hi' } })).toEqual({ said: 'hi' });
  await expect(two.call('accord_call', { tool: 'alpha_echo', arguments: { say: 'x' } })).rejects.toThrow(/open spheres/);
  await expect(two.call('accord_open_sphere', { name: 'gamma' })).rejects.toThrow(/no sphere/);

  // /accord.md is for agents without MCP: the core and all spheres
  const doc = await (await fetch(srv.docUrl)).text();
  expect(doc).toContain('## Sphere `alpha`');
  expect(doc).toContain('beta_echo');

  await one.c.close(); await two.c.close(); srv.stop(true); gw.agent.close();
  const gw2 = await Gateway.open(dir);
  srv = await startGateway(gw2, { port: 0, spheres });
  const again = await connect(srv.mcpUrl, k1);
  expect(await again.names()).toContain('alpha_echo');
  expect(await again.names()).not.toContain('beta_echo');
  await again.c.close(); srv.stop(true); gw2.agent.close();
});
