import { useEffect, useState, useCallback } from 'react'
import { useLocation, useParams, useNavigate } from 'react-router-dom'
import {
  Typography, Space, Button, Collapse, Table, Tag, Spin, Alert,
  Modal, Form, Input, InputNumber, Popconfirm, Select, message,
  Tooltip,
} from 'antd'
import {
  ArrowLeftOutlined, PlusOutlined, EditOutlined, DeleteOutlined,
  InfoCircleOutlined, SaveOutlined,
} from '@ant-design/icons'
import apiClient from '../api/apiClient'
import TransactionModal from '../components/TransactionModal'
import { TagsField, useTagSelection } from '../components/TagPicker'
import { usePlanTxActions } from '../features/usePlanTxActions'

const { Title, Text } = Typography

// ─── Types ───────────────────────────────────────────────────────────────────

type AccountRef = { id: string; name: string; type: string }
type Account = { id: string; name: string; type: 'CASH' | 'BANK' | 'INVESTMENT' | 'PAYMENT_PARTNER' }

type TxTemplate = {
  name: string | null
  plannedAmount: string | null
  fromAccountId: string | null
  toAccountId: string | null
  dueDateConfig: string | null
}

type Transaction = {
  id: string
  name: string | null
  amount: string | null
  plannedAmount: string | null
  fromAccountId: string | null
  toAccountId: string | null
  dueDateConfig: string | null
  executedOn: string | null
  fromAccount: AccountRef | null
  toAccount: AccountRef | null
  planId: string | null
  budgetId: string | null
  type: string
  templateId: string | null
  template: TxTemplate | null
  /** Set once the user edited the transaction's tags; saved with the other changes */
  tagIds?: string[]
}

type BudgetTemplate = { name: string | null; amount: string | null; defaultAccountId?: string | null }

type Budget = {
  id: string
  name: string | null
  amount: string | null
  /** Account the budget's remaining amount is taken from in the balance projection; unset inherits the template's */
  defaultAccountId?: string | null
  planId: string
  templateId: string | null
  template: BudgetTemplate | null
  transactions: Transaction[]
  /** Set once the user edited the budget's tags; saved with the other changes */
  tagIds?: string[]
}

type Plan = {
  id: string
  name: string | null
  intervalType: string
  isTemplate: boolean
  stateCode: number
  statusCode: number
  templateId: string | null
  template: { name: string | null } | null
  budgets: Budget[]
  transactions: Transaction[]
}

