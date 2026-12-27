// Устройство человека — Trusted Surface AP2 в модели User Credential (spec 14 §Мандаты от удостоверения человека,
// ADR 0069). Держит свой гибридный ключ и удостоверение человека от верификатора. Мандат подписывает только оно —
// после согласия человека на своём экране: KB-SD-JWT поверх удостоверения (draft-gco-oauth-delegate-sd-jwt §7.1,
// запрос в духе OpenID4VP с transaction_data типа delegate). Шлюз мандатов от имени человека больше не подписывает.
import { generateKeyPair, signHybridJws, sha256b64u, b64uJson, fromB64u, subscribeStream, createEnvelope, request, HttpChannel,
  type KeyPair, type Did, type Json, type Envelope, type StreamSubscription } from 'accord-core';

/** Сообщения устройства и шлюза (по постоянному соединению, без опроса). */
export const MT_SURFACE_WATCH = 'ap2.surface.watch';
export const MT_SURFACE_REQUEST = 'ap2.surface.request';
export const MT_SURFACE_ANSWER = 'ap2.surface.answer';
export const MT_SURFACE_ANSWERED = 'ap2.surface.answered';

/** Запрос шлюза на делегирование: подмножество OpenID4VP Authorization Request. */
export interface DelegationRequest {
  id: string;
  response_type: 'vp_token';
  client_id: Did;
  nonce: string;
  dcql_query: { credentials: { id: string; format: 'dc+sd-jwt'; meta: { vct_values: string[] } }[] };
  /** base64url JSON: { type: 'delegate', format, credential_ids, transaction_data_hashes_alg, delegate_payload } */
  transaction_data: string[];
  /** Для экрана человека: что разрешается, словами. */
  title: string;
  summary: string[];
}

export interface DelegateData {
  type: 'delegate'; format: 'dSD-JWT' | 'dSD-JWT+KB'; credential_ids: string[]; transaction_data_hashes_alg: string[];
  delegate_payload: Record<string, unknown>[];
}

const td = new TextDecoder();
export const decodeTransactionData = (s: string): DelegateData => JSON.parse(td.decode(fromB64u(s))) as DelegateData;

export class TrustedSurface {
  constructor(readonly keys: KeyPair, public credential: string | null = null) {}
  static create(): TrustedSurface { return new TrustedSurface(generateKeyPair()); }
  get did(): Did { return this.keys.did; }

  /** Что показать человеку: заголовок, ограничения словами и сами мандаты. */
  describe(req: DelegationRequest): { title: string; summary: string[]; mandates: Record<string, unknown>[] } {
    return { title: req.title, summary: req.summary, mandates: req.transaction_data.flatMap(t => decodeTransactionData(t).delegate_payload) };
  }

  /**
   * Человек согласился: подписать мандаты. Ответ — vp_token: удостоверение ~~ KB-SD-JWT устройства с отпечатками всех
   * мандатов и их раскрытиями. KB-SD-JWT привязан к удостоверению (sd_hash), к шлюзу (aud), к запросу (nonce) и к
   * transaction_data (её хеш).
   */
  approve(req: DelegationRequest): string {
    if (!this.credential) throw new Error('у устройства нет удостоверения человека');
    if (req.transaction_data.length !== 1) throw new Error('ожидается одна transaction_data типа delegate');
    const t = req.transaction_data[0]!, data = decodeTransactionData(t);
    if (data.type !== 'delegate' || !Array.isArray(data.delegate_payload) || !data.delegate_payload.length) throw new Error('transaction_data — не delegate');
    const disclosures = data.delegate_payload.map(m => b64uJson([b64uJson(Array.from(crypto.getRandomValues(new Uint8Array(12)))), m]));
    const kb = signHybridJws(this.keys, { typ: data.format === 'dSD-JWT+KB' ? 'kb+sd-jwt+kb' : 'kb+sd-jwt' }, {
      iat: Math.floor(Date.now() / 1000), aud: req.client_id, nonce: req.nonce, sd_hash: sha256b64u(this.credential),
      transaction_data_hashes: [sha256b64u(t)], transaction_data_hashes_alg: 'sha-256', _sd_alg: 'sha-256',
      delegate_payload: disclosures.map(d => ({ '...': sha256b64u(d) })),
    });
    return `${this.credential}~${kb}~${disclosures.join('~')}~`;
  }

  /**
   * Подключиться к шлюзу: запросы приходят сами по постоянному соединению; consent — решение человека на экране
   * устройства. ready — шлюз принял подписку; close — отключиться.
   */
  connect(gatewayUrl: string, gateway: Did, consent: (req: DelegationRequest, shown: ReturnType<TrustedSurface['describe']>) => boolean | Promise<boolean>): StreamSubscription {
    const sub = subscribeStream(gatewayUrl, this.keys, gateway, MT_SURFACE_WATCH, {}, {
      onEvent: (env: Envelope) => {
        if (env.type !== MT_SURFACE_REQUEST) return;
        const req = env.body as unknown as DelegationRequest;
        void (async () => {
          const yes = await consent(req, this.describe(req));
          const body: Record<string, Json> = yes ? { id: req.id, vp_token: this.approve(req) } : { id: req.id, decline: true };
          await request(new HttpChannel(gatewayUrl), this.keys, createEnvelope(this.keys, { to: gateway, type: MT_SURFACE_ANSWER, body }), MT_SURFACE_ANSWERED);
        })().catch(() => {});
      },
    });
    return sub;
  }
}
