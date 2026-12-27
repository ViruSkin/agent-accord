// Вход A2A (спецификация v1.0, @a2a-js/sdk): карточка агента /.well-known/agent-card.json, JSON-RPC на /a2a.
// Навыки = те же инструменты шлюза. Вызов — сообщение с частью data: { tool, arguments }.
// Изменения задач (подтверждение человека, сделка, оплата, события) идут потоком (SSE), без опроса.
import {
  DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, AgentEvent, defaultServerCallContextBuilder, validateVersion, UnauthenticatedUser,
  type AgentExecutor, type ExecutionEventBus, type RequestContext,
} from '@a2a-js/sdk/server';
import { TaskState, Role, SSE_HEADERS, formatSSEEvent, A2A_VERSION_HEADER, type AgentCard, type Part, type Message } from '@a2a-js/sdk';
import { z } from 'zod';
import type { Json } from 'accord-core';
import type { Gateway, GatewayEvent } from './gateway.ts';
import type { Tool } from './tools.ts';

export const AGENT_CARD_PATH = '/.well-known/agent-card.json';
export const A2A_PATH = '/a2a';
export const WATCH_SKILL = 'accord_watch';
/**
 * Привязка AP2 к A2A (spec 14 §A2A): URI расширения и ключи частей data — как в эталонной реализации AP2 v0.2.0
 * (code/samples: a2a_extension_utils.EXTENSION_URI, constants.*_KEY). Нормативной страницы привязки для v0.2 у AP2 нет.
 */
export const AP2_A2A_EXTENSION_URI = 'https://github.com/google-agentic-commerce/ap2/v1';
export const AP2_CHECKOUT_MANDATE_KEY = 'ap2.mandates.CheckoutMandateSdJwt';
export const AP2_PAYMENT_MANDATE_KEY = 'ap2.mandates.PaymentMandateSdJwt';
export const AP2_PAYMENT_RECEIPT_KEY = 'ap2.PaymentReceipt';
export const AP2_CHECKOUT_RECEIPT_KEY = 'ap2.CheckoutReceipt';
/** Своё поле шлюза: номер оплаты. Без него шлюз находит оплату по nonce закрытого мандата. */
export const ACCORD_CONFIRMATION_KEY = 'accord.confirmation';

const dataPart = (value: unknown): Part => ({ content: { $case: 'data', value }, metadata: undefined, filename: '', mediaType: 'application/json' });
const textPart = (value: string): Part => ({ content: { $case: 'text', value }, metadata: undefined, filename: '', mediaType: 'text/plain' });
const uid = () => crypto.randomUUID();

