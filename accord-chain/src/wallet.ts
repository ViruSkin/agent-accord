// Закрытый кошелёк: записи, доказательства, переводы без раскрытия сумм и сторон. ADR 0009 п. 18
import { sha256 } from '@noble/hashes/sha2.js';
import { reviewEpoch, reviewPersonMessage, type ReviewPerson } from './review-person.ts';
import { makeAuditTag, MT_AUDIT_TAGKEY, request, createEnvelope, HttpChannel, unseal, isSealed, type AuditTag, concat, utf8, generateKeyPair, sealForAudit, rememberKeySet, type AuditSealed, type Did, type HashId, type Json, type KeyPair, type Credential, type Disclosure } from 'accord-core';
import { MemberTree } from './members.ts';
import { assetField, DEPTH, fieldOf, hex, merklePath, noteCommitment, nullifierOf, ownerOf, proveWith, unhex, ZEROS, lineCommitment, amountCommitment, condCommitment, escrowField, transferPublic, type CircuitName, lockPublic, claimPublic, claimTaxPublic, taxTable, taxCommitment, taxOf, type ClaimTaxInputs, ratePublic, movePublic, type MoveInputs, moveOutPublic, moveCommit, moveLeaf, moveNullifier, type MoveOutInputs, memberLeaf, secretHashOf, rateNullifier, personNullifier, personPublic, voteScope, voteMessage, EPOCH_MS, type PublicInputs, type LockInputs, type ClaimInputs, type RateInputs, type PersonInputs } from './zk.ts';
import { proofBinding, signTx, rateMessage, type Tx } from './tx.ts';
import { DEFAULT_PARAMS, type TaxRate } from './state.ts';
import type { PlanPublic } from './state.ts';
import { decryptNote, encryptNote, encryptFor, type NoteCipher } from './notes.ts';
import type { TxType } from './tx.ts';
import { auditConfig, type ChainClient, type TxResult } from './client.ts';
import type { AuditConfig, Jurisdiction } from './state.ts';
import type { AuditPayload } from './audit.ts';

/** Закрытый адрес: did (для шифрования записи) и владелец записи (поле). Передаётся плательщику напрямую. */
export interface ShieldedAddress { did: Did; owner: string }

/** Открытие строки закрытого эскроу: его плательщик передаёт получателю (запечатанным в соглашении). */
/** index — номер выплаты плана; payer — кто внёс строку (ему остаток и возврат); cm — хеш строки в сети. */
export interface LineOpening { escrow: string; index: number; cap: number; currency: string; blind: string; recipient: ShieldedAddress; payer: ShieldedAddress; cm: string }

/** Скрытая сумма для факта (amount_from): в факт кладётся cm, открытие — сторонам сделки. */
/** Открытие скрытой суммы: значение и случайное число к её хешу. */
export interface SumOpening { cm: string; value: number; blind: string }
/** Хеш открывается именно этой суммой (проверка до подписи акта, ADR 0107). */
export function sumOpens(o: unknown, value: number): o is SumOpening {
  const x = o as SumOpening;
  try { return !!x && x.value === value && x.cm === hex(amountCommitment(BigInt(value), unhex(x.blind))); } catch { return false; }
}
export function commitAmount(value: number): SumOpening {
  const blind = fieldOf(crypto.getRandomValues(new Uint8Array(32)));
  return { cm: hex(amountCommitment(BigInt(value), blind)), value, blind: hex(blind) };
}

export interface OwnNote { value: number; currency: string; rho: bigint; cm: bigint; index: number; nf: string; spent: boolean }

const rand = () => fieldOf(crypto.getRandomValues(new Uint8Array(32)));

export class Wallet {
  readonly sk: bigint;
  readonly owner: bigint;
  private leaves: bigint[] = [];
  private notes = new Map<string, OwnNote>();
  private spent = new Set<string>();
  private client: ChainClient | null = null;
  private queue: Promise<void> = Promise.resolve();
  private waiters = new Set<() => void>();
  /** Анонимный лимит: секрет участника, его лимит в минуту, листы списка и счётчик операций по минутам. */
  readonly secret: bigint;
  private quota = 0;
  private memberLeaves: bigint[] = [];
  /** Дерево списка анонимного лимита: путь своего листа — без пересчёта по всем листам. */
  private members = MemberTree.empty();
  private used = new Map<number, number>();
  /** Органы аудита сети: каждой закрытой операции — копия для них (spec 11). */
  private audit: AuditConfig | null = null;

  /**
   * of — кошелёк владельца, если этот кошелёк одноразовый (spec 12 §Закрытые кошельки, ADR 0066): свой ключ и адрес, а лимит
   * операций по паспорту и копии для аудита — владельца (в копии by — его did).
   */
  constructor(readonly keys: KeyPair, private readonly of: Wallet | null = null) {
    // ключ трат выводится из ключа Accord: один ключ человека — и подписи, и закрытый кошелёк
    this.sk = fieldOf(sha256(concat(keys.origin ?? keys.secretKey, utf8('accord/shielded/sk/v0'))));
    this.owner = ownerOf(this.sk);
    this.secret = of ? of.secret : fieldOf(sha256(concat(keys.origin ?? keys.secretKey, utf8('accord/member/v0'))));
  }

  /** Внесён ли паспорт в список: тогда закрытые операции уходят без имени отправителя. */
  get anonymous(): boolean { return this.of ? this.of.anonymous : this.quota > 0 && this.myLeaf() >= 0; }
  private myLeaf(): number { const l = memberLeaf(secretHashOf(this.secret), this.quota); return this.memberLeaves.findIndex(x => x === l); }

  /**
   * Внести паспорт в список для анонимных операций. Один раз: операция подписана did владельца
   * (сеть проверяет паспорт), дальше закрытые операции этот did не называют.
   */
  async enroll(passport: { credential: Credential; disclosures: Disclosure[] }): Promise<TxResult> {
    if (!this.client) throw new Error('кошелёк не подключён');
    const ops = passport.disclosures.find(d => d.name === 'ops')?.value as { per_min?: number } | undefined;
    const quota = ops?.per_min ?? (passport.credential.kind === 'organization' ? DEFAULT_PARAMS.limits.organization.per_min : DEFAULT_PARAMS.limits.person.per_min);
    const r = await this.client.send('passport.enroll', { ...passport, secret_hash: hex(secretHashOf(this.secret)) } as unknown as Json);
    if (r.ok) { this.quota = quota; await this.until(() => this.myLeaf() >= 0); }
    return r;
  }