type PlansOverviewState = {
  mode?: 'active' | 'week' | 'month' | 'year' | 'templates'
  offset?: number
  splitView?: boolean
  expandedTemplateIds?: string[]
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const ASSET_TYPES = new Set(['CASH', 'BANK', 'INVESTMENT'])

type TxKind = 'income' | 'expense' | 'transfer' | 'unknown'

function txKind(fromType?: string | null, toType?: string | null): TxKind {
  const fromAsset = ASSET_TYPES.has(fromType ?? '')
  const toAsset = ASSET_TYPES.has(toType ?? '')
  if (fromAsset && toAsset) return 'transfer'
  if (toAsset && !fromAsset) return 'income'
  if (fromAsset && !toAsset) return 'expense'
  return 'unknown'
}

const KIND_COLOR: Record<TxKind, string> = { income: 'green', expense: 'red', transfer: 'blue', unknown: 'default' }
const KIND_LABEL: Record<TxKind, string> = { income: 'Income', expense: 'Expense', transfer: 'Transfer', unknown: '—' }

const STATUS_LABEL: Record<number, string> = { 0: 'Draft', 1: 'Active', 2: 'Scheduled', 3: 'Completed', 4: 'Cancelled' }
const STATUS_COLOR: Record<number, string> = { 0: 'default', 1: 'green', 2: 'blue', 3: 'cyan', 4: 'red' }

function fmtAmount(v: string | null | undefined): string {
  if (!v) return '—'
  const n = parseFloat(v)
  return isNaN(n) ? '—' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €'
}

function amountValue(v: string | null | undefined): number {
  const n = parseFloat(v ?? '')
  return isNaN(n) ? 0 : n
}

// ─── Transaction modal ────────────────────────────────────────────────────────

type TxSaveBody = {
  name: string | null
  plannedAmount: string | null
  fromAccountId: string | null
  toAccountId: string | null
  dueDateConfig: string | null
  tagIds?: string[]
}

// ─── Budget modal ─────────────────────────────────────────────────────────────

type BudgetSaveBody = { name: string | null; amount: string | null; defaultAccountId: string | null; tagIds?: string[] }

function BudgetModal({ open, budget, accounts, withTags, onOk, onCancel }: {
  open: boolean
  budget: Budget | null         // null = add new
  accounts: Account[]
  withTags: boolean
  onOk: (body: BudgetSaveBody) => Promise<void>
  onCancel: () => void
}) {
  const [form] = Form.useForm()
  const [saving, setSaving] = useState(false)
  const isInstance = !!(budget?.templateId)
  const tpl = budget?.template ?? null
  const tplAccount = tpl?.defaultAccountId ? accounts.find((a) => a.id === tpl.defaultAccountId) : undefined
  const tagSel = useTagSelection(
    open && withTags,
    budget && !isTemporaryId(budget.id) ? { type: 'budget', id: budget.id } : undefined,
    budget?.tagIds,
  )

  useEffect(() => {
    if (!open) return
    form.resetFields()
    if (budget) {
      form.setFieldsValue({
        name: budget.name ?? undefined,
        amount: budget.amount != null ? parseFloat(budget.amount) : undefined,
        defaultAccountId: budget.defaultAccountId ?? undefined,
      })
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  async function handleOk() {
    const values = await form.validateFields()
    setSaving(true)
    try {
      await onOk({
        name: values.name || null,
        amount: values.amount != null ? String(values.amount) : null,
        defaultAccountId: values.defaultAccountId ?? null,
        ...(withTags && tagSel.dirty ? { tagIds: tagSel.tagIds } : {}),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      title={budget ? 'Edit Budget' : 'Add Budget'}
      onOk={handleOk}
      onCancel={onCancel}
      confirmLoading={saving}
      destroyOnClose
    >
      <Form form={form} layout="vertical" style={{ marginTop: 16 }}>
        {isInstance && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 16, fontSize: 12 }}
            title="Inherited values shown as placeholders. Clear a field to fall back to the template value."
          />
        )}
        <Form.Item
          name="name"
          label="Name"
          rules={budget ? [] : [{ required: true, message: 'Name is required' }]}
        >
          <Input
            allowClear
            placeholder={isInstance && tpl?.name ? `Inherited: ${tpl.name}` : 'e.g. Groceries'}
            suffix={isInstance && tpl?.name
              ? <Tooltip title={`Template: ${tpl.name}`}><InfoCircleOutlined style={{ color: '#ccc' }} /></Tooltip>
              : null}
          />
        </Form.Item>
        <Form.Item name="amount" label="Budget Amount (envelope)">
          <InputNumber
            style={{ width: '100%' }}
            min={0}
            precision={2}
            suffix="€"
            placeholder={isInstance && tpl?.amount ? `Inherited: ${fmtAmount(tpl.amount)}` : '0.00'}
          />
        </Form.Item>
        <Form.Item
          name="defaultAccountId"
          label="Default account"
          extra="What is left of the envelope is taken from this account in the balance projection. Without one, the budget is not part of the projection."
        >
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder={isInstance && tplAccount ? `Inherited: ${tplAccount.name}` : 'No account'}
            options={accounts.filter((a) => ASSET_TYPES.has(a.type)).map((a) => ({ value: a.id, label: a.name }))}
          />
        </Form.Item>
        {withTags && (
          <Form.Item label="Tags" style={{ marginBottom: 0 }}>
            <TagsField tags={tagSel.allTags} value={tagSel.tagIds} onChange={tagSel.setTagIds} />
          </Form.Item>
        )}
      </Form>
    </Modal>
  )
}

// ─── Plan template details modal ────────────────────────────────────────────────────

function PlanDetailsModal({ open, planId, name, onOk, onCancel }: {
  open: boolean
  planId: string
  name: string | null
  onOk: (name: string, tagIds: string[] | undefined) => Promise<boolean>
  onCancel: () => void
}) {
  const [form] = Form.useForm<{ name: string }>()
  const [saving, setSaving] = useState(false)
  const tagSel = useTagSelection(open, { type: 'plan', id: planId })

  async function handleOk() {
    const values = await form.validateFields()
    setSaving(true)
    try {
      await onOk(values.name.trim(), tagSel.dirty ? tagSel.tagIds : undefined)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal open={open} title="Edit plan template" okText="Save" onOk={handleOk} onCancel={onCancel} confirmLoading={saving} destroyOnClose>
      <Form form={form} layout="vertical" style={{ marginTop: 16 }} initialValues={{ name: name ?? '' }}>
        <Form.Item name="name" label="Name" rules={[{ required: true, whitespace: true, message: 'Enter a name' }]}>
          <Input autoFocus />
        </Form.Item>
        <Form.Item label="Tags" style={{ marginBottom: 0 }}>
          <TagsField tags={tagSel.allTags} value={tagSel.tagIds} onChange={tagSel.setTagIds} />
        </Form.Item>
      </Form>
    </Modal>
  )
}

// ─── Transaction table ────────────────────────────────────────────────────────

function TransactionTable({ transactions, accounts, isLocked, onEdit, onDelete }: {
  transactions: Transaction[]
  accounts: Account[]
  isLocked: boolean
  onEdit: (tx: Transaction) => void
  onDelete: (tx: Transaction) => void
}) {
  const accMap = new Map(accounts.map((a) => [a.id, a]))

  // Resolve the effective account for a side, falling back to template
  function resolveAccount(tx: Transaction, side: 'from' | 'to') {
    const storedId = side === 'from' ? tx.fromAccountId : tx.toAccountId
    const storedAcc = side === 'from' ? tx.fromAccount : tx.toAccount
    if (storedId) return { acc: storedAcc ?? accMap.get(storedId) ?? null, inherited: false }
    const tplId = side === 'from' ? tx.template?.fromAccountId : tx.template?.toAccountId
    return { acc: tplId ? accMap.get(tplId) ?? null : null, inherited: true }
  }

  return (
    <Table<Transaction>
      dataSource={transactions}
      rowKey="id"
      size="small"
      pagination={false}
      locale={{ emptyText: 'No transactions' }}
      columns={[
        {
          title: 'Name',
          key: 'name',
          render: (_: unknown, tx: Transaction) => {
            const effective = tx.name ?? tx.template?.name
            const inherited = !tx.name && !!tx.template?.name
            return (
              <Space size={4}>
                <span style={inherited ? { color: '#999', fontStyle: 'italic' } : undefined}>
                  {effective ?? <Text type="secondary">—</Text>}
                </span>
                {inherited && (
                  <Tooltip title="Inherited from template">
                    <InfoCircleOutlined style={{ fontSize: 11, color: '#ccc' }} />
                  </Tooltip>
                )}
              </Space>
            )
          },
        },
        {
          title: 'Planned',
          key: 'planned',
          align: 'right',
          width: 130,
          render: (_: unknown, tx: Transaction) => {
            const v = tx.plannedAmount ?? tx.template?.plannedAmount
            const inherited = !tx.plannedAmount && !!tx.template?.plannedAmount
            return (
              <span style={inherited ? { color: '#999', fontStyle: 'italic' } : undefined}>
                {fmtAmount(v)}
              </span>
            )
          },
        },
        {
          title: 'From',
          key: 'from',
          render: (_: unknown, tx: Transaction) => {
            const { acc, inherited } = resolveAccount(tx, 'from')
            return acc
              ? <span style={inherited ? { color: '#999' } : undefined}>
                  {acc.name} <Text type="secondary" style={{ fontSize: 11 }}>({acc.type})</Text>
                </span>
              : <Text type="secondary">—</Text>
          },
        },
        {
          title: 'To',
          key: 'to',
          render: (_: unknown, tx: Transaction) => {
            const { acc, inherited } = resolveAccount(tx, 'to')
            return acc
              ? <span style={inherited ? { color: '#999' } : undefined}>
                  {acc.name} <Text type="secondary" style={{ fontSize: 11 }}>({acc.type})</Text>
                </span>
              : <Text type="secondary">—</Text>
          },
        },
        {
          title: 'Direction',
          key: 'direction',
          width: 90,
          render: (_: unknown, tx: Transaction) => {
            const { acc: fromAcc } = resolveAccount(tx, 'from')
            const { acc: toAcc } = resolveAccount(tx, 'to')
            const kind = txKind(fromAcc?.type, toAcc?.type)
            return kind === 'unknown'
              ? <Text type="secondary">—</Text>
              : <Tag color={KIND_COLOR[kind]}>{KIND_LABEL[kind]}</Tag>
          },
        },
        {
          title: '',
          key: 'actions',
          width: 72,
          render: (_: unknown, tx: Transaction) => (
            <Space size={2}>
              <Button size="small" type="text" icon={<EditOutlined />} disabled={isLocked} onClick={() => onEdit(tx)} />
              <Popconfirm title="Delete this transaction?" onConfirm={() => onDelete(tx)} okText="Delete" okType="danger" disabled={isLocked}>
                <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled={isLocked} />
              </Popconfirm>
            </Space>
          ),
        },
      ]}
    />
  )
}

// ─── Main page ────────────────────────────────────────────────────────────────

type TxModalState = { open: boolean; tx: Transaction | null; planId: string | null; budgetId: string | null }
type BudgetModalState = { open: boolean; budget: Budget | null }

let temporaryId = 0

function nextTemporaryId(kind: 'budget' | 'transaction') {
  temporaryId += 1
  return `new-${kind}-${temporaryId}`
}

function clonePlan(plan: Plan): Plan {
  return structuredClone(plan)
}

function isTemporaryId(id: string) {
  return id.startsWith('new-')
}

function sameSaveBody<T>(left: T, right: T) {
  return JSON.stringify(left) === JSON.stringify(right)
}

export default function PlanEditPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const returnState = (location.state as { returnState?: PlansOverviewState } | null)?.returnState
  const [messageApi, contextHolder] = message.useMessage()

  const [plan, setPlan] = useState<Plan | null>(null)
  const [originalPlan, setOriginalPlan] = useState<Plan | null>(null)
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [savingChanges, setSavingChanges] = useState(false)
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false)

  const [txModal, setTxModal] = useState<TxModalState>({ open: false, tx: null, planId: null, budgetId: null })
  const [budgetModal, setBudgetModal] = useState<BudgetModalState>({ open: false, budget: null })
  const [planModalOpen, setPlanModalOpen] = useState(false)

  const load = useCallback(async () => {
    if (!id) return
    setLoading(true)
    setError(null)
    try {
      const [planRes, accountsRes] = await Promise.all([
        // Cast to unknown so we can detect old vs new API response shape
        apiClient.get<Plan & { transactions?: Transaction[] }>(`/api/plans/${id}`),
        apiClient.get<Account[]>('/api/accounts'),
      ])
      setAccounts(accountsRes.data)
      const raw = planRes.data

      if (Array.isArray(raw.transactions)) {
        // New endpoint: transactions and template data are already embedded
        const loadedPlan = raw as Plan
        setPlan(loadedPlan)
        setOriginalPlan(clonePlan(loadedPlan))
        return
      }

      // Old endpoint: fetch budgets and transactions separately then assemble
      const [budgetsRes, txRes] = await Promise.all([
        // GET /api/budgets applies template inheritance → names/amounts are effective values
        apiClient.get<Budget[]>('/api/budgets', { params: { planId: id } }),
        apiClient.get<Transaction[]>('/api/transactions', { params: { planId: id } }),
      ])

      const budgetTxs = new Map(budgetsRes.data.map((b) => [b.id, [] as Transaction[]]))
      const directTxs: Transaction[] = []
      for (const tx of txRes.data) {
        if (tx.budgetId) budgetTxs.get(tx.budgetId)?.push(tx)
        else directTxs.push(tx)
      }

      // Resolve plan's effective name if it's an instance with null name
      let planTemplate = raw.template ?? null
      if (!raw.name && raw.templateId && !planTemplate) {
        try {
          const tplRes = await apiClient.get<{ name: string | null }>(`/api/plans/${raw.templateId}`)
          planTemplate = { name: tplRes.data.name }
        } catch { /* non-critical */ }
      }

      const loadedPlan = {
        ...raw,
        template: planTemplate,
        budgets: budgetsRes.data.map((b) => ({ ...b, transactions: budgetTxs.get(b.id) ?? [] })),
        transactions: directTxs,
      } as Plan
      setPlan(loadedPlan)
      setOriginalPlan(clonePlan(loadedPlan))
    } catch (err: unknown) {
      const e = err as { response?: { data?: { message?: string } }; message?: string }
      setError(e?.response?.data?.message ?? e?.message ?? 'Failed to load')
    } finally {
      setLoading(false)
    }
  }, [id])

  useEffect(() => { load() }, [load])

  const { actionsFor: txActionsFor, modals: txActionModals } = usePlanTxActions(load)

  // Executed transactions are edited through their own dialog, which saves immediately
  function editTx(tx: Transaction) {
    if (!tx.executedOn) {
      setTxModal({ open: true, tx, planId: tx.planId, budgetId: tx.budgetId })
      return
    }
    if (plan && originalPlan && JSON.stringify(plan) !== JSON.stringify(originalPlan)) {
      messageApi.warning('Save or discard your changes before editing an executed transaction')
      return
    }
    const ctx = { id: tx.id, planId: id!, planStatus: plan!.statusCode, budgetCompleted: false, templateId: tx.templateId, executed: true }
    void txActionsFor(ctx).find((a) => a.key === 'editExecuted')?.onClick()
  }

  // ── Transaction CRUD ──────────────────────────────────────────────────────────

  async function saveTx(body: TxSaveBody) {
    if (!plan) return
    const fromAccount = body.fromAccountId ? accounts.find((account) => account.id === body.fromAccountId) ?? null : null
    const toAccount = body.toAccountId ? accounts.find((account) => account.id === body.toAccountId) ?? null : null
    const updatedTx: Transaction = txModal.tx
      ? { ...txModal.tx, ...body, fromAccount, toAccount }
      : {
          id: nextTemporaryId('transaction'), ...body,
          fromAccount, toAccount,
          planId: txModal.budgetId ? null : txModal.planId,
          budgetId: txModal.budgetId,
          type: 'TRANSACTION', templateId: null, template: null,
          amount: null, executedOn: null,
        }
    setPlan({
      ...plan,
      transactions: txModal.budgetId
        ? plan.transactions
        : txModal.tx
          ? plan.transactions.map((tx) => tx.id === updatedTx.id ? updatedTx : tx)
          : [...plan.transactions, updatedTx],
      budgets: plan.budgets.map((budget) => budget.id !== txModal.budgetId
        ? budget
        : {
            ...budget,
            transactions: txModal.tx
              ? budget.transactions.map((tx) => tx.id === updatedTx.id ? updatedTx : tx)
              : [...budget.transactions, updatedTx],
          }),
    })
    setTxModal({ open: false, tx: null, planId: null, budgetId: null })
  }

  async function deleteTx(tx: Transaction) {
    if (!plan) return
    setPlan({
      ...plan,
      transactions: plan.transactions.filter((candidate) => candidate.id !== tx.id),
      budgets: plan.budgets.map((budget) => ({
        ...budget,
        transactions: budget.transactions.filter((candidate) => candidate.id !== tx.id),
      })),
    })
  }

  // ── Budget CRUD ───────────────────────────────────────────────────────────────

  async function saveBudget(body: BudgetSaveBody) {
    if (!plan || !id) return
    const updatedBudget: Budget = budgetModal.budget
      ? { ...budgetModal.budget, ...body }
      : { id: nextTemporaryId('budget'), ...body, planId: id, templateId: null, template: null, transactions: [] }
    setPlan({
      ...plan,
      budgets: budgetModal.budget
        ? plan.budgets.map((budget) => budget.id === updatedBudget.id ? updatedBudget : budget)
        : [...plan.budgets, updatedBudget],
    })
    setBudgetModal({ open: false, budget: null })
  }

  async function deleteBudget(budget: Budget) {
    if (!plan) return
    setPlan({ ...plan, budgets: plan.budgets.filter((candidate) => candidate.id !== budget.id) })
  }

  // Saved immediately, independent of the draft budgets/transactions
  async function savePlanDetails(name: string, tagIds: string[] | undefined): Promise<boolean> {
    try {
      await apiClient.patch(`/api/plans/${id}`, { name })
      if (tagIds) await apiClient.put(`/api/tags/objects/plan/${id}`, { tagIds })
      setPlan((current) => (current ? { ...current, name } : current))
      setOriginalPlan((current) => (current ? { ...current, name } : current))
      setPlanModalOpen(false)
      messageApi.success('Plan template updated')
      return true
    } catch (err: unknown) {
      const e = err as { response?: { data?: { message?: string; error?: string } }; message?: string }
      messageApi.error(e?.response?.data?.message ?? e?.response?.data?.error ?? e?.message ?? 'Save failed')
      return false
    }
  }

  function txBody(tx: Transaction): TxSaveBody {
    return {
      name: tx.name,
      plannedAmount: tx.plannedAmount,
      fromAccountId: tx.fromAccountId,
      toAccountId: tx.toAccountId,
      dueDateConfig: tx.dueDateConfig,
      tagIds: tx.tagIds,
    }
  }

  async function saveChanges() {
    if (!plan || !originalPlan || !id) return
    setSavingChanges(true)
    try {
      const originalBudgets = new Map(originalPlan.budgets.map((budget) => [budget.id, budget]))
      const originalTransactions = new Map(
        [...originalPlan.transactions, ...originalPlan.budgets.flatMap((budget) => budget.transactions)]
          .map((tx) => [tx.id, tx]),
      )
      const draftTransactions = [...plan.transactions, ...plan.budgets.flatMap((budget) => budget.transactions)]
      const draftTransactionIds = new Set(draftTransactions.map((tx) => tx.id))
      const deletedBudgetIds = new Set(
        originalPlan.budgets.filter((budget) => !plan.budgets.some((draft) => draft.id === budget.id)).map((budget) => budget.id),
      )

      for (const tx of originalTransactions.values()) {
        if (!draftTransactionIds.has(tx.id) && !deletedBudgetIds.has(tx.budgetId ?? '')) {
          await apiClient.delete(`/api/transactions/${tx.id}`)
        }
      }
      for (const budget of plan.budgets) {
        const originalBudget = originalBudgets.get(budget.id)
        if (originalBudget && !sameSaveBody({ name: budget.name, amount: budget.amount, defaultAccountId: budget.defaultAccountId ?? null }, { name: originalBudget.name, amount: originalBudget.amount, defaultAccountId: originalBudget.defaultAccountId ?? null })) {
          await apiClient.patch(`/api/budgets/${budget.id}`, { name: budget.name, amount: budget.amount, defaultAccountId: budget.defaultAccountId ?? null })
        }
        if (originalBudget && budget.tagIds) {
          await apiClient.put(`/api/tags/objects/budget/${budget.id}`, { tagIds: budget.tagIds })
        }
      }

      const budgetIds = new Map<string, string>()
      for (const budget of plan.budgets.filter((candidate) => isTemporaryId(candidate.id))) {
        const response = await apiClient.post<Budget>('/api/budgets', { name: budget.name, amount: budget.amount, defaultAccountId: budget.defaultAccountId ?? null, planId: id })
        budgetIds.set(budget.id, response.data.id)
        if (budget.tagIds?.length) {
          await apiClient.put(`/api/tags/objects/budget/${response.data.id}`, { tagIds: budget.tagIds })
        }
      }
      for (const tx of draftTransactions) {
        if (isTemporaryId(tx.id)) {
          await apiClient.post('/api/transactions', {
            ...txBody(tx), type: 'TRANSACTION',
            planId: tx.budgetId ? null : id,
            budgetId: tx.budgetId ? budgetIds.get(tx.budgetId) ?? tx.budgetId : null,
          })
          continue
        }
        const originalTx = originalTransactions.get(tx.id)
        if (originalTx && !sameSaveBody(txBody(tx), txBody(originalTx))) {
          await apiClient.patch(`/api/transactions/${tx.id}`, txBody(tx))
        }
      }
      for (const budgetId of deletedBudgetIds) {
        await apiClient.delete(`/api/budgets/${budgetId}`)
      }
      messageApi.success('Changes saved')
      await load()
      navigate('/plans', { state: returnState })
    } catch (err: unknown) {
      const e = err as { response?: { data?: { message?: string } }; message?: string }
      messageApi.error(e?.response?.data?.message ?? e?.message ?? 'Save failed')
    } finally {
      setSavingChanges(false)
    }
  }

  function discardChanges() {
    if (!originalPlan) return
    setPlan(clonePlan(originalPlan))
    setTxModal({ open: false, tx: null, planId: null, budgetId: null })
    setBudgetModal({ open: false, budget: null })
    navigate('/plans', { state: returnState })
  }

  // ─── Render ───────────────────────────────────────────────────────────────────

  if (loading) return <div style={{ textAlign: 'center', padding: 64 }}><Spin size="large" /></div>
  if (error || !plan) return <Alert type="error" title={error ?? 'Plan not found'} showIcon />

  // Instances in terminal states cannot be modified
  const isLocked = !plan.isTemplate && (plan.statusCode === 3 || plan.statusCode === 4)
  const hasUnsavedChanges = !!originalPlan && JSON.stringify(plan) !== JSON.stringify(originalPlan)
  const effectiveName = plan.name ?? plan.template?.name ?? '(unnamed)'
  const accountMap = new Map(accounts.map((account) => [account.id, account]))

  function signedPlannedAmount(tx: Transaction): number {
    const fromAccount = tx.fromAccount ?? (tx.fromAccountId ? accountMap.get(tx.fromAccountId) : undefined)
      ?? (tx.template?.fromAccountId ? accountMap.get(tx.template.fromAccountId) : undefined)
    const toAccount = tx.toAccount ?? (tx.toAccountId ? accountMap.get(tx.toAccountId) : undefined)
      ?? (tx.template?.toAccountId ? accountMap.get(tx.template.toAccountId) : undefined)
    const amount = amountValue(tx.plannedAmount ?? tx.template?.plannedAmount)
    const kind = txKind(fromAccount?.type, toAccount?.type)
    if (kind === 'income') return amount
    if (kind === 'expense') return -amount
    return 0
  }

  const budgetExpense = plan.budgets.reduce(
    (total, budget) => total + amountValue(budget.amount ?? budget.template?.amount),
    0,
  )
  const transactionSummary = [...plan.transactions, ...plan.budgets.flatMap((budget) => budget.transactions)].reduce(
    (summary, tx) => {
      const amount = signedPlannedAmount(tx)
      if (amount > 0) summary.income += amount
      if (amount < 0) summary.expense += amount
      summary.total += amount
      return summary
    },
    { income: 0, expense: -budgetExpense, total: -budgetExpense },
  )
  const generalTotal = plan.transactions.reduce(
    (total, tx) => total + signedPlannedAmount(tx),
    0,
  )

  function handleBack() {
    if (hasUnsavedChanges) {
      setExitConfirmOpen(true)
      return
    }
    navigate('/plans', { state: returnState })
  }

  return (
    <Space direction="vertical" style={{ width: '100%' }} size="large">
      {contextHolder}

      {/* Header */}
      <Space align="center" wrap>
        <Button icon={<ArrowLeftOutlined />} type="text" onClick={handleBack} />
        {hasUnsavedChanges && (
          <Tooltip title="Save and close">
            <Button type="primary" icon={<SaveOutlined />} loading={savingChanges} onClick={saveChanges} />
          </Tooltip>
        )}
        <Title level={4} style={{ margin: 0 }}>{effectiveName}</Title>
        {plan.isTemplate && !isLocked && (
          <Tooltip title="Edit name and tags">
            <Button type="text" size="small" icon={<EditOutlined />} onClick={() => setPlanModalOpen(true)} />
          </Tooltip>
        )}
        <Tag color="purple">{plan.intervalType}</Tag>
        {plan.isTemplate
          ? <><Tag color="volcano">TEMPLATE</Tag><Tag color={STATUS_COLOR[plan.statusCode]}>{STATUS_LABEL[plan.statusCode]}</Tag></>
          : <Tag color={STATUS_COLOR[plan.statusCode]}>{STATUS_LABEL[plan.statusCode]}</Tag>}
        {plan.templateId && <Tag style={{ fontSize: 11 }}>Instance</Tag>}
      </Space>

      <Space size="large">
        <Text type="secondary">Income: <span style={{ color: '#3f8600' }}>{fmtAmount(String(transactionSummary.income))}</span></Text>
        <Text type="secondary">Expenses: <span style={{ color: '#cf1322' }}>{fmtAmount(String(transactionSummary.expense))}</span></Text>
        <Text type="secondary">Total: <span style={{ color: transactionSummary.total < 0 ? '#cf1322' : '#3f8600' }}>{fmtAmount(String(transactionSummary.total))}</span></Text>
      </Space>

      {isLocked && (
        <Alert
          type="warning"
          showIcon
          title={`This plan is ${STATUS_LABEL[plan.statusCode].toLowerCase()} and cannot be modified.`}
        />
      )}

      {/* Budgets */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <Title level={5} style={{ margin: 0 }}>Budgets</Title>
          {!isLocked && (
            <Button size="small" icon={<PlusOutlined />} onClick={() => setBudgetModal({ open: true, budget: null })}>
              Add Budget
            </Button>
          )}
        </div>
        <Collapse
          items={[
            {
              key: '__general__',
              label: (
                <div style={{ display: 'flex', alignItems: 'center', width: '100%' }}>
                  <Text strong>General</Text>
                  <Text style={{ marginLeft: 'auto', fontSize: 12, color: generalTotal < 0 ? '#cf1322' : '#3f8600' }}>
                    {fmtAmount(String(generalTotal))}
                  </Text>
                </div>
              ),
              children: (
                <div style={{ width: '100%' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                    {plan.transactions.length > 0 && <Title level={5} style={{ margin: 0 }}>Transactions</Title>}
                    {!isLocked && plan.transactions.length > 0 && (
                      <Button size="small" icon={<PlusOutlined />} onClick={() => setTxModal({ open: true, tx: null, planId: id!, budgetId: null })}>
                        Add Transaction
                      </Button>
                    )}
                  </div>
                  {plan.transactions.length > 0 ? (
                    <TransactionTable
                      transactions={plan.transactions}
                      accounts={accounts}
                      isLocked={isLocked}
                      onEdit={editTx}
                      onDelete={deleteTx}
                    />
                  ) : (
                    <div style={{ minHeight: 96, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                      <Text type="secondary">There are no transactions yet.</Text>
                      {!isLocked && (
                        <Button size="small" icon={<PlusOutlined />} onClick={() => setTxModal({ open: true, tx: null, planId: id!, budgetId: null })}>
                          Add Transaction
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              ),
            },
            ...plan.budgets.map((budget) => {
                const effectiveBudgetName = budget.name ?? budget.template?.name ?? '(unnamed)'
                const effectiveAmount = budget.amount ?? budget.template?.amount
                const amountIsInherited = !budget.amount && !!budget.template?.amount
                const budgetTotal = -amountValue(effectiveAmount) + budget.transactions.reduce(
                  (total, tx) => total + signedPlannedAmount(tx),
                  0,
                )
                return {
                  key: budget.id,
                  label: (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
                      <Text strong style={{ flex: 1 }}>{effectiveBudgetName}</Text>
                      {(budget.defaultAccountId ?? budget.template?.defaultAccountId) && (
                        <Tag style={{ margin: 0, fontSize: 11 }}>{accountMap.get((budget.defaultAccountId ?? budget.template?.defaultAccountId)!)?.name ?? 'account'}</Tag>
                      )}
                      <Text style={{ fontSize: 12, color: budgetTotal < 0 ? '#cf1322' : '#3f8600', fontStyle: amountIsInherited ? 'italic' : undefined }}>
                          {fmtAmount(String(budgetTotal))}
                          {amountIsInherited && ' (inherited)'}
                      </Text>
                      {!isLocked && (
                        <>
                          <Button
                            size="small" type="text" icon={<EditOutlined />}
                            onClick={(e) => { e.stopPropagation(); setBudgetModal({ open: true, budget }) }}
                          />
                          <Popconfirm
                            title="Delete this budget and all its transactions?"
                            onConfirm={() => deleteBudget(budget)}
                            okText="Delete" okType="danger"
                            onPopupClick={(e) => e.stopPropagation()}
                          >
                            <Button
                              size="small" type="text" danger icon={<DeleteOutlined />}
                              onClick={(e) => e.stopPropagation()}
                            />
                          </Popconfirm>
                        </>
                      )}
                    </div>
                  ),
                  children: (
                    <div style={{ width: '100%' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                        {budget.transactions.length > 0 && <Title level={5} style={{ margin: 0 }}>Transactions</Title>}
                        {!isLocked && budget.transactions.length > 0 && (
                          <Button
                            size="small" icon={<PlusOutlined />}
                            onClick={() => setTxModal({ open: true, tx: null, planId: null, budgetId: budget.id })}
                          >
                            Add Transaction
                          </Button>
                        )}
                      </div>
                      {budget.transactions.length > 0 ? (
                        <TransactionTable
                          transactions={budget.transactions}
                          accounts={accounts}
                          isLocked={isLocked}
                          onEdit={editTx}
                          onDelete={deleteTx}
                        />
                      ) : (
                        <div style={{ minHeight: 96, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                          <Text type="secondary">There are no transactions yet.</Text>
                          {!isLocked && (
                            <Button
                              size="small" icon={<PlusOutlined />}
                              onClick={() => setTxModal({ open: true, tx: null, planId: null, budgetId: budget.id })}
                            >
                              Add Transaction
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  ),
                }
            }),
          ]}
        />
      </div>

      {/* Modals */}
      {txActionModals}
      <TransactionModal
        open={txModal.open}
        tx={txModal.tx}
        accounts={accounts}
        planIntervalType={plan.intervalType}
        editTags
        initialTagIds={txModal.tx?.tagIds}
        tagDefaults={{
          planId: plan.id,
          budgetId: txModal.budgetId,
          budgetTagIds: plan.budgets.find((budget) => budget.id === txModal.budgetId)?.tagIds,
        }}
        onOk={saveTx}
        onPartnerCreated={(a) => setAccounts((prev) => [...prev, { ...a, type: 'PAYMENT_PARTNER' }])}
        onCancel={() => setTxModal({ open: false, tx: null, planId: null, budgetId: null })}
      />
      <BudgetModal
        open={budgetModal.open}
        budget={budgetModal.budget}
        accounts={accounts}
        // Budgets created from a template keep the template's tags
        withTags={plan.isTemplate || !budgetModal.budget?.templateId}
        onOk={saveBudget}
        onCancel={() => setBudgetModal({ open: false, budget: null })}
      />
      <PlanDetailsModal
        open={planModalOpen}
        planId={plan.id}
        name={plan.name}
        onOk={savePlanDetails}
        onCancel={() => setPlanModalOpen(false)}
      />
      <Modal
        open={exitConfirmOpen}
        title="Unsaved changes"
        onCancel={() => setExitConfirmOpen(false)}
        closable={!savingChanges}
        maskClosable={!savingChanges}
        footer={[
          <Button key="continue" disabled={savingChanges} onClick={() => setExitConfirmOpen(false)}>Continue editing</Button>,
          <Button key="discard" danger disabled={savingChanges} onClick={discardChanges}>Discard changes</Button>,
          <Button key="save" type="primary" loading={savingChanges} onClick={saveChanges}>Save changes</Button>,
        ]}
      >
        <Text>You have unsaved changes. Save them before leaving?</Text>
      </Modal>
    </Space>
  )
}
