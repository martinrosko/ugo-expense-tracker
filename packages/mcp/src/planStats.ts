// Execution figures of plans and budgets, the same rules as the Plan Execution page of the frontend (features/planStats.ts)

export type Account = { type: string } | null | undefined

export type Tx = {
  amount: string | null
  plannedAmount: string | null
  dueDateConfig?: string | null
  executedOn: string | null
  type: string
  templateId?: string | null
  fromAccount?: Account
  toAccount?: Account
}

export type Budget = {
  amount: string | null
  statusCode?: number
  transactions: Tx[]
}

export type Plan = {
  statusCode: number
  budgets: Budget[]
  transactions: Tx[]
}

export type Stats = {
  planned: number; actual: number; reserved: number
  incPlanned: number; incActual: number; incReserved: number
  expPlanned: number; expActual: number; expReserved: number
}

const ASSET_TYPES = new Set(['CASH', 'BANK', 'INVESTMENT'])

type Kind = 'expense' | 'income' | 'transfer'

function kindOf(tx: Tx): Kind {
  const fromAsset = ASSET_TYPES.has(tx.fromAccount?.type ?? '')
  const toAsset = ASSET_TYPES.has(tx.toAccount?.type ?? '')
  if (fromAsset && toAsset) return 'transfer'
  if (toAsset && !fromAsset) return 'income'
  return 'expense'
}

const parse = (v: string | null | undefined) => (v ? parseFloat(v) || 0 : 0)

// Expense negative, income positive, transfers ignored
function signed(tx: Tx, raw: string | null): number {
  const kind = kindOf(tx)
  if (kind === 'transfer') return 0
  const v = Math.abs(parse(raw))
  return kind === 'income' ? v : -v
}

const sum = (txs: Tx[], field: 'amount' | 'plannedAmount') => txs.reduce((s, t) => s + signed(t, t[field]), 0)

function split(txs: Tx[], field: 'amount' | 'plannedAmount'): { inc: number; exp: number } {
  let inc = 0
  let exp = 0
  for (const t of txs) {
    const kind = kindOf(t)
    const v = Math.abs(parse(t[field]))
    if (kind === 'income') inc += v
    else if (kind === 'expense') exp += v
  }
  return { inc, exp }
}

const executed = (txs: Tx[]) => txs.filter((t) => t.executedOn !== null)
const pending = (txs: Tx[]) => txs.filter((t) => t.executedOn === null)

// What is left of the envelope, negative like an expense: the envelope minus unplanned (no due day) spending already booked, kept within the envelope
function remaining(b: Budget, planCompleted: boolean): number {
  if (planCompleted || b.statusCode === 3) return 0
  const envelope = b.amount ? -Math.abs(parse(b.amount)) : 0
  const unplanned = sum(executed(b.transactions).filter((t) => t.type === 'TRANSACTION' && !t.dueDateConfig), 'amount')
  const left = envelope - unplanned
  return envelope <= 0 ? Math.max(envelope, Math.min(0, left)) : Math.min(envelope, Math.max(0, left))
}

export function budgetStats(b: Budget, planCompleted: boolean): Stats {
  const txs = b.transactions.filter((t) => t.type === 'TRANSACTION')
  const completed = planCompleted || b.statusCode === 3
  const envelope = b.amount ? -Math.abs(parse(b.amount)) : 0
  const reservation = remaining(b, planCompleted)
  const act = split(executed(txs), 'amount')
  const pln = split(txs, 'plannedAmount')
  // Pending transactions from a template are committed spending on top of the envelope; in a completed budget all pending ones are
  const committed = pending(txs).filter((t) => completed || t.templateId)
  const committedSplit = split(committed, 'plannedAmount')
  return {
    planned: envelope + sum(txs, 'plannedAmount'),
    actual: sum(executed(txs), 'amount'),
    reserved: reservation + sum(committed, 'plannedAmount'),
    incPlanned: pln.inc, incActual: act.inc, incReserved: Math.max(reservation, 0) + committedSplit.inc,
    expPlanned: Math.abs(envelope) + pln.exp, expActual: act.exp, expReserved: Math.max(-reservation, 0) + committedSplit.exp,
  }
}

export function sumStats(list: Stats[]): Stats {
  const total = (pick: (s: Stats) => number) => list.reduce((t, s) => t + pick(s), 0)
  return {
    planned: total((s) => s.planned), actual: total((s) => s.actual), reserved: total((s) => s.reserved),
    incPlanned: total((s) => s.incPlanned), incActual: total((s) => s.incActual), incReserved: total((s) => s.incReserved),
    expPlanned: total((s) => s.expPlanned), expActual: total((s) => s.expActual), expReserved: total((s) => s.expReserved),
  }
}

export function planStats(plan: Plan): Stats {
  const completed = plan.statusCode === 3
  const budgets = plan.budgets.map((b) => budgetStats(b, completed))
  const direct = plan.transactions.filter((t) => t.type === 'TRANSACTION')
  const act = split(executed(direct), 'amount')
  const pln = split(direct, 'plannedAmount')
  const res = split(pending(direct), 'plannedAmount')
  const total = sumStats(budgets)
  const stats: Stats = {
    planned: total.planned + sum(direct, 'plannedAmount'),
    actual: total.actual + sum(executed(direct), 'amount'),
    reserved: total.reserved + sum(pending(direct), 'plannedAmount'),
    incPlanned: total.incPlanned + pln.inc, expPlanned: total.expPlanned + pln.exp,
    incActual: total.incActual + act.inc, expActual: total.expActual + act.exp,
    incReserved: total.incReserved + res.inc, expReserved: total.expReserved + res.exp,
  }
  // A scheduled plan has nothing executed yet, so everything planned is still to come
  if (plan.statusCode !== 2) return stats
  return { ...stats, actual: 0, incActual: 0, expActual: 0, reserved: stats.planned, incReserved: stats.incPlanned, expReserved: stats.expPlanned }
}
