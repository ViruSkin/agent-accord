// The person's device is an AP2 Trusted Surface in the User Credential model (spec 14 §Mandates from a user credential,
// ADR 0069). It holds its own hybrid key and the user credential from the verifier. Only the device signs a mandate,
// after the person agrees on its screen: a KB-SD-JWT on top of the credential (draft-gco-oauth-delegate-sd-jwt §7.1,
// an OpenID4VP-style request with transaction_data of type delegate). The gateway no longer signs mandates in the person's name.
import { generateKeyPair, signHybridJws, sha256b64u, b64uJson, fromB64u, subscribeStream, createEnvelope, request, HttpChannel,
  type KeyPair, type Did, type Json, type Envelope, type StreamSubscription } from 'accord-core';

/** Messages between the device and the gateway (over a persistent connection, without polling). */
export const MT_SURFACE_WATCH = 'ap2.surface.watch';
export const MT_SURFACE_REQUEST = 'ap2.surface.request';
export const MT_SURFACE_ANSWER = 'ap2.surface.answer';
export const MT_SURFACE_ANSWERED = 'ap2.surface.answered';

/** The gateway's delegation request: a subset of the OpenID4VP Authorization Request. */
export interface DelegationRequest {
  id: string;
  response_type: 'vp_token';
  client_id: Did;
  nonce: string;
  dcql_query: { credentials: { id: string; format: 'dc+sd-jwt'; meta: { vct_values: string[] } }[] };
  /** base64url JSON: { type: 'delegate', format, credential_ids, transaction_data_hashes_alg, delegate_payload } */
  transaction_data: string[];
  /** For the person's screen: what is being allowed, in words. */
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

  /** What to show the person: the title, the constraints in words and the mandates themselves. */
  describe(req: DelegationRequest): { title: string; summary: string[]; mandates: Record<string, unknown>[] } {
    return { title: req.title, summary: req.summary, mandates: req.transaction_data.flatMap(t => decodeTransactionData(t).delegate_payload) };
  }

  /**
   * The person agreed: sign the mandates. The answer is a vp_token: the credential ~~ the device's KB-SD-JWT with the digests of all
   * mandates and their disclosures. The KB-SD-JWT is bound to the credential (sd_hash), to the gateway (aud), to the request (nonce) and to
   * transaction_data (its hash).
   */
  approve(req: DelegationRequest): string {
    if (!this.credential) throw new Error('the device has no user credential');
    if (req.transaction_data.length !== 1) throw new Error('exactly one transaction_data of type delegate is expected');
    const t = req.transaction_data[0]!, data = decodeTransactionData(t);
    if (data.type !== 'delegate' || !Array.isArray(data.delegate_payload) || !data.delegate_payload.length) throw new Error('transaction_data is not of type delegate');
    const disclosures = data.delegate_payload.map(m => b64uJson([b64uJson(Array.from(crypto.getRandomValues(new Uint8Array(12)))), m]));
    const kb = signHybridJws(this.keys, { typ: data.format === 'dSD-JWT+KB' ? 'kb+sd-jwt+kb' : 'kb+sd-jwt' }, {
      iat: Math.floor(Date.now() / 1000), aud: req.client_id, nonce: req.nonce, sd_hash: sha256b64u(this.credential),
      transaction_data_hashes: [sha256b64u(t)], transaction_data_hashes_alg: 'sha-256', _sd_alg: 'sha-256',
      delegate_payload: disclosures.map(d => ({ '...': sha256b64u(d) })),
    });
    return `${this.credential}~${kb}~${disclosures.join('~')}~`;
  }

  /**
   * Connect to the gateway: requests arrive by themselves over a persistent connection; consent is the person's decision on the
   * device's screen. ready — the gateway accepted the subscription; close — disconnect.
   */
  connect(gatewayUrl: string, gateway: Did, consent: (req: DelegationRequest, shown: ReturnType<TrustedSurface['describe']>) => boolean | Promise<boolean>): StreamSubscription {
    // after a break the gateway sends the pending requests again: the person is asked once
    const asked = new Set<string>();
    const sub = subscribeStream(gatewayUrl, this.keys, gateway, MT_SURFACE_WATCH, {}, {
      keep: true,
      onEvent: (env: Envelope) => {
        if (env.type !== MT_SURFACE_REQUEST) return;
        const req = env.body as unknown as DelegationRequest;
        if (asked.has(req.id)) return;
        asked.add(req.id);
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
