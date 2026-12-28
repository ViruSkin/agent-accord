// An external agent over the A2A v1.0 protocol: agent card, skills, tasks with an event stream.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
// zero-knowledge proofs take seconds to build: all scenarios get a margin
setDefaultTimeout(120_000);
import { ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import { Role, TaskState, type Part, type StreamResponse } from '@a2a-js/sdk';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Gateway, startGateway, ownerRequest } from '../../accord-gateway/src/index.ts';
import { commerceTools } from '../../accord-gateway/examples/commerce/purchase.ts';
import { startWorld, REPO, CUR, type World } from '../src/world.ts';

const order = JSON.parse(readFileSync(join(REPO('accord-agent'), 'examples/commerce/order.json'), 'utf8'));
let w: World, gw: Gateway, srv: Awaited<ReturnType<typeof startGateway>>;
let client: Awaited<ReturnType<ClientFactory['createFromUrl']>>;

const data = (value: unknown): Part => ({ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' });
const text = (value: string): Part => ({ content: { $case: 'text', value }, metadata: undefined, filename: '', mediaType: 'text/plain' });
const request = (parts: Part[]) => ({ tenant: '', configuration: undefined, metadata: undefined,
  message: { messageId: crypto.randomUUID(), contextId: '', taskId: '', role: Role.ROLE_USER, parts, metadata: undefined, extensions: [], referenceTaskIds: [] } });
const partData = (parts: Part[] = []) => parts.map(p => p.content).find(c => c?.$case === 'data')?.value;
const partText = (parts: Part[] = []) => parts.map(p => p.content).filter(c => c?.$case === 'text').map(c => c!.value).join(' ');

/** Call a skill as a stream: returns all artifacts and the last status. onEvent is a reaction along the way. */
async function skill(tool: string, args: Record<string, unknown>, onEvent?: (e: StreamResponse) => Promise<void> | void) {
  const artifacts: Record<string, unknown>[] = [];
  let last: TaskState | undefined, lastText = '', taskId = '';
  for await (const e of client.sendMessageStream(request([data({ tool, arguments: args })]))) {
    const p = e.payload;
    if (p?.$case === 'task') taskId = p.value.id;
    if (p?.$case === 'artifactUpdate') artifacts.push({ name: p.value.artifact?.name, value: partData(p.value.artifact?.parts) });
    if (p?.$case === 'statusUpdate') { last = p.value.status?.state; lastText = partText(p.value.status?.message?.parts); }
    await onEvent?.(e);
  }
  return { artifacts, last, lastText, taskId };
}

beforeAll(async () => {
  w = await startWorld({ dir: new URL('../.test-data/a2a/', import.meta.url).pathname });
  gw = await Gateway.init(new URL('../.test-data/a2a/gw/', import.meta.url).pathname, { zone: order.zone, address: order.address });
  srv = await startGateway(gw, { port: 0, chain: w.chain, extraTools: commerceTools({ chain: w.chain, arbiters: w.buyerArbiters }) });
  await w.mint(gw.agent.payTo(), 500_000);
  await gw.agent.party!.wallet.waitBalance(CUR, 500_000);
  // by a single link: the agent card (public); calls use a key issued by the person
  const key = gw.addClient('A2A agent').token;
  const authFetch: typeof fetch = ((input: string | URL | Request, init: RequestInit = {}) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers).entries()), authorization: `Bearer ${key}` } })) as typeof fetch;
  client = await new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, { transports: [new JsonRpcTransportFactory({ fetchImpl: authFetch })] })).createFromUrl(srv.url);
}, 120_000);
afterAll(() => { srv?.stop(true); w?.stop(); });

