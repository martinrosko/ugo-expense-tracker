import { useState, type ReactNode } from 'react'
import { App } from 'antd'
import { CheckOutlined, DeleteOutlined, EditOutlined, UndoOutlined } from '@ant-design/icons'
import apiClient from '../api/apiClient'
import TransactionModal, { type TxModalBody, type TxModalTx } from '../components/TransactionModal'
import type { RowAction } from '../components/RowActions'
import { apiError, num, resolveAll, type Account, type RawPlan, type Tx } from './planTransactions'
import { planLabel } from './planLabel'

/** What the action rules need to know about a transaction row */
export type TxActionContext = {
  id: string
  planId: string
  planStatus: number
  budgetCompleted: boolean
  templateId: string | null
  executed: boolean
  /** Rows the user may not change, e.g. masked ones or other people's in a shared plan */
  readOnly?: boolean
}

type BudgetOption = { value: string | null; label: string }

/** Plan and budget choices for an unplanned executed transaction */
type Move = { plans: { value: string; label: string }[]; planId: string; budgets: BudgetOption[] }

type Target = { kind: 'execute' | 'edit' | 'editExecuted'; plan: RawPlan; tx: Tx; accounts: Account[]; move?: Move }

const budgetOptions = (plan: RawPlan): BudgetOption[] => [
  { value: null, label: 'General (no budget)' },
  ...plan.budgets.map((b) => ({ value: b.id, label: b.name ?? b.template?.name ?? '(unnamed)' })),
]

function modalTx(t: Tx, amount: number | null, defaultExecutedOn?: string | null): TxModalTx {
  return {
    id: t.id,
    templateId: t.templateId,
    name: t.raw.name ?? t.raw.template?.name ?? null,
    plannedAmount: amount !== null ? String(amount) : null,
    fromAccountId: t.from?.id ?? null,
    toAccountId: t.to?.id ?? null,
    fromAccount: t.from,
    toAccount: t.to,
    dueDateConfig: t.dueDateConfig,
    executedOn: t.raw.executedOn,
    defaultExecutedOn,
    budgetId: t.budgetId,
  }
}

// Only changed fields become overrides; untouched ones keep inheriting from the template
const changed = <T,>(next: T | null, current: T | null) => (next !== null && next !== current ? next : undefined)

/** What clicking a transaction row does: edit an executed transaction, or execute a pending one (change its planned values when it can't be executed). */
export const rowClickAction = (actions: RowAction[], executed: boolean) =>
  executed ? actions.find((a) => a.key === 'editExecuted') : actions.find((a) => a.key === 'execute') ?? actions.find((a) => a.key === 'edit')

/**
 * Row actions for planned and executed transactions: execute, change planned values, edit an executed
 * transaction, discard an execution, delete. `modals` must be rendered once by the caller.
 */
