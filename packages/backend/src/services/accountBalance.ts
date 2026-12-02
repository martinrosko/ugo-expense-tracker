import type { Prisma } from '@prisma/client'

type Client = Prisma.TransactionClient

export type Movement = { on: Date; delta: number }
/** The bank's balance at the end of the day `on`, as observed by the user */
export type Checkpoint = { id: string; on: Date; observed: number }
export type AccountMovements = { initial: number; moves: Movement[]; checkpoints: Checkpoint[] }
export type ReconciliationStep = Checkpoint & { unexplained: number }

const byDate = (a: Checkpoint, b: Checkpoint) => a.on.getTime() - b.on.getTime()

/** A reconciliation covers the whole day it is entered for. */
export const endOfDay = (date: string) => new Date(`${date}T23:59:59.999Z`)

/** Balance after everything up to `cutoff`: the latest checkpoint then the movements after it, else the initial balance plus all movements. */
export function balanceOn(m: AccountMovements, cutoff?: Date): number {
  const base = m.checkpoints.filter((c) => !cutoff || c.on <= cutoff).sort(byDate).at(-1)
  let balance = base ? base.observed : m.initial
  for (const mv of m.moves) {
    if ((!base || mv.on > base.on) && (!cutoff || mv.on <= cutoff)) balance += mv.delta
  }
  return Math.round(balance * 10000) / 10000
}

/** Per checkpoint, how far the observed balance is from what the tracked movements explain; shrinks as missing transactions are added. */
export function reconciliationSteps(m: AccountMovements): ReconciliationStep[] {
  let running = m.initial
  let previous: Date | null = null
  return [...m.checkpoints].sort(byDate).map((c) => {
    for (const mv of m.moves) {
      if ((!previous || mv.on > previous) && mv.on <= c.on) running += mv.delta
    }
    const unexplained = Math.round((c.observed - running) * 10000) / 10000
    running = c.observed
    previous = c.on
    return { ...c, unexplained }
  })
}

export async function loadMovements(client: Client, accountId: string): Promise<AccountMovements | null> {
  const account = await client.account.findUnique({ where: { id: accountId }, select: { initialBalance: true } })
  if (!account) return null
  const [executed, balances] = await Promise.all([
    client.transaction.findMany({
      where: {
        type: 'TRANSACTION',
        executedOn: { not: null },
        // Accounts not overridden on the transaction come from its template
        OR: [
          { fromAccountId: accountId }, { toAccountId: accountId },
          { fromAccountId: null, template: { fromAccountId: accountId } },
          { toAccountId: null, template: { toAccountId: accountId } },
        ],
      },
      select: { amount: true, executedOn: true, fromAccountId: true, toAccountId: true, template: { select: { fromAccountId: true, toAccountId: true } } },
    }),
    client.transaction.findMany({
      where: { type: 'BALANCE', toAccountId: accountId, executedOn: { not: null } },
      select: { id: true, amount: true, executedOn: true },
    }),
  ])
  const moves = executed.map((t) => {
    const amount = Math.abs(Number(t.amount ?? 0))
    const from = t.fromAccountId ?? t.template?.fromAccountId
    const to = t.toAccountId ?? t.template?.toAccountId
    return { on: t.executedOn!, delta: (to === accountId ? amount : 0) - (from === accountId ? amount : 0) }
  })
  const checkpoints = balances.map((b) => ({ id: b.id, on: b.executedOn!, observed: Number(b.amount ?? 0) }))
  return { initial: Number(account.initialBalance), moves, checkpoints }
}
