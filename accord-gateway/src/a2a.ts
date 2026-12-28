// A2A endpoint (specification v1.0, @a2a-js/sdk): the agent card at /.well-known/agent-card.json, JSON-RPC on /a2a.
// Skills = the same gateway tools. A call is a message with a data part: { tool, arguments }.
// Task changes (the person's confirmation, deal, payment, events) are streamed (SSE), without polling.
import {
  DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, AgentEvent, defaultServerCallContextBuilder, validateVersion,
  type AgentExecutor, type ExecutionEventBus, type RequestContext, type TaskStore,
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
 * Binding of AP2 to A2A (spec 14 §A2A): the extension URI and the data part keys are as in the AP2 v0.2.0 reference implementation
 * (code/samples: a2a_extension_utils.EXTENSION_URI, constants.*_KEY). AP2 has no normative page for the v0.2 binding.
 */
export const AP2_A2A_EXTENSION_URI = 'https://github.com/google-agentic-commerce/ap2/v1';
export const AP2_CHECKOUT_MANDATE_KEY = 'ap2.mandates.CheckoutMandateSdJwt';
export const AP2_PAYMENT_MANDATE_KEY = 'ap2.mandates.PaymentMandateSdJwt';
export const AP2_PAYMENT_RECEIPT_KEY = 'ap2.PaymentReceipt';
export const AP2_CHECKOUT_RECEIPT_KEY = 'ap2.CheckoutReceipt';
/** The gateway's own field: the payment number. Without it the gateway finds the payment by the nonce of the closed mandate. */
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
    id: WATCH_SKILL, name: 'Gateway events', description: 'A stream of events: the person\'s decisions, deals, payment, facts from other parties, payouts. The task does not finish by itself — cancel it when you no longer need the events.',
    tags: ['accord', 'events'], examples: [JSON.stringify({ tool: WATCH_SKILL, arguments: { after: 0 } })], inputModes: ['application/json'], outputModes: ['application/json'], securityRequirements: [],
  }];
  return {
    name: 'Accord: a person\'s agent', description: 'A person\'s gateway: search through indexers, quotes, agreements with organisations, payment through escrow, documents. Only the person moves money. To call a skill, send a message with a data part { tool, arguments }. Details: ' + base + '/accord.md',
    supportedInterfaces: [{ url: base + A2A_PATH, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' }],
    provider: undefined, version: '0.0.0', documentationUrl: base + '/accord.md',
    capabilities: { streaming: true, pushNotifications: false, extensions: tools.some(t => t.name === 'ap2_pay') ? [{
      uri: AP2_A2A_EXTENSION_URI, required: false, params: undefined,
      description: `AP2: payment by mandates without the person. Data parts: ${AP2_CHECKOUT_MANDATE_KEY} and ${AP2_PAYMENT_MANDATE_KEY} — chains "open mandate ~~ the agent's closed mandate" (as in ap2_pay); the answer is the artifacts ${AP2_CHECKOUT_RECEIPT_KEY} and ${AP2_PAYMENT_RECEIPT_KEY} (the gateway's JWTs). Request the extension with the A2A-Extensions header.`,
    }] : [] },
    // calls need a connection key, which the person issues
    securitySchemes: { accord_key: { scheme: { $case: 'httpAuthSecurityScheme', value: { scheme: 'Bearer', bearerFormat: 'opaque', description: 'Connection key issued by the person in their gateway' } } } },
    securityRequirements: [{ schemes: { accord_key: { list: [] } } }], defaultInputModes: ['application/json', 'text/plain'], defaultOutputModes: ['application/json', 'text/plain'],
    skills, signatures: [],
  };
}

/** Tasks remembered for one AI connection; the oldest are forgotten. */
const MAX_TASKS = 200;
/** Event streams open at the same time. */
const MAX_WATCHES = 100;
/** Tasks by owner: one AI connection sees neither the tasks of another nor their results. */
class Tasks implements TaskStore {
  private own = new Map<string, { store: InMemoryTaskStore; ids: Set<string> }>();
  private of(c: { user?: { userName: string } }) {
    const k = c.user?.userName ?? '';
    let x = this.own.get(k);
    if (!x) this.own.set(k, x = { store: new InMemoryTaskStore(), ids: new Set() });
    return x;
  }
  async save(...[task, c]: Parameters<TaskStore['save']>) {
    const x = this.of(c);
    x.ids.add(task.id);
    if (x.ids.size > MAX_TASKS) {
      // the library's store cannot delete: start a new one with the latest half
      const keep = [...x.ids].slice(-MAX_TASKS / 2), store = new InMemoryTaskStore();
      for (const id of keep) { const t = await x.store.load(id, c); if (t) await store.save(t, c); }
      x.store = store; x.ids = new Set(keep);
    }
    await x.store.save(task, c);
  }
  load(...[id, c]: Parameters<TaskStore['load']>) { return this.of(c).store.load(id, c); }
  list(...[p, c]: Parameters<TaskStore['list']>) { return this.of(c).store.list(p, c); }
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
    // AP2 over A2A: mandates as data parts with AP2 keys — the same payment as ap2_pay (spec 14 §A2A)
    const data = user.parts.map(p => p.content).filter(c => c?.$case === 'data').map(c => c!.value as Record<string, unknown>).filter(v => v && typeof v === 'object');
    const pick = (k: string) => data.find(v => k in v)?.[k];
    const ckm = pick(AP2_CHECKOUT_MANDATE_KEY), pmm = pick(AP2_PAYMENT_MANDATE_KEY);
    if (ckm !== undefined || pmm !== undefined) { await this.ap2(ctx, bus, user, ckm, pmm, pick(ACCORD_CONFIRMATION_KEY)); return; }
    const call = user.parts.map(p => p.content).find(c => c?.$case === 'data')?.value as { tool?: string; arguments?: Record<string, unknown> } | undefined;
    if (!call?.tool) {
      // the gateway does not understand free text (it has no AI of its own) — explain how to call the skills
      bus.publish(AgentEvent.message(msg([textPart('Send a data part { "tool": "<skill>", "arguments": { … } }. The skills are in the agent card; how to work is in /accord.md.'),
        dataPart({ skills: [...this.tools().map(t => t.name), WATCH_SKILL] })])));
      bus.finished();
      return;
    }
    bus.publish(AgentEvent.task({ id: taskId, contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [user], metadata: undefined }));
    status(TaskState.TASK_STATE_WORKING);

    if (call.tool === WATCH_SKILL) {
      if (this.cancels.size >= MAX_WATCHES) { finish(TaskState.TASK_STATE_REJECTED, [textPart('too many event streams are open — cancel those you no longer need')]); return; }
      let after = Number(call.arguments?.after ?? 0);
      let stopped = false;
      this.cancels.set(taskId, () => { stopped = true; finish(TaskState.TASK_STATE_CANCELED); });
      while (!stopped) {
        const e: GatewayEvent = await this.gw.nextEvent(after, this.gw.client());   // waiting for an event, not polling
        if (stopped) break;
        after = e.seq;
        artifact(e.kind, e);
      }
      return;
    }

    const tool = this.tools().find(t => t.name === call.tool);
    if (!tool) { finish(TaskState.TASK_STATE_REJECTED, [textPart(`no skill ${call.tool}`)]); return; }
    const args = tool.input.safeParse(call.arguments ?? {});
    if (!args.success) { finish(TaskState.TASK_STATE_REJECTED, [textPart(`invalid arguments: ${args.error.message}`)]); return; }
    let out: Json;
    try { out = await tool.run(args.data as Record<string, unknown>); }
    catch (e) { finish(TaskState.TASK_STATE_FAILED, [textPart((e as Error).message)]); return; }
    artifact('result', out);

    // the action is waiting for the person's confirmation — the task lives until they decide and the action is done
    const confirmation = (out as { confirmation?: string } | null)?.confirmation;
    if (!confirmation) { finish(TaskState.TASK_STATE_COMPLETED); return; }
    status(TaskState.TASK_STATE_WORKING, [textPart('waiting for the person\'s confirmation in the gateway')]);
    let after = this.gw.lastSeq() - 1;
    for (;;) {
      const e = await this.gw.nextEvent(after, this.gw.client());
      after = e.seq;
      const d = e.data as { id?: string } | null;
      if (d?.id !== confirmation) continue;
      if (e.kind === 'confirmation.declined') { finish(TaskState.TASK_STATE_REJECTED, [textPart('declined by the person')]); return; }
      if (e.kind === 'confirmation.expired') { finish(TaskState.TASK_STATE_REJECTED, [textPart('the person did not answer in time')]); return; }
      if (e.kind === 'confirmation.confirmed') { status(TaskState.TASK_STATE_WORKING, [textPart('confirmed by the person, in progress')]); continue; }
      if (e.kind === 'action.done') { artifact('action', (e.data as { result: Json }).result); finish(TaskState.TASK_STATE_COMPLETED); return; }
      if (e.kind === 'action.failed') { finish(TaskState.TASK_STATE_FAILED, [textPart(String((e.data as { error: string }).error))]); return; }
    }
  }

  /** AP2 payment over A2A: the checks are in ap2_pay; the checkout receipt is immediate, the payment receipt comes on the event, without polling. */
  private async ap2(ctx: RequestContext, bus: ExecutionEventBus, user: Message, ckm: unknown, pmm: unknown, conf: unknown): Promise<void> {
    const { taskId, contextId } = ctx;
    const msg = (parts: Part[]): Message => ({ messageId: uid(), contextId, taskId, role: Role.ROLE_AGENT, parts, metadata: undefined, extensions: [], referenceTaskIds: [] });
    const status = (state: TaskState, parts: Part[] = []) => bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: { state, message: parts.length ? msg(parts) : undefined, timestamp: new Date().toISOString() }, metadata: undefined }));
    const artifact = (value: unknown) => bus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact: { artifactId: uid(), name: 'ap2', description: '', parts: [dataPart(value)], metadata: undefined, extensions: [] }, append: false, lastChunk: true, metadata: undefined }));
    const finish = (state: TaskState, parts: Part[] = []) => { status(state, parts); bus.finished(); };
    const pay = this.tools().find(t => t.name === 'ap2_pay');
    if (!pay) { bus.publish(AgentEvent.message(msg([textPart('AP2 is not enabled in this gateway')]))); bus.finished(); return; }
    // as in the AP2 reference: without the extension being requested (the A2A-Extensions header) we do not accept a payment
    if (!ctx.context.requestedExtensions?.includes(AP2_A2A_EXTENSION_URI)) {
      bus.publish(AgentEvent.message(msg([textPart(`the AP2 extension was not requested: header A2A-Extensions: ${AP2_A2A_EXTENSION_URI}`)]))); bus.finished(); return;
    }
    ctx.context.addActivatedExtension(AP2_A2A_EXTENSION_URI);
    bus.publish(AgentEvent.task({ id: taskId, contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [user], metadata: undefined }));
    status(TaskState.TASK_STATE_WORKING);
    if (typeof ckm !== 'string' || typeof pmm !== 'string') { finish(TaskState.TASK_STATE_REJECTED, [textPart(`both parts are required: ${AP2_CHECKOUT_MANDATE_KEY} and ${AP2_PAYMENT_MANDATE_KEY} (SD-JWT strings)`)]); return; }
    const confirmation = typeof conf === 'string' ? conf : this.gw.ap2.confirmationFor(ckm) ?? '';
    const after = this.gw.lastSeq();
    let out: Record<string, unknown>;
    try { out = await pay.run({ confirmation, checkout_mandate: ckm, payment_mandate: pmm }) as Record<string, unknown>; }
    catch (e) { finish(TaskState.TASK_STATE_FAILED, [textPart((e as Error).message)]); return; }
    if (out.status !== 'accepted') {
      // a refusal is receipts with an error (14, rule 6): with them the agent can present another mandate
      artifact({ [AP2_CHECKOUT_RECEIPT_KEY]: out.checkout_receipt, [AP2_PAYMENT_RECEIPT_KEY]: out.payment_receipt });
      finish(TaskState.TASK_STATE_REJECTED, [textPart(`${String(out.error)}: ${String(out.error_description)}`)]);
      return;
    }
    artifact({ [AP2_CHECKOUT_RECEIPT_KEY]: out.checkout_receipt });
    status(TaskState.TASK_STATE_WORKING, [textPart('the payment is in progress')]);
    for (let seq = after; ;) {
      const e = await this.gw.nextEvent(seq, this.gw.client());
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
      handler = new DefaultRequestHandler(agentCard(base(), tools()), new Tasks(), new GatewayExecutor(gw, tools));
      transport = new JsonRpcTransportHandler(handler);
    }
    return { handler, transport: transport! };
  };
  return {
    card: async (): Promise<Response> => new Response(JSON.stringify(agentCard(base(), tools())), { headers: { 'content-type': 'application/json', 'cache-control': 'no-cache' } }),
    /** client — the AI connection the call comes from. */
    rpc: async (req: Request, client: string): Promise<Response> => {
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
      const { handler, transport } = ensure();
      let body: Record<string, unknown>;
      try { body = await req.json() as Record<string, unknown>; } catch { return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      const headers = Object.fromEntries(req.headers.entries());
      // extensions requested by the client — the A2A-Extensions header (a comma-separated list of URIs)
      const requested = (req.headers.get('A2A-Extensions') ?? '').split(',').map(s => s.trim()).filter(Boolean);
      const context = defaultServerCallContextBuilder({ extensions: requested, user: { isAuthenticated: true, userName: client }, headers, requestedVersion: req.headers.get(A2A_VERSION_HEADER) ?? undefined });
      try { validateVersion(context.requestedVersion, await handler.getAgentCard(), 'JSONRPC'); }
      catch (e) { return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: JsonRpcTransportHandler.mapToJSONRPCError(e) }); }
      const out = await gw.asClient(client, () => transport.handle(body, context));
      // the accepted extension goes in the A2A-Extensions response header (the stream starts before the executor marks it)
      const ext: Record<string, string> = requested.includes(AP2_A2A_EXTENSION_URI) && tools().some(t => t.name === 'ap2_pay') ? { 'A2A-Extensions': AP2_A2A_EXTENSION_URI } : {};
      if (out && typeof (out as AsyncGenerator)[Symbol.asyncIterator] === 'function') {
        const it = out as AsyncGenerator<unknown>;
        const stream = new ReadableStream({
          async pull(ctrl) {
            const { value, done } = await gw.asClient(client, () => it.next());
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