export function agentCard(base: string, tools: Tool[]): AgentCard {
  const skills = [...tools.map(t => ({
    id: t.name, name: t.title, description: t.description, tags: ['accord'],
    examples: [JSON.stringify({ tool: t.name, arguments: Object.fromEntries(Object.keys(t.input.shape).map(k => [k, '…'])) })],
    inputModes: ['application/json'], outputModes: ['application/json'], securityRequirements: [],
  })), {
    id: WATCH_SKILL, name: 'События шлюза', description: 'Поток событий: решения человека, сделки, оплата, факты других сторон, выплаты. Задача не завершается сама — отмените её, когда события больше не нужны.',
    tags: ['accord', 'events'], examples: [JSON.stringify({ tool: WATCH_SKILL, arguments: { after: 0 } })], inputModes: ['application/json'], outputModes: ['application/json'], securityRequirements: [],
  }];
  return {
    name: 'Accord: агент человека', description: 'Шлюз человека: поиск у индексаторов, котировки, соглашения с организациями, оплата через эскроу, документы. Деньги двигает только человек. Вызов навыка — сообщение с частью data { tool, arguments }. Подробно: ' + base + '/accord.md',
    supportedInterfaces: [{ url: base + A2A_PATH, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' }],
    provider: undefined, version: '0.0.0', documentationUrl: base + '/accord.md',
    capabilities: { streaming: true, pushNotifications: false, extensions: tools.some(t => t.name === 'ap2_pay') ? [{
      uri: AP2_A2A_EXTENSION_URI, required: false, params: undefined,
      description: `AP2: оплата по мандатам без человека. Части data: ${AP2_CHECKOUT_MANDATE_KEY} и ${AP2_PAYMENT_MANDATE_KEY} — цепочки «открытый мандат ~~ закрытый мандат агента» (как в ap2_pay); ответ — артефакты ${AP2_CHECKOUT_RECEIPT_KEY} и ${AP2_PAYMENT_RECEIPT_KEY} (JWT шлюза). Расширение запрашивается заголовком A2A-Extensions.`,
    }] : [] },
    // вызовы — с ключом подключения, который выдаёт человек
    securitySchemes: { accord_key: { scheme: { $case: 'httpAuthSecurityScheme', value: { scheme: 'Bearer', bearerFormat: 'opaque', description: 'Ключ подключения, выданный человеком в его шлюзе' } } } },
    securityRequirements: [{ schemes: { accord_key: { list: [] } } }], defaultInputModes: ['application/json', 'text/plain'], defaultOutputModes: ['application/json', 'text/plain'],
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
    // AP2 по A2A: мандаты частями data с ключами AP2 — та же оплата, что ap2_pay (spec 14 §A2A)
    const data = user.parts.map(p => p.content).filter(c => c?.$case === 'data').map(c => c!.value as Record<string, unknown>).filter(v => v && typeof v === 'object');
    const pick = (k: string) => data.find(v => k in v)?.[k];
    const ckm = pick(AP2_CHECKOUT_MANDATE_KEY), pmm = pick(AP2_PAYMENT_MANDATE_KEY);
    if (ckm !== undefined || pmm !== undefined) { await this.ap2(ctx, bus, user, ckm, pmm, pick(ACCORD_CONFIRMATION_KEY)); return; }
    const call = user.parts.map(p => p.content).find(c => c?.$case === 'data')?.value as { tool?: string; arguments?: Record<string, unknown> } | undefined;
    if (!call?.tool) {
      // свободного текста шлюз не понимает (своего ИИ у него нет) — объясняем, как вызывать навыки
      bus.publish(AgentEvent.message(msg([textPart('Пришлите часть data { "tool": "<навык>", "arguments": { … } }. Навыки — в карточке агента; порядок работы — в /accord.md.'),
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

  /** Оплата AP2 по A2A: проверка — в ap2_pay; квитанция заказа сразу, квитанция оплаты — по событию, без опроса. */
  private async ap2(ctx: RequestContext, bus: ExecutionEventBus, user: Message, ckm: unknown, pmm: unknown, conf: unknown): Promise<void> {
    const { taskId, contextId } = ctx;
    const msg = (parts: Part[]): Message => ({ messageId: uid(), contextId, taskId, role: Role.ROLE_AGENT, parts, metadata: undefined, extensions: [], referenceTaskIds: [] });
    const status = (state: TaskState, parts: Part[] = []) => bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state, message: parts.length ? msg(parts) : undefined, timestamp: new Date().toISOString() }, metadata: undefined }));
    const artifact = (value: unknown) => bus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact: { artifactId: uid(), name: 'ap2', description: '', parts: [dataPart(value)], metadata: undefined, extensions: [] }, append: false, lastChunk: true, metadata: undefined }));
    const finish = (state: TaskState, parts: Part[] = []) => { status(state, parts); bus.finished(); };
    const pay = this.tools().find(t => t.name === 'ap2_pay');
    if (!pay) { bus.publish(AgentEvent.message(msg([textPart('AP2 в этом шлюзе не включён')]))); bus.finished(); return; }
    // как в эталоне AP2: без запроса расширения (заголовок A2A-Extensions) оплату не принимаем
    if (!ctx.context.requestedExtensions?.includes(AP2_A2A_EXTENSION_URI)) {
      bus.publish(AgentEvent.message(msg([textPart(`расширение AP2 не запрошено: заголовок A2A-Extensions: ${AP2_A2A_EXTENSION_URI}`)]))); bus.finished(); return;
    }
    ctx.context.addActivatedExtension(AP2_A2A_EXTENSION_URI);
    bus.publish(AgentEvent.task({ id: taskId, contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [user], metadata: undefined }));
    status(TaskState.TASK_STATE_WORKING);
    if (typeof ckm !== 'string' || typeof pmm !== 'string') { finish(TaskState.TASK_STATE_REJECTED, [textPart(`нужны обе части: ${AP2_CHECKOUT_MANDATE_KEY} и ${AP2_PAYMENT_MANDATE_KEY} (строки SD-JWT)`)]); return; }
    const confirmation = typeof conf === 'string' ? conf : this.gw.ap2.confirmationFor(ckm) ?? '';
    const after = this.gw.lastSeq();
    let out: Record<string, unknown>;
    try { out = await pay.run({ confirmation, checkout_mandate: ckm, payment_mandate: pmm }) as Record<string, unknown>; }
    catch (e) { finish(TaskState.TASK_STATE_FAILED, [textPart((e as Error).message)]); return; }
    if (out.status !== 'accepted') {
      // отказ — квитанциями с ошибкой (14, правило 6): с ними агент может предъявить другой мандат
      artifact({ [AP2_CHECKOUT_RECEIPT_KEY]: out.checkout_receipt, [AP2_PAYMENT_RECEIPT_KEY]: out.payment_receipt });
      finish(TaskState.TASK_STATE_REJECTED, [textPart(`${String(out.error)}: ${String(out.error_description)}`)]);
      return;
    }
    artifact({ [AP2_CHECKOUT_RECEIPT_KEY]: out.checkout_receipt });
    status(TaskState.TASK_STATE_WORKING, [textPart('оплата выполняется')]);
    for (let seq = after; ;) {
      const e = await this.gw.nextEvent(seq);
      seq = e.seq;
      const d = e.data as { confirmation?: string; status?: string; receipt?: string } | null;
      if (e.kind !== 'ap2.payment_receipt' || d?.confirmation !== confirmation) continue;
      artifact({ [AP2_PAYMENT_RECEIPT_KEY]: d.receipt });
      finish(d.status === 'Success' ? TaskState.TASK_STATE_COMPLETED : TaskState.TASK_STATE_FAILED);
      return;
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
      // запрошенные клиентом расширения — заголовок A2A-Extensions (список URI через запятую)
      const requested = (req.headers.get('A2A-Extensions') ?? '').split(',').map(s => s.trim()).filter(Boolean);
      const context = defaultServerCallContextBuilder({ extensions: requested, user: new UnauthenticatedUser(), headers, requestedVersion: req.headers.get(A2A_VERSION_HEADER) ?? undefined });
      try { validateVersion(context.requestedVersion, await handler.getAgentCard(), 'JSONRPC'); }
      catch (e) { return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: JsonRpcTransportHandler.mapToJSONRPCError(e) }); }
      const out = await transport.handle(body, context);
      // принятое расширение — в ответном A2A-Extensions (поток начинается раньше, чем исполнитель его отметит)
      const ext: Record<string, string> = requested.includes(AP2_A2A_EXTENSION_URI) && tools().some(t => t.name === 'ap2_pay') ? { 'A2A-Extensions': AP2_A2A_EXTENSION_URI } : {};
      if (out && typeof (out as AsyncGenerator)[Symbol.asyncIterator] === 'function') {
        const it = out as AsyncGenerator<unknown>;
        const stream = new ReadableStream({
          async pull(ctrl) {
            const { value, done } = await it.next();
            if (done) ctrl.close(); else ctrl.enqueue(new TextEncoder().encode(formatSSEEvent(value)));
          },
          async cancel() { await it.return?.(undefined); },
        });
        return new Response(stream, { headers: { ...SSE_HEADERS, ...ext } });
      }
      return Response.json(out, { headers: ext });
    },
  };
}

export { z };
