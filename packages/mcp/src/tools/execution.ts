import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { seg, type ApiClient } from '../apiClient.js'
import { budgetStats, planStats, sumStats, type Account, type Budget, type Stats, type Tx } from '../planStats.js'
import { defineTool, dateSchema, idSchema, limitSchema, ToolError } from './helpers.js'

// Backend payloads: instances inherit missing values from their template, and the single-plan endpoints do not merge them
type RawTx = Tx & { template?: { plannedAmount?: string | null; dueDateConfig?: string | null; fromAccount?: Account; toAccount?: Account } | null }
type RawBudget = Omit<Budget, 'transactions'> & {
  id: string
  name: string | null
  templateId?: string | null
  template?: { name?: string | null; amount?: string | null } | null
  transactions: RawTx[]
}
type RawPlan = {
  id: string
  name: string | null
  startDate: string | null
  endDate: string | null
  statusCode: number
  isTemplate: boolean
  templateId?: string | null
  template?: { name?: string | null } | null
  budgets: RawBudget[]
  transactions: RawTx[]
}

const mergeTx = (t: RawTx): Tx => ({
  ...t,
  plannedAmount: t.plannedAmount ?? t.template?.plannedAmount ?? null,
  dueDateConfig: t.dueDateConfig ?? t.template?.dueDateConfig ?? null,
  fromAccount: t.fromAccount ?? t.template?.fromAccount,
  toAccount: t.toAccount ?? t.template?.toAccount,
})

const mergeBudget = (b: RawBudget): Budget => ({ ...b, amount: b.amount ?? b.template?.amount ?? null, transactions: b.transactions.map(mergeTx) })
const budgetName = (b: RawBudget) => b.name ?? b.template?.name ?? null

// Budgets of different instances are the same budget when they share a template; unlinked ones are matched by name
const budgetKeyOf = (b: RawBudget) => b.templateId ?? `name:${budgetName(b) ?? ''}`

type Group = 'completed' | 'active' | 'planned'
type Figures = { planned: number; actual: number; reserved: number; projected: number; delta: number }
type Side = 'net' | 'income' | 'expenses'

const round = (v: number) => Math.round(v * 100) / 100

function figures(s: Stats, side: Side): Figures {
  const [planned, actual, reserved] =
    side === 'income' ? [s.incPlanned, s.incActual, s.incReserved]
    : side === 'expenses' ? [s.expPlanned, s.expActual, s.expReserved]
    : [s.planned, s.actual, s.reserved]
  const projected = actual + reserved
  // Positive is better than planned: more income, less spent
  const delta = side === 'expenses' ? planned - projected : projected - planned
  return { planned: round(planned), actual: round(actual), reserved: round(reserved), projected: round(projected), delta: round(delta) }
}

// Only what is meaningful for the status: completed has nothing left to reserve or project, planned has nothing executed yet
function relevant(f: Figures, group: Group): Partial<Figures> {
  if (group === 'completed') return { planned: f.planned, actual: f.actual, delta: f.delta }
  if (group === 'planned') return { planned: f.planned }
  return f
}

const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0)

function average(stats: Stats[], side: Side) {
  const per = stats.map((s) => {
    const planned = side === 'income' ? s.incPlanned : side === 'expenses' ? s.expPlanned : s.incPlanned - s.expPlanned
    const projected = side === 'income' ? s.incActual + s.incReserved : side === 'expenses' ? s.expActual + s.expReserved : s.incActual + s.incReserved - s.expActual - s.expReserved
    return { planned, projected, delta: side === 'expenses' ? planned - projected : projected - planned }
  })
  // An instance with nothing planned has no percentage
  const pcts = per.filter((p) => p.planned !== 0).map((p) => (p.delta / Math.abs(p.planned)) * 100)
  return {
    planned: round(mean(per.map((p) => p.planned))),
    projected: round(mean(per.map((p) => p.projected))),
    delta: round(mean(per.map((p) => p.delta))),
    ...(pcts.length ? { deltaPercent: round(mean(pcts)) } : {}),
  }
}

const day = (d: string | null) => (d ? d.slice(0, 10) : undefined)

const NOTES =
  'Amounts are in the app currency; expenses are negative in net figures. projected = actual + reserved (reserved is what is still expected to be spent or received). ' +
  'delta is positive when better than planned. Completed instances report planned, actual and delta; planned (not started) ones only planned; active ones everything.'

const common = {
  from: dateSchema.optional().describe('Start of the interval; give together with "to" to only include instances overlapping it'),
  to: dateSchema.optional().describe('End of the interval; give together with "from"'),
  allInstances: z.boolean().optional().describe('When the id is a single instance of a recurring plan, include all instances of its template (within the interval) instead of only this one'),
  breakdown: z.boolean().optional().describe('Also split every figure into income and expenses'),
  limit: limitSchema.describe('Maximum number of instances to list, newest first; totals always cover all'),
}

