// Пример экстренной службы для сферы «связь» (ADR 0075 п. 9): принимает вызов через любого оператора участка — без
// договора и платы. Проверяет подпись звонящего и отметку соты оператора: место вызова служба знает от сети.
import { AccordError, verifyEnvelope, replyTo, type Did, type Json, type MessageHandler } from 'accord-core';
import type { Node } from '../../src/node.ts';
import { EMERGENCY_CALL, cellOk, type CellNote } from './profile.ts';

export interface EmergencyCall { id: string; caller: Did; text: string; area: string; operator: Did; at: string }

export class EmergencyDesk {
  readonly calls: EmergencyCall[] = [];
  private readonly sinks = new Set<(c: EmergencyCall) => void>();
  constructor(readonly node: Node) {}
  get did() { return this.node.did; }
  /** Подписаться на вызовы: событие, не опрос. */
  onCall(f: (c: EmergencyCall) => void) { this.sinks.add(f); return () => { this.sinks.delete(f); }; }

  handlers(): Record<string, MessageHandler> {
    return {
      [EMERGENCY_CALL]: async env => {
        const b = (env.body ?? {}) as { call?: unknown; cell?: CellNote & { sig: string } };
        const v = verifyEnvelope(b.call, { self: this.did });
        if (!v.ok) throw new AccordError('bad_request', `вызов: ${v.errors.join('; ')}`);
        const call = v.envelope, cell = b.cell;
        if (!cell || cell.operator !== env.from || cell.caller !== call.from || cell.call !== call.id || !cellOk(cell)) throw new AccordError('forbidden', 'нет отметки соты оператора');
        const c: EmergencyCall = { id: call.id, caller: call.from, text: String((call.body as { text?: unknown } | null)?.text ?? ''), area: cell.area, operator: cell.operator, at: cell.at };
        this.calls.push(c);
        for (const f of this.sinks) f(c);
        return replyTo(this.node.keys, env, { type: 'emergency.accepted', body: { call: call.id, area: cell.area } as unknown as Json });
      },
    };
  }
}
