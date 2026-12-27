// Внешний агент по протоколу A2A v1.0: карточка агента, навыки, задачи с потоком событий.
import { describe, expect, test, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
// доказательства с нулевым разглашением строятся секундами: всем сценариям — с запасом
setDefaultTimeout(120_000);
import { ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory } from '@a2a-js/sdk/client';
import { Role, TaskState, type Part, type StreamResponse } from '@a2a-js/sdk';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Gateway, startGateway } from '../../accord-gateway/src/index.ts';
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

/** Вызвать навык потоком: возвращает все артефакты и последний статус. onEvent — реакция по ходу. */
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
  // по одной ссылке: карточка агента (открыта); вызовы — с ключом, который выдал человек
  const key = gw.addClient('A2A-агент').token;
  const authFetch: typeof fetch = ((input: string | URL | Request, init: RequestInit = {}) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers).entries()), authorization: `Bearer ${key}` } })) as typeof fetch;
  client = await new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, { transports: [new JsonRpcTransportFactory({ fetchImpl: authFetch })] })).createFromUrl(srv.url);
}, 120_000);
afterAll(() => { srv?.stop(true); w?.stop(); });

describe('ИИ-агент через A2A', () => {
  test('карточка агента по стандартному адресу: навыки, поток, адрес JSON-RPC', async () => {
    const card = await (await fetch(srv.agentCardUrl)).json() as { skills: { id: string }[]; capabilities: { streaming: boolean }; supportedInterfaces: { url: string; protocolVersion: string }[]; securitySchemes: Record<string, unknown> };
    expect(JSON.stringify(card.securitySchemes)).toContain('Bearer');   // карточка говорит, что нужен ключ
    expect(card.capabilities.streaming).toBe(true);
    expect(card.supportedInterfaces[0]!.protocolVersion).toBe('1.0');
    expect(card.skills.map(s => s.id)).toEqual(expect.arrayContaining(['accord_search', 'commerce_prepare_purchase', 'accord_watch']));
  });

  test('текстом шлюз не понимает — отвечает, как вызывать навыки', async () => {
    const r = await client.sendMessage(request([text('купи краски')])) as { parts?: Part[]; status?: unknown };
    expect(r.status).toBeUndefined();                 // ответ — сообщение, а не задача
    expect(partText(r.parts)).toContain('tool');
  });

  test('индексатор по ссылке, поиск, покупка: задача ждёт человека, после подтверждения — сделка и оплата', async () => {
    const add = await skill('accord_add_indexer', { url: w.indexers[0]!.url });
    expect(add.last).toBe(TaskState.TASK_STATE_COMPLETED);
    const found = await skill('accord_search', { schema: 'goods', type: 'commerce.listing', group: 'variant', filters: [{ path: 'category', op: 'eq', value: 'paint.interior' }, { path: 'variants.attributes.volume', op: 'range', min: 2000 }] });
    const hits = (found.artifacts[0]!.value as { hits: { id: string; author: string }[] }).hits;
    const hit = hits.find(h => h.author === w.shop.node.did)!;

    let asked = false;
    const buy = await skill('commerce_prepare_purchase', { hit: hit.id, quantity: 1 }, async e => {
      // как только задача сообщила «ждёт подтверждения человека» — человек подтверждает у себя в шлюзе
      if (!asked && e.payload?.$case === 'statusUpdate' && partText(e.payload.value.status?.message?.parts).includes('ждёт подтверждения')) {
        asked = true;
        const pending = gw.confirmations().find(c => c.status === 'pending')!;
        const form = new FormData(); form.set('id', pending.id); form.set('decision', 'yes');
        await fetch(srv.confirmUrl, { method: 'POST', body: form, redirect: 'manual' });
      }
    });
    expect(asked).toBe(true);
    expect(buy.last).toBe(TaskState.TASK_STATE_COMPLETED);
    const action = buy.artifacts.find(a => a.name === 'action')!.value as { ok: boolean; agreementId: string; escrow: { height: number } };
    expect(action.ok).toBe(true);
    expect(action.escrow.height).toBeGreaterThan(0);                     // оплата заблокирована в сети

    // поток событий по сделкам: курьер доставил — событие приходит в задачу accord_watch сразу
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
  test('инструкция обычным текстом для любого агента', async () => {
    const md = await (await fetch(srv.docUrl)).text();
    expect(md).toContain('/mcp');
    expect(md).toContain('agent-card.json');
    expect(md).toContain('accord_search');
    expect(md).toContain('"type": "object"');
    expect(await (await fetch(srv.url + '/')).text()).toBe(md);
  });
});
