// Вход A2A (спецификация v1.0, @a2a-js/sdk): карточка агента /.well-known/agent-card.json, JSON-RPC на /a2a.
// Навыки = те же инструменты шлюза. Вызов — сообщение с частью data: { tool, arguments }.
// Изменения задач (подтверждение человека, сделка, оплата, события) идут потоком (SSE), без опроса.
import {
  DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, AgentEvent, defaultServerCallContextBuilder, validateVersion, UnauthenticatedUser,
  type AgentExecutor, type ExecutionEventBus, type RequestContext,
} from '@a2a-js/sdk/server';
import { TaskState, Role, SSE_HEADERS, formatSSEEvent, A2A_VERSION_HEADER, type AgentCard, type Part, type Message } from '@a2a-js/sdk';
import { z } from 'zod';
import type { Json } from 'aox-core';
import type { Gateway, GatewayEvent } from './gateway.ts';
import type { Tool } from './tools.ts';

export const AGENT_CARD_PATH = '/.well-known/agent-card.json';
export const A2A_PATH = '/a2a';
export const WATCH_SKILL = 'aox_watch';

const dataPart = (value: unknown): Part => ({ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' });
const textPart = (value: string): Part => ({ content: { $case: 'text', value }, metadata: undefined, filename: '', mediaType: 'text/plain' });
const uid = () => crypto.randomUUID();

export function agentCard(base: string, tools: Tool[]): AgentCard {
  const skills = [...tools.map(t => ({
    id: t.name, name: t.title, description: t.description, tags: ['aox'],
    examples: [JSON.stringify({ tool: t.name, arguments: Object.fromEntries(Object.keys(t.input.shape).map(k => [k, '…'])) })],
    inputModes: ['application/json'], outputModes: ['application/json'], securityRequirements: [],
  })), {
    id: WATCH_SKILL, name: 'События шлюза', description: 'Поток событий: подтверждения человека, сделки, оплата, факты других сторон (передано, доставлено), выплаты. Задача не завершается сама — отмените её, когда события больше не нужны.',
    tags: ['aox', 'events'], examples: [JSON.stringify({ tool: WATCH_SKILL, arguments: { after: 0 } })], inputModes: ['application/json'], outputModes: ['application/json'], securityRequirements: [],
  }];
  return {
    name: 'AOX: агент человека', description: 'Шлюз Agent Open Exchange: поиск у индексаторов, котировки, сделки с магазинами и доставкой, оплата через эскроу. Оплату подтверждает человек. Вызов навыка — сообщение с частью data { tool, arguments }. Подробно: ' + base + '/aox.md',
    supportedInterfaces: [{ url: base + A2A_PATH, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' }],
    provider: undefined, version: '0.0.0', documentationUrl: base + '/aox.md',
    capabilities: { streaming: true, pushNotifications: false, extensions: [] },
    // вызовы — с ключом подключения, который выдаёт человек
    securitySchemes: { aox_key: { scheme: { $case: 'httpAuthSecurityScheme', value: { scheme: 'Bearer', bearerFormat: 'opaque', description: 'Ключ подключения, выданный человеком в его шлюзе' } } } },
    securityRequirements: [{ schemes: { aox_key: { list: [] } } }], defaultInputModes: ['application/json', 'text/plain'], defaultOutputModes: ['application/json', 'text/plain'],
    skills, signatures: [],
  };
}

class GatewayExecutor implements AgentExecutor {
  private cancels = new Map<string, () => void>();
  constructor(private gw: Gateway, private tools: () => Tool[]) {}

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = ctx;
    const msg = (parts: Part[]): Message => ({ messageId: uid(), contextId, taskId, role: Role.ROLE_AGENT, parts, metadata: undefined, extensions: [], referenceTaskIds: [] });
    const status = (state: TaskState, parts: Part[] = []) => bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state, message: parts.length ? msg(parts) : undefined, timestamp: new Date().toISOString() }, metadata: undefined }));
    const artifact = (name: string, value: unknown) => bus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact: { artifactId: uid(), name, description: '', parts: [dataPart(value)], metadata: undefined, extensions: [] }, append: false, lastChunk: true, metadata: undefined }));
    const finish = (state: TaskState, parts: Part[] = []) => { status(state, parts); bus.finished(); };

    const user = ctx.userMessage;
    const call = user.parts.map(p => p.content).find(c => c?.$case === 'data')?.value as { tool?: string; arguments?: Record<string, unknown> } | undefined;
    if (!call?.tool) {
      // свободного текста шлюз не понимает (своего ИИ у него нет) — объясняем, как вызывать навыки
      bus.publish(AgentEvent.message(msg([textPart('Пришлите часть data { "tool": "<навык>", "arguments": { … } }. Навыки — в карточке агента; порядок работы — в /aox.md.'),
        dataPart({ skills: [...this.tools().map(t => t.name), WATCH_SKILL] })])));
      bus.finished();
      return;
    }
    bus.publish(AgentEvent.task({ id: taskId, contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [user], metadata: undefined }));
    status(TaskState.TASK_STATE_WORKING);

    if (call.tool === WATCH_SKILL) {
      let after = Number(call.arguments?.after ?? 0);
      let stopped = false;
      this.cancels.set(taskId, () => { stopped = true; finish(TaskState.TASK_STATE_CANCELED); });
      while (!stopped) {
        const e: GatewayEvent = await this.gw.nextEvent(after);   // ожидание события, не опрос
        if (stopped) break;
        after = e.seq;
        artifact(e.kind, e);
      }
      return;
    }

    const tool = this.tools().find(t => t.name === call.tool);
    if (!tool) { finish(TaskState.TASK_STATE_REJECTED, [textPart(`нет навыка ${call.tool}`)]); return; }
    const args = tool.input.safeParse(call.arguments ?? {});
    if (!args.success) { finish(TaskState.TASK_STATE_REJECTED, [textPart(`неверные аргументы: ${args.error.message}`)]); return; }
    let out: Json;
    try { out = await tool.run(args.data as Record<string, unknown>); }
    catch (e) { finish(TaskState.TASK_STATE_FAILED, [textPart((e as Error).message)]); return; }
    artifact('result', out);

    // действие ждёт подтверждения человека — задача живёт, пока он не решит и действие не выполнится
    const confirmation = (out as { confirmation?: string } | null)?.confirmation;
    if (!confirmation) { finish(TaskState.TASK_STATE_COMPLETED); return; }
    status(TaskState.TASK_STATE_WORKING, [textPart('ждёт подтверждения человека в шлюзе')]);
    let after = this.gw.lastSeq() - 1;
    for (;;) {
      const e = await this.gw.nextEvent(after);
      after = e.seq;
      const d = e.data as { id?: string } | null;
      if (d?.id !== confirmation) continue;
      if (e.kind === 'confirmation.declined') { finish(TaskState.TASK_STATE_REJECTED, [textPart('человек отклонил')]); return; }
      if (e.kind === 'confirmation.confirmed') { status(TaskState.TASK_STATE_WORKING, [textPart('подтверждено человеком, выполняю')]); continue; }
      if (e.kind === 'action.done') { artifact('action', (e.data as { result: Json }).result); finish(TaskState.TASK_STATE_COMPLETED); return; }
      if (e.kind === 'action.failed') { finish(TaskState.TASK_STATE_FAILED, [textPart(String((e.data as { error: string }).error))]); return; }
    }
  }

  async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    const c = this.cancels.get(taskId);
    if (c) { this.cancels.delete(taskId); c(); }
    else bus.finished();
  }
}

