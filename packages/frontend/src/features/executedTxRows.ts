import type { ExecutedTxRow } from '../components/ExecutedTransactionsTable'
import type { TxActionContext } from './usePlanTxActions'

/** An executed transaction as returned by GET /api/transactions */
export type ApiTx = {
  id: string
  name: string | null
  amount: string | null
  executedOn: string | null
  templateId?: string | null
  bankTicketId?: string | null
  /** Unset means editable */
  canEdit?: boolean
  bankTicket?: { executedOn: string; amount?: string; accountId?: string; account?: { name: string } } | null
  fromAccount?: { id?: string; name: string; type: string } | null
  toAccount?: { id?: string; name: string; type: string } | null
  plan?: { id: string; name: string | null; statusCode: number; template?: { name: string | null } | null } | null
  budget?: { name: string | null; statusCode: number; template?: { name: string | null } | null; plan?: { id: string; name: string | null; statusCode: number; template?: { name: string | null } | null } | null } | null
  tags?: { tag: { id: string; name: string; color?: string | null } }[]
}

const ASSET_TYPES = new Set(['CASH', 'BANK', 'INVESTMENT'])

function kindOf(tx: ApiTx): ExecutedTxRow['kind'] {
  const from = ASSET_TYPES.has(tx.fromAccount?.type ?? '')
  const to = ASSET_TYPES.has(tx.toAccount?.type ?? '')
  if (from && to) return 'transfer'
  return to ? 'income' : 'expense'
}

export function toRow(t: ApiTx): ExecutedTxRow {
  return {
    id: t.id,
    executedOn: t.executedOn,
    name: t.name,
    hasTemplate: !!t.templateId,
    hasBankTicket: !!t.bankTicketId,
    ticketOn: t.bankTicket?.executedOn,
    from: t.fromAccount?.name,
    to: t.toAccount?.name,
    plan: (t.plan ?? t.budget?.plan)?.name ?? (t.plan ?? t.budget?.plan)?.template?.name,
    budget: t.budget?.name ?? t.budget?.template?.name,
    amount: t.amount ? parseFloat(t.amount) : null,
    kind: kindOf(t),
    tags: (t.tags ?? []).map((x) => x.tag),
  }
}

/** Describes the ticket's side when the transaction does not have the ticket's account there (outgoing tickets are the payer, incoming the receiver). */
export function ticketAccountNote(t: ApiTx): string | null {
  const ticket = t.bankTicket
  if (!ticket?.accountId || ticket.amount === undefined) return null
  const outgoing = parseFloat(ticket.amount) < 0
  const side = outgoing ? t.fromAccount : t.toAccount
  if (side?.id === ticket.accountId) return null
  return `ticket ${outgoing ? 'paid from' : 'received on'} ${ticket.account?.name ?? 'its account'}`
}

export function actionContext(tx: ApiTx): TxActionContext | null {
  const plan = tx.plan ?? tx.budget?.plan
  if (!plan) return null
  return { id: tx.id, planId: plan.id, planStatus: plan.statusCode, budgetCompleted: tx.budget?.statusCode === 3, templateId: tx.templateId ?? null, executed: true, readOnly: tx.canEdit === false }
}