type Args = { planId?: string; budgetId?: string; from?: string; to?: string; allInstances?: boolean; breakdown?: boolean; limit: number }

async function loadPlan(api: ApiClient, id: string) {
  return api.get<RawPlan>(`/api/plans/${seg(id)}`)
}

async function execution(api: ApiClient, { planId, budgetId, from, to, allInstances, breakdown, limit }: Args) {
  if (!!from !== !!to) throw new ToolError('Give both from and to, or neither.')

  let plan: RawPlan
  let budget: (RawBudget & { planId: string }) | undefined
  if (budgetId) {
    budget = await api.get<RawBudget & { planId: string }>(`/api/budgets/${seg(budgetId)}`)
    plan = await loadPlan(api, budget.planId)
  } else {
    plan = await loadPlan(api, planId!)
  }

  // A template spans its instances; so does an instance when asked for
  const templateId = plan.isTemplate ? plan.id : allInstances ? plan.templateId ?? undefined : undefined
  const key = budget ? (plan.isTemplate ? budget.id : budgetKeyOf(budget)) : undefined

  let instances: RawPlan[]
  if (templateId) {
    instances = await api.get<RawPlan[]>('/api/plans', { detailed: true, templateId, from, to })
    // Cancelled plans never executed anything
    instances = instances.filter((p) => !p.isTemplate && p.statusCode !== 4)
  } else {
    instances = [plan]
  }

  const rows = instances.flatMap((p) => {
    const own = budget && !templateId ? p.budgets.find((b) => b.id === budget.id) : key ? p.budgets.find((b) => budgetKeyOf(b) === key) : undefined
    if (budget && !own) return []
    const stats = own
      ? budgetStats(mergeBudget(own), p.statusCode === 3)
      : planStats({ statusCode: p.statusCode, budgets: p.budgets.map(mergeBudget), transactions: p.transactions.map(mergeTx) })
    const group: Group = p.statusCode === 3 || own?.statusCode === 3 ? 'completed' : p.statusCode === 1 ? 'active' : 'planned'
    return [{ plan: p, budgetId: own?.id, stats, group }]
  })
  rows.sort((a, b) => (b.plan.startDate ?? '').localeCompare(a.plan.startDate ?? ''))

  const list = rows.slice(0, limit).map((r) => ({
    planId: r.plan.id,
    budgetId: r.budgetId,
    name: r.plan.name ?? r.plan.template?.name,
    startDate: day(r.plan.startDate),
    endDate: day(r.plan.endDate),
    status: r.group,
    ...relevant(figures(r.stats, 'net'), r.group),
    ...(breakdown ? {
      income: relevant(figures(r.stats, 'income'), r.group),
      expenses: relevant(figures(r.stats, 'expenses'), r.group),
    } : {}),
  }))

  const stats = rows.map((r) => r.stats)
  const many = rows.length > 1
  const sides: Side[] = breakdown ? ['net', 'income', 'expenses'] : ['net']
  return {
    subject: budget ? { kind: 'budget', name: budgetName(budget) } : { kind: 'plan', name: plan.name ?? plan.template?.name },
    interval: from && to ? { from, to } : undefined,
    instanceCount: rows.length,
    instances: list,
    // Totals and averages sum the full figures of every instance, whatever its status
    totals: many ? Object.fromEntries(sides.map((s) => [s, figures(sumStats(stats), s)])) : undefined,
    averagePerInstance: many ? Object.fromEntries(sides.map((s) => [s, average(stats, s)])) : undefined,
    notes: NOTES,
  }
}

export function registerExecutionTools(server: McpServer, api: ApiClient) {
  defineTool(server, api, {
    name: 'get_plan_execution',
    title: 'Get plan execution figures',
    description:
      'Calculated execution figures of a plan, as shown on the Plan Execution page: planned, actual, reserved, projected and delta, per instance with totals and averages. ' +
      'Use this instead of adding up transactions yourself. Pass a recurring template (planId) to get its instances, optionally within an interval (from + to); ' +
      'pass an instance id for just that period, or with allInstances=true for all instances of its template. ' + NOTES,
    kind: 'read',
    input: { planId: idSchema, ...common },
    run: (args, api) => execution(api, args),
  })

  defineTool(server, api, {
    name: 'get_budget_execution',
    title: 'Get budget execution figures',
    description:
      'Calculated execution figures of a budget: planned, actual, reserved, projected and delta, per plan instance with totals and averages. ' +
      'Pass the budget of a recurring template to get that budget in every instance (optionally within from + to); ' +
      'pass the budget of an instance for just that period, or with allInstances=true for the same budget across all instances of its plan. ' + NOTES,
    kind: 'read',
    input: { budgetId: idSchema, ...common },
    run: (args, api) => execution(api, args),
  })
}