export function a2aHandler(gw: Gateway, tools: () => Tool[], base: () => string) {
  let handler: DefaultRequestHandler | null = null;
  let transport: JsonRpcTransportHandler | null = null;
  const ensure = () => {
    if (!handler) {
      handler = new DefaultRequestHandler(agentCard(base(), tools()), new InMemoryTaskStore(), new GatewayExecutor(gw, tools));
      transport = new JsonRpcTransportHandler(handler);
    }
    return { handler, transport: transport! };
  };
  return {
    card: async (): Promise<Response> => new Response(JSON.stringify(agentCard(base(), tools())), { headers: { 'content-type': 'application/json', 'cache-control': 'no-cache' } }),
    rpc: async (req: Request): Promise<Response> => {
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
      const { handler, transport } = ensure();
      let body: Record<string, unknown>;
      try { body = await req.json() as Record<string, unknown>; } catch { return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      const headers = Object.fromEntries(req.headers.entries());
      const context = defaultServerCallContextBuilder({ extensions: [], user: new UnauthenticatedUser(), headers, requestedVersion: req.headers.get(A2A_VERSION_HEADER) ?? undefined });
      try { validateVersion(context.requestedVersion, await handler.getAgentCard(), 'JSONRPC'); }
      catch (e) { return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: JsonRpcTransportHandler.mapToJSONRPCError(e) }); }
      const out = await transport.handle(body, context);
      if (out && typeof (out as AsyncGenerator)[Symbol.asyncIterator] === 'function') {
        const it = out as AsyncGenerator<unknown>;
        const stream = new ReadableStream({
          async pull(ctrl) {
            const { value, done } = await it.next();
            if (done) ctrl.close(); else ctrl.enqueue(new TextEncoder().encode(formatSSEEvent(value)));
          },
          async cancel() { await it.return?.(undefined); },
        });
        return new Response(stream, { headers: SSE_HEADERS });
      }
      return Response.json(out);
    },
  };
}

export { z };
