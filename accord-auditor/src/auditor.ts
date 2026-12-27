// Фреймворк органа аудита (spec 11, ADR 0023): суд, налоговая, центральный банк — у каждого своя доля каждой копии
// закрытой операции. Орган отдаёт долю только по ордеру того, кому доверяет выдавать ордера, только тому, кого ордер
// назвал, и записывает каждое раскрытие в свой журнал — сколько раз и по чьим ордерам открывали, видно всем.
// Орган — организация, поэтому построен на фреймворке узла (accord-node): журнал, паспорт, сервер.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  replyTo, AccordError, verifyWarrant, verifyEnvelope, openAuditShare, seal, recordId, MT_AUDIT_DISCLOSE, MT_AUDIT_TAGKEY, auditTagKey, MT_AUDIT_SHARES, RT_AUDIT_DISCLOSED,
  type Did, type Json, type MessageHandler, type Warrant,
} from 'accord-core';
import { auditCopies } from '../../accord-chain/src/index.ts';
import { Node } from '../../accord-node/src/index.ts';

export interface AuditorConfig {
  /** Кому орган доверяет выдавать ордера (суды юрисдикции). */
  courts: Did[];
}

export class Auditor {
  private constructor(readonly node: Node, private chainUrl: string | null) {}

  static async init(dir: string, config: { name: string; courts?: Did[]; public_url?: string | null }): Promise<Auditor> {
    await Node.init(dir, { public_url: config.public_url ?? null, name: config.name });
    writeFileSync(join(dir, 'auditor.json'), JSON.stringify({ courts: config.courts ?? [] } satisfies AuditorConfig, null, 2) + '\n');
    return Auditor.open(dir);
  }
  static async open(dir: string, o: { chainUrl?: string } = {}): Promise<Auditor> { return new Auditor(await Node.open(dir), o.chainUrl ?? null); }

  get did(): Did { return this.node.did; }
  get keys() { return this.node.keys; }
  config(): AuditorConfig {
    const p = join(this.node.dir, 'auditor.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as AuditorConfig : { courts: [] };
  }
  /** Доверять ордерам этого суда (или перестать). */
  setCourts(courts: Did[]) { writeFileSync(join(this.node.dir, 'auditor.json'), JSON.stringify({ ...this.config(), courts }, null, 2) + '\n'); }
  /** Узел сети, у которого орган берёт копии операций. */
  useChain(url: string) { this.chainUrl = url; }

  /**
   * Раскрыть свою долю по ордеру: ордер верен и не просрочен, выдал суд, которому мы доверяем, просит тот, кого ордер
   * назвал. Доли — по каждой копии из ордера, запечатаны для него. Раскрытие — запись в журнале органа.
   */
  async disclose(from: Did, raw: unknown): Promise<{ shares: { tx: string; share: Json }[]; record: string; tagkey?: Json }> {
    const v = verifyWarrant(raw);
    if (!v.ok) throw new AccordError('forbidden', v.errors.join('; '));
    const w: Warrant = v.warrant;
    if (!this.config().courts.includes(w.issuer)) throw new AccordError('forbidden', 'ордер выдал не тот, чьим ордерам мы доверяем');
    if (from !== w.to) throw new AccordError('forbidden', 'доли отдаются только тому, кого назвал ордер');
    // поиск по человеку: только ключ метки этого человека; кого ищут, в журнал не пишется (журнал виден всем) — только ордер
    if (w.scope.person) {
      const tagkey = await seal({ key: auditTagKey(this.keys, w.scope.person) }, [w.to]) as unknown as Json;
      const record = await this.node.log.append({ type: RT_AUDIT_DISCLOSED, body: { warrant: v.id, issuer: w.issuer, to: w.to, txs: [], search: true, at: new Date().toISOString() } as unknown as Json });
      return { shares: [], record: recordId(record), tagkey };
    }
    if (!this.chainUrl) throw new AccordError('unavailable', 'орган не подключён к сети');
    const copies = await auditCopies(this.chainUrl, { ...(w.scope.escrow ? { escrow: w.scope.escrow } : {}), ...(w.scope.txs ? { txs: w.scope.txs } : {}) });
    if (!copies.length) throw new AccordError('not_found', 'по ордеру нет ни одной операции');
    // доля — в копии той юрисдикции, где мы орган; копии других юрисдикций нам не открыть
    const mine = copies.flatMap(c => { const s = Object.values(c.sealed).find(x => x.shares.some(sh => sh.to === this.did)); return s ? [{ tx: c.tx, s }] : []; });
    if (!mine.length) throw new AccordError('not_found', 'по ордеру нет ни одной операции нашей юрисдикции');
    const shares = await Promise.all(mine.map(async c => ({ tx: c.tx, share: await seal((await openAuditShare(c.s, this.keys)) as unknown as Json, [w.to]) as unknown as Json })));
    const record = await this.node.log.append({ type: RT_AUDIT_DISCLOSED, body: { warrant: v.id, issuer: w.issuer, to: w.to, txs: mine.map(c => c.tx), at: new Date().toISOString() } as unknown as Json });
    return { shares, record: recordId(record) };
  }

  /** Раскрытия, записанные в журнале органа. */
  async disclosures() { return (await this.node.log.list()).filter(r => r.type === RT_AUDIT_DISCLOSED).map(r => r.body as unknown as { warrant: string; issuer: Did; to: Did; txs: string[]; at: string }); }

  handlers(): Record<string, MessageHandler> {
    return {
      // ключ метки — только самому человеку (did из подписи конверта), запечатан для него
      [MT_AUDIT_TAGKEY]: async env => {
        if (!verifyEnvelope(env).ok) throw new AccordError('forbidden', 'конверт не проверен');
        return replyTo(this.keys, env, { type: MT_AUDIT_TAGKEY, body: { sealed: await seal({ key: auditTagKey(this.keys, env.from) }, [env.from]) } as unknown as Json });
      },
      [MT_AUDIT_DISCLOSE]: async env => {
        // набор ключей запросившего нужен, чтобы запечатать доли для него: он — в подписи конверта
        if (!verifyEnvelope(env).ok) throw new AccordError('forbidden', 'конверт не проверен');
        return replyTo(this.keys, env, { type: MT_AUDIT_SHARES, body: (await this.disclose(env.from, (env.body as { warrant?: unknown } | null)?.warrant)) as unknown as Json });
      },
    };
  }
}
