// AP2 (Agent Payments Protocol v0.2): JOSE и SD-JWT — только то, что нужно мандатам AP2. Без сторонних библиотек: WebCrypto.
// SD-JWT — RFC 9901; цепочка делегирования (dSD-JWT) — draft-gco-oauth-delegate-sd-jwt-00: звенья через «~~».
// Подписи здесь — ES256 (P-256), как в AP2. Это классическая криптография, она нужна только для совместимости на краю:
// шлюз не верит корню мандата по одной подписи, а сверяет его со своим списком выданных (ADR 0033).

export interface EcJwk { kty: 'EC'; crv: 'P-256'; x: string; y: string; kid?: string; use?: string; alg?: string }
/** Закрытый ключ в JWK (свой тип: не во всех настройках TypeScript есть JsonWebKey из DOM). */
export interface PrivateJwk { kty: string; crv?: string; x?: string; y?: string; d?: string; [k: string]: unknown }
export interface EcKeyPair { publicJwk: EcJwk; privateJwk: PrivateJwk; kid?: string }

const te = new TextEncoder(), td = new TextDecoder();
export const b64u = (b: Uint8Array | string): string => Buffer.from(typeof b === 'string' ? te.encode(b) : b).toString('base64url');
export const unb64u = (s: string): Uint8Array<ArrayBuffer> => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('не base64url');
  return new Uint8Array(Buffer.from(s, 'base64url'));
};
export const sha256b64u = (s: string): string => b64u(new Uint8Array(new Bun.CryptoHasher('sha256').update(te.encode(s)).digest()));
const json = (s: string): Record<string, unknown> => {
  const v = JSON.parse(td.decode(unb64u(s))) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('часть JWT — не объект JSON');
  return v as Record<string, unknown>;
};

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
/** importKey для JWK: типы WebCrypto в разных настройках TypeScript расходятся, поэтому вызов — через узкую сигнатуру. */
type Key = Parameters<typeof crypto.subtle.sign>[1];
const importJwk = (jwk: object, usage: 'sign' | 'verify'): Promise<Key> =>
  (crypto.subtle.importKey as unknown as (f: 'jwk', k: object, a: object, e: boolean, u: string[]) => Promise<Key>)('jwk', jwk, ALG, false, [usage]);
const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;

/** Новая пара ключей P-256 (ES256). */
export async function generateEcKey(kid?: string): Promise<EcKeyPair> {
  const k = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey('jwk', k.publicKey) as PrivateJwk;
  const priv = await crypto.subtle.exportKey('jwk', k.privateKey) as PrivateJwk;
  return { publicJwk: { kty: 'EC', crv: 'P-256', x: pub.x!, y: pub.y!, ...(kid ? { kid } : {}) }, privateJwk: priv, ...(kid ? { kid } : {}) };
}

