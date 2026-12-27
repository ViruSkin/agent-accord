// Смена ключей участника любого вида (spec 01 §Смена ключей, ADR 0022): новый набор в файл ключей, запись о смене —
// в свой журнал (только публичная: иначе читатель не узнает о смене), объявление сети — тем, у кого она есть.
import type { Json } from './canonical.ts';
import type { KeyPair, KeyRotation } from './identity.ts';
import { rotateKeyFile } from './fs.ts';
import { RT_KEYS_ROTATED, type Log } from './log.ts';
import type { SignedRecord } from './record.ts';

export interface RotateOptions {
  /** Файл запасного секрета (следующий набор), если он отдельно от файла ключей. */
  nextPath?: string;
  /** Куда записать новый запасной секрет. */
  afterPath?: string;
  /** Объявить смену сети (операция keys.rotate, подписанная уже новым набором) — у участника, подключённого к сети. */
  announce?: () => Promise<unknown>;
}

export async function rotateParticipantKeys(keyFile: string, keys: KeyPair, log: Log, o: RotateOptions = {}): Promise<{ rotation: KeyRotation; record: SignedRecord }> {
  const rotation = rotateKeyFile(keyFile, keys, { ...(o.nextPath ? { nextPath: o.nextPath } : {}), ...(o.afterPath ? { afterPath: o.afterPath } : {}) });
  const record = await log.append({ type: RT_KEYS_ROTATED, body: rotation as unknown as Json, visibility: 'public' });
  if (o.announce) await o.announce();
  return { rotation, record };
}
