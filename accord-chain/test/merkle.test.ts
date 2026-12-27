// Корень состояния — разреженное дерево Меркла (spec 12 §Корень состояния).
import { describe, expect, test } from 'bun:test';
import { generateKeyPair } from 'accord-core';
import { genesisState, buildBlock, signTx, stateRoot, stateLeaves, stateProof, verifyStateProof, trackState, type State } from '../src/index.ts';
import { world } from './helpers.ts';

function rich(): State {
  const { g, issuerA, verifier } = world(4, Date.parse('2026-11-28T09:00:00Z'));
  let s = genesisState(g);
  const a = generateKeyPair(), b = generateKeyPair();
  const tx = (k: typeof a, type: never, body: unknown, at: number) => signTx(k, { chain: g.chain, type, body: body as never, at });
  const T = g.time;
  s = buildBlock(s, [tx(verifier, 'reserve.attest' as never, { issuer: issuerA.did, currency: 'RUB', amount: 1_000_000, until: T + 1e9 }, T + 1),
    tx(issuerA, 'issue' as never, { currency: 'RUB', amount: 5000, to: a.did }, T + 2), tx(a, 'transfer' as never, { currency: 'RUB', amount: 700, to: b.did }, T + 3)], T + 10, verifier.did).exec.state;
  (s as State & { _a: string })._a = a.did;
  return s;
}

describe('корень состояния', () => {
  test('не зависит от порядка ключей в хранилище, меняется от любой суммы', () => {
    const s = rich();
    const a = (s as unknown as { _a: string })._a; delete (s as unknown as { _a?: string })._a;
    const r = stateRoot(s);
    const reordered = Object.fromEntries(Object.entries(s).reverse()) as unknown as State;
    expect(stateRoot({ ...reordered, balances: Object.fromEntries(Object.entries(s.balances).reverse()) })).toBe(r);
    const t = structuredClone(s); t.balances[a]!.RUB! += 1;
    expect(stateRoot(t)).not.toBe(r);
    expect(stateRoot({ ...s, last: 'sha256:' + '1'.repeat(64) as never })).toBe(r);   // last — не в корне
  });

  test('доказательство остатка и отсутствия; подделка не проходит', () => {
    const s = rich();
    const a = (s as unknown as { _a: string })._a; delete (s as unknown as { _a?: string })._a;
    const root = stateRoot(s);
    const p = stateProof(s, ['balance', a, 'RUB']);
    expect(p.value).toBe(4300);
    expect(verifyStateProof(root, p)).toBe(true);
    expect(verifyStateProof(root, { ...p, value: 1_000_000 })).toBe(false);       // узел соврал о сумме
    const none = stateProof(s, ['balance', a, 'USD']);
    expect(none.value).toBeNull();
    expect(verifyStateProof(root, none)).toBe(true);
    expect(verifyStateProof(root, { key: p.key, siblings: p.siblings, value: null })).toBe(false);   // «нет у вас денег» — не доказать
    // все листья доказываются
    for (const l of stateLeaves(s).slice(0, 30)) expect(verifyStateProof(root, stateProof(s, l.k))).toBe(true);
  });

  test('новое поле состояния без правила — ошибка, а не тихий пропуск', () => {
    const s = rich(); delete (s as unknown as { _a?: string })._a;
    expect(() => stateRoot({ ...s, extra: 1 } as unknown as State)).toThrow(/не входит в корень/);
  });

  test('хранимое дерево: после случайных правок корень и доказательства — как при пересчёте всех листьев', () => {
    const W2 = world(4, 1_800_000_000_000);
    const s = genesisState(W2.g);
    stateRoot(s);                                             // дерево построено и хранится
    let seed = 7; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const full = (x: State) => stateRoot(structuredClone(x));  // копия без хранимого дерева — пересчёт с нуля
    const dids = Array.from({ length: 40 }, (_, i) => 'did:accord:z' + 'k'.repeat(30) + i);
    for (let round = 0; round < 60; round++) {
      const p = trackState(s);
      for (let j = 0; j < 8; j++) {
        const d = dids[rnd(dids.length)]!;
        switch (rnd(9)) {
          case 0: (p.balances[d] ??= {})[['THB', 'RUB', 'USD'][rnd(3)]!] = 1 + rnd(1000); break;
          case 1: if (p.balances[d]) delete p.balances[d]![Object.keys(p.balances[d]!)[0] ?? 'THB']; break;
          case 2: delete p.balances[d]; break;
          case 3: p.seen['sha256:' + rnd(50)] = rnd(1e6); break;
          case 4: p.seen = Object.fromEntries(Object.entries(p.seen).filter(() => rnd(2) === 0)); break;   // поле заменили целиком
          case 5: p.members.leaves.push('0x' + rnd(1e6).toString(16)); break;
          case 6: p.members.leaves.length = Math.max(0, p.members.leaves.length - 1 - rnd(3)); break;
          case 7: p.pool.nullifiers['n' + rnd(30)] = true; if (rnd(3) === 0) p.pool.size++; break;
          case 8: { const st = Object.values(p.stakes)[0]; if (st) st.amount++; else p.stakes['x' + rnd(5)] = { id: 'x', party: d as never, beneficiary: d as never, amount: 1, currency: 'THB', purpose: 'p', at: 0, state: 'locked' }; } break;
        }
      }
      s.time += 1;                                            // одиночные листья — без учёта, пересчитываются всегда
      const r = stateRoot(s);
      expect(r).toBe(full(s));
      const k = stateLeaves(s)[rnd(stateLeaves(s).length)]!.k;
      expect(verifyStateProof(r, stateProof(s, k))).toBe(true);
      expect(verifyStateProof(r, stateProof(s, ['balance', 'did:accord:нет', 'THB']))).toBe(true);
    }
  });
});
