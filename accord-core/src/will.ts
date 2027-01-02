// Messages around a will (spec 01 §Will, ADR 0133): an address to receive money at, and filing a will with a civil registry.
import type { KeyPair } from './identity.ts';
import type { Json } from './canonical.ts';
import { replyTo } from './envelope.ts';
import type { MessageHandler } from './http.ts';

/** "Where can money be sent to you?" The answer is the address any payer sees, and nothing else: why it is asked is not said. */
export const MT_PAY_TO = 'accord.pay_to';
/** The payer → whoever was paid outside a deal: { sealed } — where the note is and what is in it (spec 12 §Light wallet). The reply { ok: true } — it has been found in the network. */
export const MT_PAID = 'accord.paid';
/** The owner → the registry named in the will: this will is mine (FileWill); the reply repeats the will. */
export const MT_WILL_FILE = 'will.file';
/** sig — by the will's one-time key: nobody files somebody else's will as their own. */
export interface FileWill { will: string; sig: string }

export const payToHandler = (keys: KeyPair, address: () => Json): Record<string, MessageHandler> => ({ [MT_PAY_TO]: async env => replyTo(keys, env, { type: MT_PAY_TO, body: { pay_to: address() } }) });