describe('AI agent over A2A', () => {
  test('agent card at the standard address: skills, streaming, JSON-RPC address', async () => {
    const card = await (await fetch(srv.agentCardUrl)).json() as { skills: { id: string }[]; capabilities: { streaming: boolean }; supportedInterfaces: { url: string; protocolVersion: string }[]; securitySchemes: Record<string, unknown> };
    expect(JSON.stringify(card.securitySchemes)).toContain('Bearer');   // the card says a key is needed
    expect(card.capabilities.streaming).toBe(true);
    expect(card.supportedInterfaces[0]!.protocolVersion).toBe('1.0');
    expect(card.skills.map(s => s.id)).toEqual(expect.arrayContaining(['accord_search', 'commerce_prepare_purchase', 'accord_watch']));
  });

  test('the gateway does not understand free text — it answers how to call the skills', async () => {
    const r = await client.sendMessage(request([text('buy some paint')])) as { parts?: Part[]; status?: unknown };
    expect(r.status).toBeUndefined();                 // the answer is a message, not a task
    expect(partText(r.parts)).toContain('tool');
  });

  test('indexer by link, search, purchase: the task waits for the person; after confirmation — the deal and the payment', async () => {
    // as soon as a task reports "waiting for the person's confirmation", the person confirms in their gateway
    let asked = 0;
    const approve = async (e: { payload?: { $case: string; value: unknown } }) => {
      const st = e.payload?.$case === 'statusUpdate' ? (e.payload.value as { status?: { message?: { parts?: Part[] } } }).status : undefined;
      const pending = gw.confirmations().find(c => c.status === 'pending');
      if (!pending || !partText(st?.message?.parts).includes('waiting for the person\'s confirmation')) return;
      asked++;
      const form = new FormData(); form.set('id', pending.id); form.set('decision', 'yes');
      await ownerRequest(srv.url, gw.ownerToken, { method: 'POST', body: form, redirect: 'manual' });
    };
    const add = await skill('accord_add_indexer', { url: w.indexers[0]!.url }, approve as never);
    expect(add.last).toBe(TaskState.TASK_STATE_COMPLETED);
    const found = await skill('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }, { path: 'variants.attributes.volume', op: 'range', min: 2000 }] });
    const hits = (found.artifacts[0]!.value as { hits: { id: string; author: string }[] }).hits;
    const hit = hits.find(h => h.author === w.shop.node.did)!;

    const buy = await skill('commerce_prepare_purchase', { hit: hit.id, quantity: 1 }, approve as never);
    expect(asked).toBe(2);
    expect(buy.last).toBe(TaskState.TASK_STATE_COMPLETED);
    const action = buy.artifacts.find(a => a.name === 'action')!.value as { ok: boolean; agreementId: string; escrow: { height: number } };
    expect(action.ok).toBe(true);
    expect(action.escrow.height).toBeGreaterThan(0);                     // the payment is locked in the network

    // event stream for deals: the courier delivered — the event reaches the accord_watch task at once
    let watchTask = '';
    const watch = skill('accord_watch', { after: gw.lastSeq() }, async e => {
      if (e.payload?.$case === 'task') { watchTask = e.payload.value.id; await w.carrier.node.fact(action.agreementId as never, 'delivered'); }
      if (e.payload?.$case === 'artifactUpdate') {
        const ev = partData(e.payload.value.artifact?.parts) as { kind: string; data: { change?: { event?: string } } };
        if (ev.kind === 'escrow.fact' && ev.data.change?.event === 'delivered') await client.cancelTask({ tenant: '', id: watchTask, metadata: undefined });
      }
    });
    const wr = await watch;
    expect(wr.artifacts.some(a => (a.value as { kind: string }).kind === 'escrow.fact')).toBe(true);
    expect(wr.last).toBe(TaskState.TASK_STATE_CANCELED);
  });
});

describe('/accord.md', () => {
  test('plain-text instructions for any agent', async () => {
    const md = await (await fetch(srv.docUrl)).text();
    expect(md).toContain('/mcp');
    expect(md).toContain('agent-card.json');
    expect(md).toContain('accord_search');
    expect(md).toContain('"type": "object"');
    expect(await (await fetch(srv.url + '/')).text()).toBe(md);
  });
});
