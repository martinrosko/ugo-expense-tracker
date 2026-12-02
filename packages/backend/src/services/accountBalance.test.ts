import { test } from 'node:test'
import assert from 'node:assert/strict'
import { balanceOn, endOfDay, reconciliationSteps, type AccountMovements } from './accountBalance.js'

const mv = (date: string, delta: number) => ({ on: new Date(`${date}T12:00:00Z`), delta })
const cp = (id: string, date: string, observed: number) => ({ id, on: endOfDay(date), observed })

const base = (over: Partial<AccountMovements> = {}): AccountMovements => ({
  initial: 100,
  moves: [mv('2026-11-02', -30), mv('2026-11-10', 50)],
  checkpoints: [],
  ...over,
})

test('without checkpoints the balance is the initial balance plus all movements', () => {
  assert.equal(balanceOn(base()), 120)
  assert.equal(balanceOn(base(), endOfDay('2026-11-05')), 70)
})

test('a checkpoint replaces everything before it', () => {
  const m = base({ checkpoints: [cp('c1', '2026-11-05', 200)] })
  assert.equal(balanceOn(m), 250)
  assert.equal(balanceOn(m, endOfDay('2026-11-04')), 70)
})

test('movements on the checkpoint day are covered by the checkpoint', () => {
  const m = base({ moves: [mv('2026-11-05', -10)], checkpoints: [cp('c1', '2026-11-05', 200)] })
  assert.equal(balanceOn(m), 200)
})

test('a back-dated transaction shrinks the unexplained difference', () => {
  const checkpoints = [cp('c1', '2026-11-30', 140)]
  assert.equal(reconciliationSteps(base({ checkpoints }))[0].unexplained, 20)
  const withMissing = base({ moves: [...base().moves, mv('2026-11-15', 20)], checkpoints })
  assert.equal(reconciliationSteps(withMissing)[0].unexplained, 0)
})

test('each step is measured from the previous checkpoint', () => {
  const m = base({ checkpoints: [cp('c1', '2026-11-05', 80), cp('c2', '2026-11-30', 140)] })
  const [first, second] = reconciliationSteps(m)
  assert.equal(first.unexplained, 10)
  assert.equal(second.unexplained, 10)
})
