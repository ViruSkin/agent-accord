// Key rotation of any kind of participant (spec 01 §Key rotation, ADR 0022): the new set goes to the key file, the
// rotation record — to its own journal (public only: otherwise a reader would not learn of the rotation), the
// announcement to the network — for those who have one.
import type { Json } from './canonical.ts';
import type { KeyPair, KeyRotation } from './identity.ts';
import { rotateKeyFile } from './fs.ts';
import { RT_KEYS_ROTATED, type Log } from './log.ts';
import type { SignedRecord } from './record.ts';

export interface RotateOptions {
  /** File of the next-key secret (the next set), if it is separate from the key file. */
  nextPath?: string;
  /** Where to write the new next-key secret. */
  afterPath?: string;
  /** The current secrets may be in someone else's hands (spec 01 §Key rotation): what they signed counts only if its time is established by others. */
  leaked?: boolean;
  /** Announce the rotation to the network (operation keys.rotate, already signed by the new set) — for a participant connected to the network. */
  announce?: () => Promise<unknown>;
}

export async function rotateParticipantKeys(keyFile: string, keys: KeyPair, log: Log, o: RotateOptions = {}): Promise<{ rotation: KeyRotation; record: SignedRecord }> {
  const rotation = rotateKeyFile(keyFile, keys, { ...(o.leaked ? { leaked: true } : {}), ...(o.nextPath ? { nextPath: o.nextPath } : {}), ...(o.afterPath ? { afterPath: o.afterPath } : {}) });
  const record = await log.append({ type: RT_KEYS_ROTATED, body: rotation as unknown as Json, visibility: 'public' });
  if (o.announce) await o.announce();
  return { rotation, record };
}
