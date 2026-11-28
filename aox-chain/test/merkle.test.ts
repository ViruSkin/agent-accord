// Корень состояния — разреженное дерево Меркла (spec 12 §Корень состояния).
import { describe, expect, test } from 'bun:test';
import { generateKeyPair } from 'aox-core';
import { genesisState, buildBlock, signTx, stateRoot, stateLeaves, stateProof, verifyStateProof, type State } from '../src/index.ts';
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
});