export function usePlanTxActions(onChanged: () => void | Promise<unknown>) {
  const { message: messageApi } = App.useApp()
  const [target, setTarget] = useState<Target | null>(null)
  const [busy, setBusy] = useState(false)

  async function perform(action: () => Promise<unknown>, success: string): Promise<boolean> {
    setBusy(true)
    try {
      await action()
      messageApi.success(success)
      await onChanged()
      return true
    } catch (err) {
      messageApi.error(apiError(err, 'Action failed'))
      return false
    } finally {
      setBusy(false)
    }
  }

  async function open(kind: Target['kind'], ctx: TxActionContext) {
    setBusy(true)
    try {
      const [planRes, accountsRes] = await Promise.all([
        apiClient.get<RawPlan>(`/api/plans/${ctx.planId}`),
        apiClient.get<Account[]>('/api/accounts'),
      ])
      const tx = resolveAll(planRes.data, new Map(accountsRes.data.map((a) => [a.id, a]))).find((t) => t.id === ctx.id)
      if (!tx) throw new Error('Transaction not found')
      let move: Move | undefined
      if (kind === 'editExecuted' && !tx.templateId) {
        const [active, completed] = await Promise.all([
          apiClient.get<RawPlan[]>('/api/plans', { params: { status: '1', isTemplate: 'false' } }),
          apiClient.get<RawPlan[]>('/api/plans', { params: { status: '3', isTemplate: 'false' } }),
        ])
        const plans = [...active.data, ...completed.data]
          .sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? ''))
          .map((p) => ({ value: p.id, label: `${planLabel(p)}${p.startDate ? ` (${new Date(p.startDate).toLocaleDateString('sk-SK')})` : ''}` }))
        move = { plans, planId: planRes.data.id, budgets: budgetOptions(planRes.data) }
      }
      setTarget({ kind, plan: planRes.data, tx, accounts: accountsRes.data, move })
    } catch (err) {
      messageApi.error(apiError(err, 'Failed to load transaction'))
    } finally {
      setBusy(false)
    }
  }

  function actionsFor(ctx: TxActionContext): RowAction[] {
    if (ctx.readOnly) return []
    const active = ctx.planStatus === 1
    const completed = ctx.planStatus === 3
    // Template transactions of active plans are discarded; anything in completed plans or budgets can be deleted
    const canDelete = completed || ctx.budgetCompleted || !ctx.templateId
    const canDiscard = (active || completed) && ctx.templateId !== null && ctx.executed
    const del: RowAction = {
      key: 'delete', label: 'Delete', icon: <DeleteOutlined />, danger: true, disabled: busy,
      confirm: { title: 'Delete this transaction?', okText: 'Delete' },
      onClick: () => perform(() => apiClient.delete(`/api/transactions/${ctx.id}`), 'Transaction deleted'),
    }
    return [
      ...(!ctx.executed && (active || completed)
        ? [{ key: 'execute', label: 'Execute', icon: <CheckOutlined />, disabled: busy, onClick: () => open('execute', ctx) }]
        : []),
      ...(!ctx.executed && (active || completed)
        ? [{ key: 'edit', label: 'Change planned values', icon: <EditOutlined />, disabled: busy, onClick: () => open('edit', ctx) }]
        : []),
      ...(ctx.executed && (active || completed)
        ? [{ key: 'editExecuted', label: 'Edit executed transaction', icon: <EditOutlined />, disabled: busy, onClick: () => open('editExecuted', ctx) }]
        : []),
      ...(canDiscard
        ? [{
          key: 'discard', label: 'Discard execution', icon: <UndoOutlined />, disabled: busy,
          confirm: { title: 'Discard this execution?', description: 'The transaction goes back to planned.', okText: 'Discard' },
          onClick: () => perform(() => apiClient.post(`/api/transactions/${ctx.id}/unexecute`), 'Execution discarded'),
        }]
        : []),
      ...(canDelete ? [del] : []),
    ]
  }

  async function submitExecute(body: TxModalBody) {
    const { tx } = target!
    const ok = await perform(
      () => apiClient.post(`/api/transactions/${tx.id}/execute`, {
        executedOn: body.executedOn,
        amount: body.plannedAmount,
        name: changed(body.name, tx.name),
        fromAccountId: changed(body.fromAccountId, tx.from?.id ?? null),
        toAccountId: changed(body.toAccountId, tx.to?.id ?? null),
        tagIds: body.tagIds,
      }),
      'Transaction executed',
    )
    if (ok) setTarget(null)
  }

  async function submitEdit(body: TxModalBody) {
    const { tx } = target!
    const ok = await perform(
      () => apiClient.patch(`/api/transactions/${tx.id}`, {
        name: changed(body.name, tx.name),
        plannedAmount: num(body.plannedAmount) !== tx.plannedAmount ? body.plannedAmount ?? undefined : undefined,
        fromAccountId: changed(body.fromAccountId, tx.from?.id ?? null),
        toAccountId: changed(body.toAccountId, tx.to?.id ?? null),
        dueDateConfig: changed(body.dueDateConfig, tx.dueDateConfig),
        tagIds: body.tagIds,
      }),
      'Planned values updated',
    )
    if (ok) setTarget(null)
  }

  async function submitEditExecuted(body: TxModalBody) {
    const { tx, plan, move } = target!
    const relocated = move && (move.planId !== plan.id || body.budgetId !== tx.budgetId)
    const ok = await perform(
      () => apiClient.patch(`/api/transactions/${tx.id}`, {
        amount: body.plannedAmount,
        executedOn: body.executedOn,
        name: changed(body.name, tx.name),
        fromAccountId: changed(body.fromAccountId, tx.from?.id ?? null),
        toAccountId: changed(body.toAccountId, tx.to?.id ?? null),
        tagIds: body.tagIds,
        ...(relocated ? { planId: move.planId, budgetId: body.budgetId ?? null } : {}),
      }),
      'Transaction updated',
    )
    if (ok) setTarget(null)
  }

  async function changeMovePlan(planId: string) {
    try {
      const res = await apiClient.get<RawPlan>(`/api/plans/${planId}`)
      setTarget((t) => (t?.move ? { ...t, move: { ...t.move, planId, budgets: budgetOptions(res.data) } } : t))
    } catch (err) {
      messageApi.error(apiError(err, 'Failed to load plan'))
    }
  }

  const close = () => setTarget(null)
  const addPartner = (a: Account) => setTarget((t) => (t ? { ...t, accounts: [...t.accounts, a] } : t))
  const forKind = (kind: Target['kind']) => (target?.kind === kind ? target : null)
  const executeTarget = forKind('execute')
  const editTarget = forKind('edit')
  const executedTarget = forKind('editExecuted')

  const modals: ReactNode = (
    <>
      <TransactionModal
        mode="execute" open={executeTarget !== null} editTags
        tx={executeTarget ? modalTx(executeTarget.tx, executeTarget.tx.plannedAmount, executeTarget.plan.statusCode === 3 ? executeTarget.tx.plannedDate?.toISOString() : null) : null}
        accounts={executeTarget?.accounts ?? []} planIntervalType={executeTarget?.plan.intervalType ?? 'ONE_TIME'}
        onOk={submitExecute} onCancel={close} onPartnerCreated={addPartner}
      />
      <TransactionModal
        open={editTarget !== null} editTags tx={editTarget ? modalTx(editTarget.tx, editTarget.tx.plannedAmount) : null}
        accounts={editTarget?.accounts ?? []} planIntervalType={editTarget?.plan.intervalType ?? 'ONE_TIME'}
        onOk={submitEdit} onCancel={close} onPartnerCreated={addPartner}
      />
      <TransactionModal
        mode="execute" open={executedTarget !== null} editTags
        tx={executedTarget ? modalTx(executedTarget.tx, executedTarget.tx.amount) : null}
        accounts={executedTarget?.accounts ?? []} planIntervalType={executedTarget?.plan.intervalType ?? 'ONE_TIME'}
        title="Edit Executed Transaction" okText="Save" onOk={submitEditExecuted} onCancel={close} onPartnerCreated={addPartner}
        bankTicketControls onBankTicketUnlinked={() => void onChanged()} onBankTicketLinked={() => void onChanged()}
        plans={executedTarget?.move?.plans} planId={executedTarget?.move?.planId} onPlanChange={changeMovePlan}
        budgets={executedTarget?.move?.budgets}
      />
    </>
  )

  return { actionsFor, modals }
}