  /**
   * Подписать операцию одноразовым ключом (или signer) и приложить доказательство лимита:
   * «мой паспорт в списке, это моя k-я операция в этой минуте». k можно задать (для проверок).
   */
  async rateLimited(type: TxType, body: Record<string, unknown>, signer: KeyPair = generateKeyPair(), forceK?: number): Promise<Tx> {
    if (this.of) return this.of.rateLimited(type, body, signer, forceK);     // один лимит на человека, счётчик общий
    if (!this.client) throw new Error('кошелёк не подключён');
    const at = Date.now(), epoch = Math.floor(at / EPOCH_MS);
    const k = forceK ?? (this.used.get(epoch) ?? 0);
    if (k >= this.quota) throw new Error('лимит операций в эту минуту исчерпан');
    if (forceK === undefined) this.used.set(epoch, k + 1);
    const index = this.myLeaf();
    const { path, root } = this.members.path(index);
    const msg = fieldOf(rateMessage({ v: 0, chain: this.client.chain, from: signer.did, type, body: body as Json, at }));
    const inputs: RateInputs = { root: hex(root), epoch, nf: hex(rateNullifier(this.secret, epoch, k)), msg: hex(msg) };
    const proof = await proveWith('ratelimit', { secret: hex(this.secret), quota: String(this.quota), k: String(k), index: String(index), path: path.map(hex),
      root: inputs.root, epoch: String(epoch), nf: inputs.nf, msg: inputs.msg }, ratePublic(inputs));
    return signTx(signer, { chain: this.client.chain, type, body: { ...body, rl: { proof, inputs } } as unknown as Json, at });
  }
  /**
   * Метка человека для отзыва (spec 07 §Голос человека, ADR 0060): схема person — «мой паспорт в списке», nf от
   * области участника, без номера: одна метка на паспорт. Корень списка подтверждается доказательством листа состояния.
   */
  async personProof(o: { subject: Did; agreement: string; role: string; by: string }): Promise<ReviewPerson> {
    if (!this.client || !this.anonymous) throw new Error('паспорт не внесён в список сети (enroll)');
    const scope = reviewEpoch(o.subject), index = this.myLeaf();
    const { path, root } = this.members.path(index);
    const inputs: PersonInputs = { root: hex(root), scope, nf: hex(personNullifier(this.secret, scope)), msg: reviewPersonMessage(o) };
    const proof = await proveWith('person', { secret: hex(this.secret), quota: String(this.quota), index: String(index), path: path.map(hex),
      root: inputs.root, scope: String(scope), nf: inputs.nf, msg: inputs.msg }, personPublic(inputs));
    const u = new URL('/proof', this.client.url); u.searchParams.set('key', JSON.stringify(['members']));
    const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`узел не дал доказательства списка: ${r.status}`);
    return { proof, inputs, members: await r.json() as ReviewPerson['members'] };
  }
  /**
   * Голос (ADR 0100): метка паспорта в области голосования, приложенная к выбору. Подписывает голос одноразовый ключ —
   * ни кошелёк, ни паспорт в операции не названы.
   */
  async voteTx(ballot: string, choice: number): Promise<Tx> {
    if (!this.client || !this.anonymous) throw new Error('паспорт не внесён в список сети (enroll)');
    const scope = voteScope(ballot), index = this.myLeaf();
    const { path, root } = this.members.path(index);
    const inputs: PersonInputs = { root: hex(root), scope, nf: hex(personNullifier(this.secret, scope)), msg: voteMessage(ballot, choice) };
    const proof = await proveWith('person', { secret: hex(this.secret), quota: String(this.quota), index: String(index), path: path.map(hex),
      root: inputs.root, scope: String(scope), nf: inputs.nf, msg: inputs.msg }, personPublic(inputs));
    return signTx(generateKeyPair(), { chain: this.client.chain, type: 'vote.cast', body: { ballot, choice, proof, inputs } as unknown as Json });
  }
  get address(): ShieldedAddress { return { did: this.keys.did, owner: hex(this.owner) }; }

  /** Подключить к клиенту сети: снимок записей, затем каждая новая запись по подписке. */
  async attach(client: ChainClient) {
    this.client = client;
    this.audit = await auditConfig(client.url).catch(() => null);
    for (const j of this.audit?.jurisdictions ?? []) for (const m of j.members) rememberKeySet(m.keyset);
    const initial = client.pool;
    for (const m of client.members) this.memberLeaves[m.index] = unhex(m.leaf);
    this.members = MemberTree.of(Array.from(this.memberLeaves));
    client.on(e => {
      if (e.kind === 'pool') this.enqueue(e.outputs as never, e.nullifiers as string[]);
      if (e.kind === 'member') { this.memberLeaves[e.index as number] = unhex(e.leaf as string); this.members = this.members.set(e.index as number, unhex(e.leaf as string)); for (const w of [...this.waiters]) w(); }
    });
    this.enqueue(initial.outputs as never, initial.nullifiers);
    await this.queue;
  }

  private enqueue(outputs: { index: number; cm: string; note: NoteCipher | null }[], nullifiers: string[]) {
    this.queue = this.queue.then(() => this.ingest(outputs, nullifiers)).catch(() => { /* испорченная запись не ломает кошелёк */ }).then(() => { for (const w of [...this.waiters]) w(); });
  }

  private async ingest(outputs: { index: number; cm: string; note: NoteCipher | null }[], nullifiers: string[]) {
    for (const o of outputs) {
      this.leaves[o.index] = unhex(o.cm);
      if (!o.note) continue;                                // лист скрытого переноса: не запись, только место в дереве
      const n = await decryptNote(o.note, this.keys);
      if (!n || n.owner !== hex(this.owner)) continue;
      const cm = noteCommitment(BigInt(n.value), assetField(n.currency), this.owner, unhex(n.rho));
      if (cm !== unhex(o.cm)) continue;                     // запись не сходится с тем, что в сети
      if (n.value === 0) continue;
      this.notes.set(o.cm, { value: n.value, currency: n.currency, rho: unhex(n.rho), cm, index: o.index, nf: hex(nullifierOf(this.sk, cm)), spent: false });
    }
    // метки траты — в конце: кто ждёт трату, увидит и новые записи того же блока
    for (const nf of nullifiers) this.spent.add(nf);
    for (const n of this.notes.values()) n.spent = this.spent.has(n.nf);
  }

  /** Дождаться, пока кошелёк увидит запись (по событию). */
  private until(cond: () => boolean): Promise<void> {
    if (cond()) return Promise.resolve();
    return new Promise(r => { const w = () => { if (cond()) { this.waiters.delete(w); r(); } }; this.waiters.add(w); });
  }

  /** Записи, занятые идущими операциями: их не берут другие операции, пока сеть не ответила. */
  private reserved = new Set<string>();
  /** Закрытый баланс по всем валютам. */
  balances(): Record<string, number> {
    const b: Record<string, number> = {};
    for (const n of this.notes.values()) if (!n.spent) b[n.currency] = (b[n.currency] ?? 0) + n.value;
    return b;
  }
  /** Своя запись по обязательству (hex): сумма и случайное — для отчёта об оборотах. */
  noteOf(cm: string): OwnNote | null { return [...this.notes.values()].find(n => hex(n.cm) === cm) ?? null; }
  unspent(currency: string): OwnNote[] { return [...this.notes.values()].filter(n => !n.spent && !this.reserved.has(n.nf) && n.currency === currency).sort((a, b) => b.value - a.value); }
  /** Занять записи на время операции; освободить — после её итога (потраченные уйдут сами). */
  private async withReserved<T>(notes: OwnNote[], fn: () => Promise<T>): Promise<T> {
    for (const n of notes) this.reserved.add(n.nf);
    try { return await fn(); } finally { for (const n of notes) this.reserved.delete(n.nf); for (const w of [...this.waiters]) w(); }
  }
  balance(currency: string): number { return this.unspent(currency).reduce((s, n) => s + n.value, 0); }

  /** Копия операции для органов аудита (если они есть у сети): открыть её могут только k из них вместе, по ордеру. */
  private tagKeys = new Map<string, string[]>();
  /** Откуда брать ключи метки у органов юрисдикции; по умолчанию — запрос к каждому органу по его url (spec 11 §Поиск по человеку). */
  tagKeySource: ((j: Jurisdiction) => Promise<string[]>) | null = null;
  /** Своя юрисдикция владельца кошелька (по паспорту): копия каждой операции — и для неё (spec 11 §Юрисдикции). */
  jurisdiction: string | null = null;
  private async tagOf(j: Jurisdiction): Promise<AuditTag> {
    if (!this.tagKeys.has(j.code)) this.tagKeys.set(j.code, await (this.tagKeySource ?? fetchTagKeys(this.keys))(j));
    return makeAuditTag(this.tagKeys.get(j.code)!, j.k);
  }
  /** Копии для аудита: юрисдикции валюты операции и своей; каждая — для своих органов. */
  private async auditOf(p: AuditPayload): Promise<{ audit?: Record<string, AuditSealed>; audit_tag?: Record<string, AuditTag> }> {
    // одноразовый кошелёк: для органов это операция владельца — его did и его метка поиска по человеку
    if (this.of) return this.of.auditOf({ ...p, by: this.of.keys.did });
    const a = this.audit;
    if (!a) return {};
    const js = a.jurisdictions.filter(j => j.currencies.includes(p.currency) || j.code === this.jurisdiction);
    if (!js.length) throw new Error(`нет юрисдикции для валюты ${p.currency}: копию для аудита не для кого делать`);
    const audit: Record<string, AuditSealed> = {}, audit_tag: Record<string, AuditTag> = {};
    for (const j of js) { audit[j.code] = await sealForAudit(p as unknown as Json, j.members.map(m => m.did), j.k); audit_tag[j.code] = await this.tagOf(j); }
    return { audit, audit_tag };
  }

  // ---------- построение операции ----------
  /**
   * Доказать готовую операцию: тело собрано целиком (зашифрованные записи, копия для аудита), доказательство привязано
   * к нему и к отправителю (proofBinding).
   */
  private async proven(n: CircuitName, type: TxType, signer: KeyPair, witness: Record<string, unknown>, publicOf: (binding: string) => string[], body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.client) throw new Error('кошелёк не подключён');
    const binding = proofBinding({ chain: this.client.chain, from: signer.did, type, body: body as Json });
    return { ...body, proof: await proveWith(n, { ...witness, binding }, publicOf(binding)) };
  }

  /** Операция кошелька: тело и ключ, которым её подписать (закрытые траты — одноразовый, если паспорт внесён в список). */
  private async build(type: TxType, o: { inputs: OwnNote[]; outs: { to: ShieldedAddress; value: number }[]; currency: string; pubIn: number; pubOut: number; pubAsset: bigint }, extra: Record<string, unknown> = {}): Promise<{ body: Record<string, unknown>; signer: KeyPair; anon: boolean }> {
    if (!this.client) throw new Error('кошелёк не подключён');
    // закрытые траты — без имени отправителя, если паспорт внесён в список (выпуск и пополнение — открытые по смыслу)
    const anon = this.anonymous && (type === 'shield.transfer' || type === 'shield.withdraw' || type === 'shield.redeem');
    const signer = anon ? generateKeyPair() : this.client.keys;
    const asset = assetField(o.currency);
    const ins = [...o.inputs];
    while (ins.length < 2) ins.push({ value: 0, currency: o.currency, rho: rand(), cm: 0n, index: 0, nf: '', spent: false });
    const outs = [...o.outs];
    while (outs.length < 2) outs.push({ to: this.address, value: 0 });
    // корень — по всем листьям, которые видел кошелёк; сеть помнит каждый свой корень
    const size = this.leaves.length;
    const root = size ? merklePath(this.leaves, 0).root : ZEROS[DEPTH]!;
    const inData = ins.map(n => {
      const cm = noteCommitment(BigInt(n.value), asset, this.owner, n.rho);
      const path = n.value ? merklePath(this.leaves, n.index).path : ZEROS.slice(0, DEPTH);
      return { cm, nf: nullifierOf(this.sk, cm), path, index: n.value ? n.index : 0 };
    });
    const outData = outs.map(x => { const rho = rand(); return { ...x, rho, cm: noteCommitment(BigInt(x.value), asset, unhex(x.to.owner), rho) }; });
    const pub: PublicInputs = { root: hex(root), nf: [hex(inData[0]!.nf), hex(inData[1]!.nf)], cm: [hex(outData[0]!.cm), hex(outData[1]!.cm)],
      pub_in: o.pubIn, pub_out: o.pubOut, asset: hex(o.pubAsset) };
    const witness = {
      sk: hex(this.sk), asset: hex(asset),
      in_value: ins.map(n => String(n.value)), in_rho: ins.map(n => hex(n.rho)), in_index: inData.map(d => String(d.index)), in_path: inData.map(d => d.path.map(hex)),
      out_value: outs.map(x => String(x.value)), out_owner: outs.map(x => x.to.owner), out_rho: outData.map(x => hex(x.rho)),
      root: pub.root, nf: pub.nf, cm: pub.cm, pub_in: String(o.pubIn), pub_out: String(o.pubOut), pub_asset: pub.asset,
    };
    const notes = await Promise.all(outData.map(x => encryptNote({ value: x.value, currency: o.currency, rho: hex(x.rho), owner: x.to.owner }, x.to.did)));
    const audit = await this.auditOf({ v: 0, kind: 'pool', by: this.keys.did, currency: o.currency, pub_in: o.pubIn, pub_out: o.pubOut,
      outs: outData.map(x => ({ to: x.to.did, owner: x.to.owner, value: x.value, rho: hex(x.rho) })) });
    return { body: await this.proven('transfer', type, signer, witness, b => transferPublic(pub, b), { ...extra, inputs: pub, notes, ...audit }), signer, anon };
  }

  private async submit(type: TxType, tx: { body: Record<string, unknown>; signer: KeyPair; anon: boolean }, spentNfs: string[]): Promise<TxResult> {
    if (!this.client) throw new Error('кошелёк не подключён');
    const r = tx.anon ? await this.client.sendTx(await this.rateLimited(type, tx.body, tx.signer)) : await this.client.send(type, tx.body as unknown as Json);
    if (r.ok) await this.until(() => spentNfs.every(nf => this.spent.has(nf)));
    return r;
  }

  /** Подобрать до двух записей на сумму; если не хватает двух — сначала объединить свои записи. */
  private async pick(amount: number, currency: string): Promise<OwnNote[]> {
    for (;;) {
      // сдача от прошлой траты могла прийти в том же блоке и ещё разбираться — дождаться разбора уже пришедшего
      await this.queue;
      const u = this.unspent(currency);
      if (u.reduce((s, n) => s + n.value, 0) < amount) {
        // часть денег в записях, занятых идущими операциями: их итог вернёт сдачу или освободит записи — ждём его (по событию)
        const all = [...this.notes.values()].filter(n => !n.spent && n.currency === currency).reduce((s, n) => s + n.value, 0);
        if (all < amount) throw new Error(`в закрытом кошельке недостаточно ${currency}`);
        await new Promise<void>(r => { const w = () => { this.waiters.delete(w); r(); }; this.waiters.add(w); });
        continue;
      }
      // занять сразу, в том же такте: параллельная операция не возьмёт те же записи
      if (u[0]!.value >= amount) { this.reserved.add(u[0]!.nf); return [u[0]!]; }
      if (u[0]!.value + u[1]!.value >= amount) { this.reserved.add(u[0]!.nf); this.reserved.add(u[1]!.nf); return [u[0]!, u[1]!]; }
      const [a, b] = [u[0]!, u[1]!];
      this.reserved.add(a.nf); this.reserved.add(b.nf);
      const r = await this.withReserved([a, b], async () => {
        const tx = await this.build('shield.transfer', { inputs: [a, b], outs: [{ to: this.address, value: a.value + b.value }], currency, pubIn: 0, pubOut: 0, pubAsset: 0n });
        return this.submit('shield.transfer', tx, [a.nf, b.nf]);
      });
      if (!r.ok) throw new Error(`объединение записей: ${r.error}`);
    }
  }

  /** Закрытый перевод: сумма, отправитель записи и получатель не видны никому, кроме сторон. */
  async send(to: ShieldedAddress, amount: number, currency: string): Promise<TxResult> {
    const ins = await this.pick(amount, currency);
    return this.withReserved(ins, async () => {
      const change = ins.reduce((s, n) => s + n.value, 0) - amount;
      const tx = await this.build('shield.transfer', { inputs: ins, outs: [{ to, value: amount }, { to: this.address, value: change }], currency, pubIn: 0, pubOut: 0, pubAsset: 0n });
      return this.submit('shield.transfer', tx, ins.map(n => n.nf));
    });
  }

  /** С открытого счёта в закрытый кошелёк. */
  async deposit(amount: number, currency: string): Promise<TxResult> {
    const tx = await this.build('shield.deposit', { inputs: [], outs: [{ to: this.address, value: amount }], currency, pubIn: amount, pubOut: 0, pubAsset: assetField(currency) }, { currency, amount });
    return this.submit('shield.deposit', tx, []);
  }

  /** Из закрытого кошелька на открытый счёт (свой или чужой). */
  async withdraw(to: Did, amount: number, currency: string): Promise<TxResult> {
    const ins = await this.pick(amount, currency);
    return this.withReserved(ins, () => this.withdrawWith(ins, to, amount, currency));
  }
  private async withdrawWith(ins: OwnNote[], to: Did, amount: number, currency: string): Promise<TxResult> {
    const change = ins.reduce((s, n) => s + n.value, 0) - amount;
    const tx = await this.build('shield.withdraw', { inputs: ins, outs: [{ to: this.address, value: change }], currency, pubIn: 0, pubOut: amount, pubAsset: assetField(currency) }, { currency, amount, to });
    return this.submit('shield.withdraw', tx, ins.map(n => n.nf));
  }

  /**
   * Погасить у эмитента. В сети держатель не назван; эмитенту он предъявляет secret вне сети:
   * sha256(secret) = claim из операции.
   */
  async redeem(issuer: Did, amount: number, currency: string): Promise<TxResult & { secret: string; claim: string }> {
    const ins = await this.pick(amount, currency);
    return this.withReserved(ins, () => this.redeemWith(ins, issuer, amount, currency));
  }
  private async redeemWith(ins: OwnNote[], issuer: Did, amount: number, currency: string): Promise<TxResult & { secret: string; claim: string }> {
    const change = ins.reduce((s, n) => s + n.value, 0) - amount;
    const secretBytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = Buffer.from(secretBytes).toString('hex'), claim = Buffer.from(sha256(secretBytes)).toString('hex');
    const tx = await this.build('shield.redeem', { inputs: ins, outs: [{ to: this.address, value: change }], currency, pubIn: 0, pubOut: amount, pubAsset: assetField(currency) }, { currency, amount, issuer, claim });
    const r = await this.submit('shield.redeem', tx, ins.map(n => n.nf));
    return { ...r, secret, claim };
  }

  /** Эмитент выпускает деньги сразу в закрытый кошелёк получателя: сумма открыта, получатель — нет. */
  async mintTo(to: ShieldedAddress, amount: number, currency: string): Promise<TxResult> {
    const tx = await this.build('shield.mint', { inputs: [], outs: [{ to, value: amount }], currency, pubIn: amount, pubOut: 0, pubAsset: assetField(currency) }, { currency, amount });
    return this.submit('shield.mint', tx, []);
  }

  // ---------- закрытое эскроу ----------
  /** Заблокировать строки: общая часть блокировки плательщика и залога стороны. */
  private async lockLines(signer: KeyPair, type: 'shield.escrow.open' | 'shield.escrow.deposit', extra: Record<string, unknown>,
    o: { escrow: string; currency: string; lines: { payout: number; cap: number; to: ShieldedAddress }[]; min?: number; cond?: { min: number; salt: string }; seal?: boolean }): Promise<TxResult & { openings: LineOpening[] }> {
    if (!o.lines.length || o.lines.length > 4) throw new Error('от 1 до 4 строк');
    const total = o.lines.reduce((s, l) => s + l.cap, 0);
    const picked = await this.pick(total, o.currency);
    return this.withReserved(picked, () => this.lockWith(picked, signer, type, extra, o));
  }
  private async lockWith(picked: OwnNote[], signer: KeyPair, type: 'shield.escrow.open' | 'shield.escrow.deposit', extra: Record<string, unknown>,
    o: { escrow: string; currency: string; lines: { payout: number; cap: number; to: ShieldedAddress }[]; min?: number; cond?: { min: number; salt: string }; seal?: boolean }): Promise<TxResult & { openings: LineOpening[] }> {
    const total = o.lines.reduce((s, l) => s + l.cap, 0);
    const ins = [...picked];
    const asset = assetField(o.currency), esc = escrowField(o.escrow);
    while (ins.length < 2) ins.push({ value: 0, currency: o.currency, rho: rand(), cm: 0n, index: 0, nf: '', spent: false });
    const root = this.leaves.length ? merklePath(this.leaves, 0).root : ZEROS[DEPTH]!;
    const inData = ins.map(n => { const cm = noteCommitment(BigInt(n.value), asset, this.owner, n.rho); return { cm, nf: nullifierOf(this.sk, cm), path: n.value ? merklePath(this.leaves, n.index).path : ZEROS.slice(0, DEPTH), index: n.value ? n.index : 0 }; });
    const change = ins.reduce((s, n) => s + n.value, 0) - total, changeRho = rand();
    const lines = [...o.lines]; while (lines.length < 4) lines.push({ payout: 99, cap: 0, to: this.address });
    const blinds = lines.map(() => rand());
    const lineCm = lines.map((l, i) => lineCommitment(BigInt(l.cap), asset, esc, l.payout, unhex(l.to.owner), this.owner, blinds[i]!));
    const pub: LockInputs = { root: hex(root), nf: [hex(inData[0]!.nf), hex(inData[1]!.nf)], cm_change: hex(noteCommitment(BigInt(change), asset, this.owner, changeRho)),
      line_cm: lineCm.map(hex) as LockInputs['line_cm'], escrow: hex(esc), line_index: lines.map(l => l.payout) as LockInputs['line_index'], total_min: o.min ?? 0,
      cond: hex(o.cond ? condCommitment(BigInt(o.cond.min), asset, unhex(o.cond.salt)) : 0n) };
    const witness = {
      sk: hex(this.sk), asset: hex(asset), in_value: ins.map(n => String(n.value)), in_rho: ins.map(n => hex(n.rho)), in_index: inData.map(d => String(d.index)), in_path: inData.map(d => d.path.map(hex)),
      change_value: String(change), change_rho: hex(changeRho), line_cap: lines.map(l => String(l.cap)), line_owner: lines.map(l => l.to.owner), line_blind: blinds.map(hex),
      cond_min: String(o.cond?.min ?? 0), cond_salt: o.cond?.salt ?? hex(0n),
      root: pub.root, nf: pub.nf, cm_change: pub.cm_change, line_cm: pub.line_cm, escrow: pub.escrow, line_index: pub.line_index.map(String), total_min: String(pub.total_min), cond: pub.cond,
    };
    const notes = [await encryptNote({ value: change, currency: o.currency, rho: hex(changeRho), owner: hex(this.owner) }, this.keys.did)];
    const openings: LineOpening[] = o.lines.map((l, i) => ({ escrow: o.escrow, index: l.payout, cap: l.cap, currency: o.currency, blind: hex(blinds[i]!), recipient: l.to, payer: this.address, cm: hex(lineCm[i]!) }));
    // открытие каждой строки — получателю, зашифровано без его имени
    // seal: false — открытия получателям не отправляются сейчас (их передадут позже, например, при раскрытии заявки)
    const sealedOpenings = o.seal === false ? openings.map(() => null) : await Promise.all(openings.map(op => encryptFor(op, op.recipient.did)));
    const audit = await this.auditOf({ v: 0, kind: 'lock', by: this.keys.did, owner: hex(this.owner), currency: o.currency, escrow: o.escrow, change: { value: change, rho: hex(changeRho) },
      lines: o.lines.map((l, i) => ({ to: l.to.did, owner: l.to.owner, cap: l.cap, index: l.payout, blind: hex(blinds[i]!) })) });
    const txBody = await this.proven('lock', type, signer, witness, b => lockPublic(pub, b), { ...extra, escrow: o.escrow, inputs: pub, notes, openings: sealedOpenings, ...audit });
    // подписывает одноразовый ключ сделки; блокировку плательщика — с доказательством лимита по паспорту
    if (!this.client) throw new Error('кошелёк не подключён');
    const r = type === 'shield.escrow.open' && this.anonymous ? await this.client.sendTx(await this.rateLimited(type, txBody, signer))
      : await this.client.sendTx(signTx(signer, { chain: this.client.chain, type, body: txBody as unknown as Json }));
    if (r.ok) await this.until(() => ins.filter(n => n.value).every(n => this.spent.has(n.nf)));
    return { ...r, openings };
  }

  /**
   * Заблокировать деньги в закрытое эскроу. Подписывает операцию одноразовый ключ плательщика
   * (client подключён с ним). Строки — по выплатам, которые обеспечивает плательщик (lines[i] — выплата i
   * среди них, по порядку плана). Возвращает открытия строк — их получают получатели.
   */
  async lockEscrow(signer: KeyPair, o: { escrow: string; plan: PlanPublic; keys: Record<string, Did>; currency: string; lines: { cap: number; to: ShieldedAddress }[]; cond?: { min: number; salt: string }; seal?: boolean }): Promise<TxResult & { openings: LineOpening[] }> {
    const mine = o.plan.payouts.map((po, i) => ({ po, i })).filter(x => !x.po.from_deposit && !x.po.from_deposits).map(x => x.i);
    if (mine.length !== o.lines.length) throw new Error('строк столько же, сколько выплат плательщика');
    return this.lockLines(signer, 'shield.escrow.open', { plan: o.plan, keys: o.keys }, { escrow: o.escrow, currency: o.currency, lines: o.lines.map((l, k) => ({ ...l, payout: mine[k]! })), ...(o.cond ? { cond: o.cond } : {}), ...(o.seal === false ? { seal: false } : {}) });
  }

  /** Внести залог роли: строки под выплаты, которые она обеспечивает (плата арбитру, страховой взнос, покрытие). */
  /** cond — скрытое условие залога из плана (сумма не меньше, валюта, соль): доказательство показывает, что залог ему отвечает. */
  depositEscrow(signer: KeyPair, o: { escrow: string; role: string; currency: string; lines: { payout: number; cap: number; to: ShieldedAddress }[]; cond?: { min: number; salt: string } }) {
    return this.lockLines(signer, 'shield.escrow.deposit', { role: o.role }, { escrow: o.escrow, currency: o.currency, lines: o.lines, min: o.lines.reduce((s, l) => s + l.cap, 0), ...(o.cond ? { cond: o.cond } : {}) });
  }

  /**
   * Перенести строку, которую мы внесли, в другую сделку (ADR 0094): до четырёх строк назначения (открыть сделку — с
   * планом и ключами, или залог роли), остаток — строкой в исходной. signer — ключ роли в сделке назначения.
   */
  async moveLine(signer: KeyPair, o: { from: { escrow: string; line: number; opening: LineOpening }; to: { escrow: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string };
    lines: { payout: number; cap: number; to: ShieldedAddress }[]; cond?: { min: number; salt: string } }): Promise<TxResult & { openings: LineOpening[]; rem: LineOpening }> {
    if (!this.client) throw new Error('кошелёк не подключён');
    if (!o.lines.length || o.lines.length > 4) throw new Error('от 1 до 4 строк');
    const op = o.from.opening;
    if (op.payer.owner !== hex(this.owner)) throw new Error('переносить строку может только тот, кто её внёс');
    const moved = o.lines.reduce((s, l) => s + l.cap, 0);
    if (moved > op.cap) throw new Error(`в строке ${op.cap}, перенести ${moved} нельзя`);
    const asset = assetField(op.currency), esc = escrowField(o.to.escrow), srcEsc = escrowField(op.escrow);
    const lines = [...o.lines]; while (lines.length < 4) lines.push({ payout: 99, cap: 0, to: this.address });
    const blinds = lines.map(() => rand()), remBlind = rand(), rem = op.cap - moved;
    const lineCm = lines.map((l, i) => lineCommitment(BigInt(l.cap), asset, esc, l.payout, unhex(l.to.owner), this.owner, blinds[i]!));
    const remCm = lineCommitment(BigInt(rem), asset, srcEsc, op.index, unhex(op.recipient.owner), this.owner, remBlind);
    const pub: MoveInputs = { src_escrow: hex(srcEsc), src_index: op.index, src_line_cm: op.cm, rem_cm: hex(remCm), escrow: hex(esc), line_cm: lineCm.map(hex) as MoveInputs['line_cm'],
      line_index: lines.map(l => l.payout) as MoveInputs['line_index'], total_min: moved, cond: hex(o.cond ? condCommitment(BigInt(o.cond.min), asset, unhex(o.cond.salt)) : 0n) };
    const witness = {
      sk: hex(this.sk), asset: hex(asset), cap: String(op.cap), recipient: op.recipient.owner, blind: op.blind, rem_blind: hex(remBlind),
      line_cap: lines.map(l => String(l.cap)), line_owner: lines.map(l => l.to.owner), line_blind: blinds.map(hex), cond_min: String(o.cond?.min ?? 0), cond_salt: o.cond?.salt ?? hex(0n),
      src_escrow: pub.src_escrow, src_index: String(pub.src_index), src_line_cm: pub.src_line_cm, rem_cm: pub.rem_cm, escrow: pub.escrow, line_cm: pub.line_cm,
      line_index: pub.line_index.map(String), total_min: String(pub.total_min), cond: pub.cond,
    };
    const openings: LineOpening[] = o.lines.map((l, i) => ({ escrow: o.to.escrow, index: l.payout, cap: l.cap, currency: op.currency, blind: hex(blinds[i]!), recipient: l.to, payer: this.address, cm: hex(lineCm[i]!) }));
    const remOp: LineOpening = { escrow: op.escrow, index: op.index, cap: rem, currency: op.currency, blind: hex(remBlind), recipient: op.recipient, payer: this.address, cm: hex(remCm) };
    const audit = await this.auditOf({ v: 0, kind: 'move', by: this.keys.did, owner: hex(this.owner), currency: op.currency, escrow: o.to.escrow, from: { escrow: op.escrow, cm: op.cm },
      rem: { value: rem, blind: hex(remBlind) }, lines: o.lines.map((l, i) => ({ to: l.to.did, owner: l.to.owner, cap: l.cap, index: l.payout, blind: hex(blinds[i]!) })) } as unknown as AuditPayload);
    const body = await this.proven('move', 'shield.escrow.move', signer, witness, b => movePublic(pub, b), { from: { escrow: op.escrow, line: o.from.line }, escrow: o.to.escrow, ...(o.to.plan ? { plan: o.to.plan, keys: o.to.keys } : { role: o.to.role }), inputs: pub,
      openings: await Promise.all(openings.map(x => encryptFor(x, x.recipient.did))), rem_opening: await encryptFor(remOp, remOp.recipient.did), ...audit });
    const r = await this.client.sendTx(signTx(signer, { chain: this.client.chain, type: 'shield.escrow.move', body: body as unknown as Json }));
    return { ...r, openings, rem: remOp };
  }

  /**
   * Трата по доверенности (ADR 0097): мы — получатель строки, выплата которой допускает трату получателем
   * (`move.delegate`); переносим её в сделку назначения, как плательщик при переносе строки. Деньги остаются
   * плательщика: строки назначения и остаток — его (возврат придёт ему); открытия — получателям и ему.
   */
  async spendLine(signer: KeyPair, o: { from: { escrow: string; line: number; opening: LineOpening }; to: { escrow: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string };
    lines: { payout: number; cap: number; to: ShieldedAddress }[]; cond?: { min: number; salt: string } }): Promise<TxResult & { openings: LineOpening[]; rem: LineOpening }> {
    if (!this.client) throw new Error('кошелёк не подключён');
    if (!o.lines.length || o.lines.length > 4) throw new Error('от 1 до 4 строк');
    const op = o.from.opening;
    if (op.recipient.owner !== hex(this.owner)) throw new Error('тратить строку может только её получатель');
    const moved = o.lines.reduce((s, l) => s + l.cap, 0);
    if (moved > op.cap) throw new Error(`в строке ${op.cap}, потратить ${moved} нельзя`);
    const owner = unhex(op.payer.owner);
    const asset = assetField(op.currency), esc = escrowField(o.to.escrow), srcEsc = escrowField(op.escrow);
    const lines = [...o.lines]; while (lines.length < 4) lines.push({ payout: 99, cap: 0, to: this.address });
    const blinds = lines.map(() => rand()), remBlind = rand(), rem = op.cap - moved;
    const lineCm = lines.map((l, i) => lineCommitment(BigInt(l.cap), asset, esc, l.payout, unhex(l.to.owner), owner, blinds[i]!));
    const remCm = lineCommitment(BigInt(rem), asset, srcEsc, op.index, unhex(op.recipient.owner), owner, remBlind);
    const pub: MoveInputs = { src_escrow: hex(srcEsc), src_index: op.index, src_line_cm: op.cm, rem_cm: hex(remCm), escrow: hex(esc), line_cm: lineCm.map(hex) as MoveInputs['line_cm'],
      line_index: lines.map(l => l.payout) as MoveInputs['line_index'], total_min: moved, cond: hex(o.cond ? condCommitment(BigInt(o.cond.min), asset, unhex(o.cond.salt)) : 0n) };
    const witness = {
      sk: hex(this.sk), owner: op.payer.owner, asset: hex(asset), cap: String(op.cap), recipient: op.recipient.owner, blind: op.blind, rem_blind: hex(remBlind),
      line_cap: lines.map(l => String(l.cap)), line_owner: lines.map(l => l.to.owner), line_blind: blinds.map(hex), cond_min: String(o.cond?.min ?? 0), cond_salt: o.cond?.salt ?? hex(0n),
      src_escrow: pub.src_escrow, src_index: String(pub.src_index), src_line_cm: pub.src_line_cm, rem_cm: pub.rem_cm, escrow: pub.escrow, line_cm: pub.line_cm,
      line_index: pub.line_index.map(String), total_min: String(pub.total_min), cond: pub.cond,
    };
    const openings: LineOpening[] = o.lines.map((l, i) => ({ escrow: o.to.escrow, index: l.payout, cap: l.cap, currency: op.currency, blind: hex(blinds[i]!), recipient: l.to, payer: op.payer, cm: hex(lineCm[i]!) }));
    const remOp: LineOpening = { escrow: op.escrow, index: op.index, cap: rem, currency: op.currency, blind: hex(remBlind), recipient: op.recipient, payer: op.payer, cm: hex(remCm) };
    const audit = await this.auditOf({ v: 0, kind: 'spend', by: this.keys.did, owner: op.payer.owner, currency: op.currency, escrow: o.to.escrow, from: { escrow: op.escrow, cm: op.cm },
      rem: { value: rem, blind: hex(remBlind) }, lines: o.lines.map((l, i) => ({ to: l.to.did, owner: l.to.owner, cap: l.cap, index: l.payout, blind: hex(blinds[i]!) })) } as unknown as AuditPayload);
    const body = await this.proven('spend', 'shield.escrow.spend', signer, witness, b => movePublic(pub, b), { from: { escrow: op.escrow, line: o.from.line }, escrow: o.to.escrow, ...(o.to.plan ? { plan: o.to.plan, keys: o.to.keys } : { role: o.to.role }), inputs: pub,
      openings: await Promise.all(openings.map(x => encryptFor(x, x.recipient.did))), rem_opening: await encryptFor(remOp, remOp.recipient.did),
      payer_openings: await Promise.all(openings.map(x => encryptFor(x, op.payer.did))), rem_payer_opening: await encryptFor(remOp, op.payer.did), ...audit });
    const r = await this.client.sendTx(signTx(signer, { chain: this.client.chain, type: 'shield.escrow.spend', body: body as unknown as Json }));
    return { ...r, openings, rem: remOp };
  }

  /**
   * Скрытый перенос (ADR 0095): строку, которую факт исходной сделки превратил в лист дерева записей, перенести в
   * сделку назначения (to: условия terms и соль из факта; открыть — план и ключи, или залог роли), не называя исходную
   * сделку. back — после срока: всё записью себе (назначение знать не нужно: to = null, хеш — из листа). Остаток — записью себе.
   */
  async moveHidden(signer: KeyPair, o: { opening: LineOpening; leaf: { index: number; until: number; commit: string }; to: { escrow: string; terms: string; salt: string; plan?: PlanPublic; keys?: Record<string, Did>; role?: string } | null;
    lines: { payout: number; cap: number; to: ShieldedAddress }[]; cond?: { min: number; salt: string }; back?: boolean }): Promise<TxResult & { openings: LineOpening[] }> {
    if (!this.client) throw new Error('кошелёк не подключён');
    const op = o.opening;
    if (op.payer.owner !== hex(this.owner)) throw new Error('переносить строку может только тот, кто её внёс');
    if (o.back ? o.lines.length || o.to : (!o.lines.length || o.lines.length > 4 || !o.to)) throw new Error(o.back ? 'назад — без строк и назначения' : 'от 1 до 4 строк и назначение');
    const to = o.to ?? { escrow: '', terms: '', salt: hex(0n) };
    const moved = o.lines.reduce((s, l) => s + l.cap, 0);
    if (moved > op.cap) throw new Error(`в строке ${op.cap}, перенести ${moved} нельзя`);
    await this.until(() => this.leaves[o.leaf.index] !== undefined);
    const asset = assetField(op.currency), esc = o.back ? 0n : escrowField(to.escrow);
    const commit = unhex(o.leaf.commit);
    if (!o.back && moveCommit(to.escrow, to.terms, unhex(to.salt)) !== commit) throw new Error('назначение — не то, что за хешем факта');
    if (this.leaves[o.leaf.index] !== moveLeaf(unhex(op.cm), commit, o.leaf.until)) throw new Error('лист в дереве — не эта строка и не это назначение');
    const { path, root } = merklePath(this.leaves, o.leaf.index);
    const lines = [...o.lines]; while (lines.length < 4) lines.push({ payout: 99, cap: 0, to: this.address });
    const blinds = lines.map(() => rand()), remRho = rand(), rem = op.cap - moved;
    const lineCm = lines.map((l, i) => lineCommitment(BigInt(l.cap), asset, esc, l.payout, unhex(l.to.owner), this.owner, blinds[i]!));
    const remCm = noteCommitment(BigInt(rem), asset, this.owner, remRho);
    const pub: MoveOutInputs = { root: hex(root), nf: hex(moveNullifier(this.sk, unhex(op.cm))), escrow: hex(esc), terms: hex(o.back ? 0n : escrowField(to.terms)), until: o.leaf.until, back: o.back ? 1 : 0,
      line_cm: lineCm.map(hex) as MoveOutInputs['line_cm'], line_index: lines.map(l => l.payout) as MoveOutInputs['line_index'], total_min: moved,
      cond: hex(o.cond ? condCommitment(BigInt(o.cond.min), asset, unhex(o.cond.salt)) : 0n), rem_cm: hex(remCm) };
    const witness = {
      sk: hex(this.sk), asset: hex(asset), cap: String(op.cap), src_escrow: hex(escrowField(op.escrow)), src_index: String(op.index), recipient: op.recipient.owner, blind: op.blind,
      index: String(o.leaf.index), path: path.map(hex), line_cap: lines.map(l => String(l.cap)), line_owner: lines.map(l => l.to.owner), line_blind: blinds.map(hex),
      cond_min: String(o.cond?.min ?? 0), cond_salt: o.cond?.salt ?? hex(0n), rem_rho: hex(remRho), salt: to.salt, commit: hex(commit),
      root: pub.root, nf: pub.nf, escrow: pub.escrow, terms: pub.terms, until: String(pub.until), back: String(pub.back), line_cm: pub.line_cm, line_index: pub.line_index.map(String),
      total_min: String(pub.total_min), cond: pub.cond, rem_cm: pub.rem_cm,
    };
    const openings: LineOpening[] = o.lines.map((l, i) => ({ escrow: to.escrow, index: l.payout, cap: l.cap, currency: op.currency, blind: hex(blinds[i]!), recipient: l.to, payer: this.address, cm: hex(lineCm[i]!) }));
    const audit = await this.auditOf({ v: 0, kind: 'move', by: this.keys.did, owner: hex(this.owner), currency: op.currency, escrow: o.back ? null : to.escrow, from: { escrow: op.escrow, cm: op.cm },
      change: { value: rem, rho: hex(remRho) }, lines: o.lines.map((l, i) => ({ to: l.to.did, owner: l.to.owner, cap: l.cap, index: l.payout, blind: hex(blinds[i]!) })) } as unknown as AuditPayload);
    const body = await this.proven('moveout', 'shield.move.out', signer, witness, b => moveOutPublic(pub, b), { ...(o.back ? {} : { escrow: to.escrow }), ...(o.back ? {} : to.plan ? { plan: to.plan, keys: to.keys } : to.role !== undefined ? { role: to.role } : {}), inputs: pub,
      openings: await Promise.all(openings.map(x => encryptFor(x, x.recipient.did))), rem_note: await encryptNote({ value: rem, currency: op.currency, rho: hex(remRho), owner: hex(this.owner) }, this.keys.did), ...audit });
    const r = await this.client.sendTx(signTx(signer, { chain: this.client.chain, type: 'shield.move.out', body: body as unknown as Json }));
    if (r.ok && rem > 0) await this.until(() => [...this.notes.values()].some(n => n.cm === remCm));
    return { ...r, openings };
  }

  /** Получатель проверяет до отгрузки: открытие сходится со строкой в сети — деньги действительно заблокированы для него. */
  static checkOpening(op: LineOpening, lineCm: string): boolean {
    return hex(lineCommitment(BigInt(op.cap), assetField(op.currency), escrowField(op.escrow), op.index, unhex(op.recipient.owner), unhex(op.payer.owner), unhex(op.blind))) === lineCm;
  }

  /**
   * Забрать строку: выплата (mode 0) — получателю, остаток плательщику; возврат (mode 1) — всё плательщику.
   * Забрать может тот, у кого открытие строки; кому уйдут деньги, зашито в строке.
   */
  /** tax — выплата облагается налогом в сделке (ADR 0099): нынешняя таблица ставок сети (/tax); налог уходит казне. */
  async claimLine(signer: KeyPair, o: { opening: LineOpening; line: number; mode: 0 | 1; src?: { value: number; blind: string }; tax?: TaxRate[] }): Promise<TxResult> {
    if (!this.client) throw new Error('кошелёк не подключён');
    const client = this.client;
    const op = o.opening, asset = assetField(op.currency);
    let pay = op.cap;
    if (o.mode === 0 && o.src) pay = Math.min(op.cap, o.src.value);
    if (o.mode === 1) pay = 0;
    const rest = op.cap - pay, rhoPay = rand(), rhoRest = rand(), rhoTax = rand();
    const rate = o.tax?.find(r => r.currency === op.currency);
    const tax = o.tax && rate ? taxOf(pay, rate.bp) : 0;
    const net = pay - tax;
    const srcCm = o.mode === 0 && o.src ? hex(amountCommitment(BigInt(o.src.value), unhex(o.src.blind))) : hex(0n);
    const pub: ClaimInputs = { escrow: hex(escrowField(op.escrow)), index: op.index, line_cm: op.cm, mode: o.mode, src_cm: srcCm,
      cm_pay: hex(noteCommitment(BigInt(net), asset, unhex(op.recipient.owner), rhoPay)), cm_rest: hex(noteCommitment(BigInt(rest), asset, unhex(op.payer.owner), rhoRest)) };
    const priv = {
      cap: String(op.cap), asset: hex(asset), recipient: op.recipient.owner, payer: op.payer.owner, blind: op.blind,
      src_value: String(o.mode === 0 && o.src ? o.src.value : 0), src_blind: o.mode === 0 && o.src ? o.src.blind : hex(0n), rho_pay: hex(rhoPay), rho_rest: hex(rhoRest),
      escrow: pub.escrow, index: String(op.index), line_cm: pub.line_cm, mode: String(o.mode), src_cm: pub.src_cm, cm_pay: pub.cm_pay, cm_rest: pub.cm_rest,
    };
    const treasury = rate ? { did: rate.treasury, owner: rate.owner } : null;
    let circuit: CircuitName = 'claim', witness: Record<string, unknown> = priv, publicOf = (b: string) => claimPublic(pub, b), inputs: ClaimInputs | ClaimTaxInputs = pub;
    if (o.tax) {
      const t = taxTable(o.tax);
      const tp: ClaimTaxInputs = { ...pub, tax_cm: hex(taxCommitment(o.tax)), cm_tax: hex(noteCommitment(BigInt(tax), asset, treasury ? unhex(treasury.owner) : 0n, rhoTax)) };
      circuit = 'claimtax'; witness = { ...priv, tax_assets: t.assets.map(hex), tax_bps: t.bps.map(String), tax_owners: t.owners.map(hex), rho_tax: hex(rhoTax), tax_cm: tp.tax_cm, cm_tax: tp.cm_tax }; publicOf = b => claimTaxPublic(tp, b);
      inputs = tp;
    }
    const notes = [await encryptNote({ value: net, currency: op.currency, rho: hex(rhoPay), owner: op.recipient.owner }, op.recipient.did),
      await encryptNote({ value: rest, currency: op.currency, rho: hex(rhoRest), owner: op.payer.owner }, op.payer.did)];
    // запись налога — казне (её кошелёк откроет); налога нет (возврат, валюты нет в таблице) — запись нулевая, себе
    if (o.tax) notes.push(await encryptNote({ value: tax, currency: op.currency, rho: hex(rhoTax), owner: treasury?.owner ?? hex(0n) }, treasury?.did ?? this.keys.did));
    const audit = await this.auditOf({ v: 0, kind: 'claim', by: this.keys.did, currency: op.currency, escrow: op.escrow,
      pay: { to: op.recipient.did, owner: op.recipient.owner, value: net, rho: hex(rhoPay) }, rest: { to: op.payer.did, owner: op.payer.owner, value: rest, rho: hex(rhoRest) },
      ...(o.tax ? { tax: { to: treasury?.did ?? this.keys.did, owner: treasury?.owner ?? hex(0n), value: tax, rho: hex(rhoTax) } } : {}) });
    const body = await this.proven(circuit, 'shield.escrow.claim', signer, witness, publicOf, { escrow: op.escrow, line: o.line, inputs, notes, ...audit });
    return client.sendTx(signTx(signer, { chain: client.chain, type: 'shield.escrow.claim', body: body as unknown as Json }));
  }

  /** Дождаться, пока кошелёк разберёт все уже полученные записи. */
  flush(): Promise<void> { return this.queue; }

  /** Дождаться условия по кошельку (проверяется после каждой новой записи из сети). */
  waitUntil(cond: () => boolean): Promise<void> { return this.until(cond); }

  /** Дождаться, пока на закрытом счёте будет не меньше суммы (по событиям сети). */
  waitBalance(currency: string, min: number) { return this.until(() => this.balance(currency) >= min); }
}

export type { HashId };

/** Ключи метки у органов: каждый орган отдаёт ключ только самому человеку (did — подпись конверта), запечатанным для него. */
export function fetchTagKeys(keys: KeyPair) {
  return (j: Jurisdiction) => Promise.all(j.members.map(async m => {
    if (!m.url) throw new Error(`у органа ${m.name} нет адреса: ключ метки не получить`);
    const res = await request(new HttpChannel(m.url), keys, createEnvelope(keys, { to: m.did, type: MT_AUDIT_TAGKEY, body: {} }), MT_AUDIT_TAGKEY);
    const s = (res.body as { sealed?: unknown } | null)?.sealed;
    if (!isSealed(s)) throw new Error('ключ метки должен быть запечатан');
    return ((await unseal(s, keys)) as { key: string }).key;
  }));
}