/** Открытый ключ из JWK: только EC P-256, без лишнего (закрытая часть d отвергается). */
export function checkEcJwk(j: unknown): EcJwk {
  const k = j as Record<string, unknown> | null;
  if (!k || k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string') throw new Error('ключ — не EC P-256');
  if ('d' in k) throw new Error('в открытом ключе — закрытая часть');
  if (unb64u(k.x).length !== 32 || unb64u(k.y).length !== 32) throw new Error('ключ P-256 неверной длины');
  return { kty: 'EC', crv: 'P-256', x: k.x, y: k.y };
}

/** Компактный JWS (ECDSA — подпись со случайностью: одинаковое содержимое даёт разные подписи). */
export async function signJws(header: Record<string, unknown>, payload: Record<string, unknown>, key: EcKeyPair): Promise<string> {
  const h = b64u(JSON.stringify({ alg: 'ES256', ...header })), p = b64u(JSON.stringify(payload));
  const k = await importJwk(key.privateJwk, 'sign');
  const sig = new Uint8Array(await crypto.subtle.sign(SIG, k, te.encode(`${h}.${p}`)));
  return `${h}.${p}.${b64u(sig)}`;
}

/** Проверить компактный JWS открытым ключом; вернуть заголовок и содержимое. */
export async function verifyJws(jws: string, pub: EcJwk): Promise<{ header: Record<string, unknown>; payload: Record<string, unknown> }> {
  const parts = jws.split('.');
  if (parts.length !== 3) throw new Error('JWS — не из трёх частей');
  const [h, p, s] = parts as [string, string, string];
  const header = json(h);
  if (header.alg !== 'ES256') throw new Error(`алгоритм ${String(header.alg)} не принимается — только ES256`);
  const k = await importJwk({ ...checkEcJwk(pub), ext: true }, 'verify');
  const sig = unb64u(s);
  if (sig.length !== 64) throw new Error('подпись ES256 неверной длины');
  if (!await crypto.subtle.verify(SIG, k, sig, te.encode(`${h}.${p}`))) throw new Error('подпись не сходится');
  return { header, payload: json(p) };
}

/** Заголовок и содержимое JWT без проверки подписи (чтобы узнать kid, typ). */
export function peekJwt(jwt: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('JWT — не из трёх частей');
  return { header: json(parts[0]!), payload: json(parts[1]!) };
}

// ---------- SD-JWT ----------

/** Звено SD-JWT: подписанный JWT и раскрытия. Строка звена — jwt~d1~…~ (с «~» в конце). */
export interface SdToken { jwt: string; disclosures: string[] }
export const sdString = (t: SdToken): string => t.jwt + '~' + t.disclosures.map(d => d + '~').join('');

/** Раскрытие элемента массива [соль, значение] (RFC 9901 §4.2.2) и его отпечаток. */
function disclose(value: unknown): { disclosure: string; digest: string } {
  const disclosure = b64u(JSON.stringify([b64u(crypto.getRandomValues(new Uint8Array(16))), value]));
  return { disclosure, digest: sha256b64u(disclosure) };
}

/**
 * Выпустить звено с мандатом. Мандат — скрытый элемент массива delegate_payload: в подписанном JWT лежит только его
 * отпечаток, сам мандат — в раскрытии (так AP2 позволяет показывать проверяющему лишь нужное).
 */
export async function issueSd(opts: { typ: string; claims: Record<string, unknown>; mandate: Record<string, unknown>; key: EcKeyPair }): Promise<SdToken> {
  const d = disclose(opts.mandate);
  const jwt = await signJws({ typ: opts.typ, ...(opts.key.kid ? { kid: opts.key.kid } : {}) }, { ...opts.claims, _sd_alg: 'sha-256', delegate_payload: [{ '...': d.digest }] }, opts.key);
  return { jwt, disclosures: [d.disclosure] };
}

/** Разобрать звено jwt~d1~…~. */
export function parseSd(s: string): SdToken {
  if (!s.includes('~')) throw new Error('SD-JWT без разделителя «~»');
  const parts = s.split('~');
  if (parts.at(-1) !== '') throw new Error('звено SD-JWT должно кончаться «~» (отдельный KB-JWT в AP2 не используется)');
  const [jwt, ...rest] = parts.slice(0, -1) as [string, ...string[]];
  if (!jwt || rest.some(d => !d)) throw new Error('пустая часть SD-JWT');
  return { jwt, disclosures: rest };
}

/** Цепочка звеньев: корень~…~~звено~…~ (draft-gco-oauth-delegate-sd-jwt-00). */
export function parseChain(s: string): SdToken[] {
  if (typeof s !== 'string' || s.length > 64_000) throw new Error('цепочка мандатов — не строка или слишком длинная');
  return s.split('~~').map((seg, i, all) => parseSd(i < all.length - 1 ? seg + '~' : seg));
}
export const chainString = (tokens: SdToken[]): string => tokens.map(sdString).map((s, i, all) => i < all.length - 1 ? s.slice(0, -1) : s).join('~~');

/**
 * Проверить подпись звена и раскрыть delegate_payload: ровно один мандат, отпечаток раскрытия — в подписанном JWT.
 * Лишних раскрытий быть не должно.
 */
export async function verifySd(t: SdToken, pub: EcJwk): Promise<{ header: Record<string, unknown>; payload: Record<string, unknown>; mandate: Record<string, unknown> }> {
  const { header, payload } = await verifyJws(t.jwt, pub);
  if (payload._sd_alg !== undefined && payload._sd_alg !== 'sha-256') throw new Error(`_sd_alg ${String(payload._sd_alg)} не поддерживается`);
  const dp = payload.delegate_payload;
  if (!Array.isArray(dp) || dp.length !== 1) throw new Error('delegate_payload — не один мандат');
  const item = dp[0] as Record<string, unknown> | null;
  const byDigest = new Map(t.disclosures.map(d => [sha256b64u(d), d] as const));
  if (byDigest.size !== t.disclosures.length) throw new Error('повтор раскрытия');
  let mandate: unknown;
  if (item && typeof item['...'] === 'string') {
    const d = byDigest.get(item['...'] as string);
    if (!d) throw new Error('мандат скрыт: нет его раскрытия');
    const arr = JSON.parse(td.decode(unb64u(d))) as unknown;
    if (!Array.isArray(arr) || arr.length !== 2 || typeof arr[0] !== 'string') throw new Error('раскрытие мандата — не [соль, значение]');
    mandate = arr[1];
    byDigest.delete(item['...'] as string);
  } else mandate = item;
  if (byDigest.size) throw new Error('раскрытия, не относящиеся к мандату');   // вложенные раскрытия шлюз не выдаёт и не принимает
  if (!mandate || typeof mandate !== 'object' || Array.isArray(mandate)) throw new Error('мандат — не объект');
  return { header, payload, mandate: mandate as Record<string, unknown> };
}

/** Привязка звена к предыдущему: sd_hash = SHA-256 строки предыдущего звена (jwt~d…~). */
export const sdHash = (prev: SdToken): string => sha256b64u(sdString(prev));

/**
 * Закрыть открытый мандат (сторона ИИ-агента): звено KB-SD-JWT, подписанное ключом агента из cnf открытого мандата,
 * с aud и nonce проверяющего. Возвращает всю цепочку строкой. Нужна агентам и тестам; шлюз сам её не вызывает.
 */
export async function closeMandate(openChain: string, agentKey: EcKeyPair, closed: Record<string, unknown>, aud: string, nonce: string): Promise<string> {
  const tokens = parseChain(openChain);
  const prev = tokens.at(-1)!;
  const hop = await issueSd({ typ: 'kb+sd-jwt', claims: { iat: Math.floor(Date.now() / 1000), aud, nonce, sd_hash: sdHash(prev) }, mandate: closed, key: agentKey });
  return chainString([...tokens, hop]);
}

/** reference квитанции: SHA-256 последнего звена цепочки, как sd_hash (AP2 v0.2 §Agent Authorization, Receipt). */
export const leafReference = (tokens: SdToken[]): string => sdHash(tokens.at(-1)!);
