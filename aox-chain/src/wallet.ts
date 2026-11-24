// Закрытый кошелёк: записи, доказательства, переводы без раскрытия сумм и сторон. ADR 0009 п. 18
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, utf8, type Did, type HashId, type Json, type KeyPair } from 'aox-core';
import { assetField, bindField, DEPTH, fieldOf, hex, merklePath, noteCommitment, nullifierOf, ownerOf, prove, unhex, ZEROS, type PublicInputs } from './zk.ts';
import { decryptNote, encryptNote, type NoteCipher } from './notes.ts';
import type { ChainClient, TxResult } from './client.ts';
import type { TxType } from './tx.ts';

/** Закрытый адрес: did (для шифрования записи) и владелец записи (поле). Передаётся плательщику напрямую. */
export interface ShieldedAddress { did: Did; owner: string }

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

  constructor(readonly keys: KeyPair) {
    // ключ трат выводится из ключа AOX: один ключ человека — и подписи, и закрытый кошелёк
    this.sk = fieldOf(sha256(concat(keys.secretKey, utf8('aox/shielded/sk/v0'))));
    this.owner = ownerOf(this.sk);
  }
  get address(): ShieldedAddress { return { did: this.keys.did, owner: hex(this.owner) }; }

  /** Подключить к клиенту сети: снимок записей, затем каждая новая запись по подписке. */
  async attach(client: ChainClient) {
    this.client = client;
    const initial = client.pool;
    client.on(e => { if (e.kind === 'pool') this.enqueue(e.outputs as never, e.nullifiers as string[]); });
    this.enqueue(initial.outputs as never, initial.nullifiers);
    await this.queue;
  }

  private enqueue(outputs: { index: number; cm: string; note: NoteCipher }[], nullifiers: string[]) {
    this.queue = this.queue.then(() => this.ingest(outputs, nullifiers)).catch(() => { /* испорченная запись не ломает кошелёк */ }).then(() => { for (const w of [...this.waiters]) w(); });
  }

  private async ingest(outputs: { index: number; cm: string; note: NoteCipher }[], nullifiers: string[]) {
    for (const o of outputs) {
      this.leaves[o.index] = unhex(o.cm);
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

  unspent(currency: string): OwnNote[] { return [...this.notes.values()].filter(n => !n.spent && n.currency === currency).sort((a, b) => b.value - a.value); }
  balance(currency: string): number { return this.unspent(currency).reduce((s, n) => s + n.value, 0); }

  // ---------- построение операции ----------
  private async build(o: { inputs: OwnNote[]; outs: { to: ShieldedAddress; value: number }[]; currency: string; pubIn: number; pubOut: number; pubAsset: bigint; binding: bigint }) {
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
      pub_in: o.pubIn, pub_out: o.pubOut, asset: hex(o.pubAsset), binding: hex(o.binding) };
    const witness = {
      sk: hex(this.sk), asset: hex(asset),
      in_value: ins.map(n => String(n.value)), in_rho: ins.map(n => hex(n.rho)), in_index: inData.map(d => String(d.index)), in_path: inData.map(d => d.path.map(hex)),
      out_value: outs.map(x => String(x.value)), out_owner: outs.map(x => x.to.owner), out_rho: outData.map(x => hex(x.rho)),
      root: pub.root, nf: pub.nf, cm: pub.cm, pub_in: String(o.pubIn), pub_out: String(o.pubOut), pub_asset: pub.asset, binding: pub.binding,
    };
    const proof = await prove(witness, pub);
    const notes = await Promise.all(outData.map(x => encryptNote({ value: x.value, currency: o.currency, rho: hex(x.rho), owner: x.to.owner }, x.to.did)));
    return { proof, inputs: pub, notes };
  }

  private async submit(type: TxType, body: Record<string, unknown>, spentNfs: string[]): Promise<TxResult> {
    if (!this.client) throw new Error('кошелёк не подключён');
    const r = await this.client.send(type, body as unknown as Json);
    if (r.ok) await this.until(() => spentNfs.every(nf => this.spent.has(nf)));
    return r;
  }

  /** Подобрать до двух записей на сумму; если не хватает двух — сначала объединить свои записи. */
  private async pick(amount: number, currency: string): Promise<OwnNote[]> {
    for (;;) {
      const u = this.unspent(currency);
      if (u.reduce((s, n) => s + n.value, 0) < amount) throw new Error(`в закрытом кошельке недостаточно ${currency}`);
      if (u[0]!.value >= amount) return [u[0]!];
      if (u[0]!.value + u[1]!.value >= amount) return [u[0]!, u[1]!];
      const [a, b] = [u[0]!, u[1]!];
      const tx = await this.build({ inputs: [a, b], outs: [{ to: this.address, value: a.value + b.value }], currency, pubIn: 0, pubOut: 0, pubAsset: 0n, binding: 0n });
      const r = await this.submit('shield.transfer', tx, [a.nf, b.nf]);
      if (!r.ok) throw new Error(`объединение записей: ${r.error}`);
    }
  }

  /** Закрытый перевод: сумма, отправитель записи и получатель не видны никому, кроме сторон. */
  async send(to: ShieldedAddress, amount: number, currency: string): Promise<TxResult> {
    const ins = await this.pick(amount, currency);
    const change = ins.reduce((s, n) => s + n.value, 0) - amount;
    const tx = await this.build({ inputs: ins, outs: [{ to, value: amount }, { to: this.address, value: change }], currency, pubIn: 0, pubOut: 0, pubAsset: 0n, binding: 0n });
    return this.submit('shield.transfer', tx, ins.map(n => n.nf));
  }

  /** С открытого счёта в закрытый кошелёк. */
  async deposit(amount: number, currency: string): Promise<TxResult> {
    const tx = await this.build({ inputs: [], outs: [{ to: this.address, value: amount }], currency, pubIn: amount, pubOut: 0, pubAsset: assetField(currency), binding: 0n });
    return this.submit('shield.deposit', { ...tx, currency, amount }, []);
  }

  /** Из закрытого кошелька на открытый счёт (свой или чужой). */
  async withdraw(to: Did, amount: number, currency: string): Promise<TxResult> {
    const ins = await this.pick(amount, currency);
    const change = ins.reduce((s, n) => s + n.value, 0) - amount;
    const tx = await this.build({ inputs: ins, outs: [{ to: this.address, value: change }], currency, pubIn: 0, pubOut: amount, pubAsset: assetField(currency), binding: bindField(`withdraw:${to}`) });
    return this.submit('shield.withdraw', { ...tx, currency, amount, to }, ins.map(n => n.nf));
  }

  /**
   * Погасить у эмитента. В сети держатель не назван; эмитенту он предъявляет secret вне сети:
   * sha256(secret) = claim из операции.
   */
  async redeem(issuer: Did, amount: number, currency: string): Promise<TxResult & { secret: string; claim: string }> {
    const ins = await this.pick(amount, currency);
    const change = ins.reduce((s, n) => s + n.value, 0) - amount;
    const secretBytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = Buffer.from(secretBytes).toString('hex'), claim = Buffer.from(sha256(secretBytes)).toString('hex');
    const tx = await this.build({ inputs: ins, outs: [{ to: this.address, value: change }], currency, pubIn: 0, pubOut: amount, pubAsset: assetField(currency), binding: bindField(`redeem:${issuer}:${claim}`) });
    const r = await this.submit('shield.redeem', { ...tx, currency, amount, issuer, claim }, ins.map(n => n.nf));
    return { ...r, secret, claim };
  }

  /** Эмитент выпускает деньги сразу в закрытый кошелёк получателя: сумма открыта, получатель — нет. */
  async mintTo(to: ShieldedAddress, amount: number, currency: string): Promise<TxResult> {
    const tx = await this.build({ inputs: [], outs: [{ to, value: amount }], currency, pubIn: amount, pubOut: 0, pubAsset: assetField(currency), binding: 0n });
    return this.submit('shield.mint', { ...tx, currency, amount }, []);
  }

  /** Дождаться, пока на закрытом счёте будет не меньше суммы (по событиям сети). */
  waitBalance(currency: string, min: number) { return this.until(() => this.balance(currency) >= min); }
}

export type { HashId };
