import { useEffect, useRef, useState, type ReactNode } from 'react'
import { App as AntApp, Button, Collapse, DatePicker, Descriptions, Divider, Form, Input, InputNumber, Modal, Popconfirm, Radio, Select, Space, Tag, Typography } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import dayjs, { type Dayjs } from 'dayjs'
import apiClient from '../api/apiClient'
import { TagsField } from './TagPicker'
import PartnerTagsModal, { partnerLabelRender } from './PartnerTagsModal'
import { apiError } from '../features/planTransactions'

const { Text } = Typography

const ASSET_TYPES = new Set(['CASH', 'BANK', 'INVESTMENT'])

type Direction = 'income' | 'expense' | 'movement'

type AccountRef = { id: string; name: string; type: string }

type BankTicketInfo = {
  ticketId: string | null
  amount: string
  executedOn: string
  partnerName: string | null
  partnerAccountNumber: string | null
  reference: string | null
  variableSymbol: string | null
  constantSymbol: string | null
  specificSymbol: string | null
}

type TicketCandidate = {
  id: string
  amount: string
  executedOn: string
  partnerName: string | null
  reference: string | null
  accountName: string
  days: number
}

/** The part of a transaction the dialog needs; template values are used as fallback for the due day. */
export type TxModalTx = {
  /** Used to load the transaction's tags */
  id?: string | null
  /** Execute mode: a planned transaction without own tags gets the tags of its template */
  templateId?: string | null
  name: string | null
  plannedAmount: string | null
  fromAccountId: string | null
  toAccountId: string | null
  fromAccount?: { type: string } | null
  toAccount?: { type: string } | null
  dueDateConfig: string | null
  template?: { dueDateConfig: string | null } | null
  /** Execute mode: budget to preselect */
  budgetId?: string | null
  /** Execute mode: execution date to preselect (defaults to today) */
  executedOn?: string | null
  /** Execute mode: date to preselect when the transaction has no execution date yet (defaults to today) */
  defaultExecutedOn?: string | null
}

export type TxModalBody = {
  name: string | null
  plannedAmount: string | null
  fromAccountId: string | null
  toAccountId: string | null
  dueDateConfig: string | null
  /** Execute mode only */
  executedOn?: string
  /** Execute mode with a budget list only */
  budgetId?: string | null
  /** Only when editTags is set */
  tagIds?: string[]
}

const WEEKDAY_BITMASK: Record<string, number> = { mon: 1, tue: 2, wed: 4, thu: 8, fri: 16, sat: 32, sun: 64 }
const BITMASK_WEEKDAY: Record<number, string> = { 1: 'mon', 2: 'tue', 4: 'wed', 8: 'thu', 16: 'fri', 32: 'sat', 64: 'sun' }

const DAY_TYPE_OPTIONS = [
  { label: 'Day', value: 'day' },
  { label: 'Monday', value: 'mon' },
  { label: 'Tuesday', value: 'tue' },
  { label: 'Wednesday', value: 'wed' },
  { label: 'Thursday', value: 'thu' },
  { label: 'Friday', value: 'fri' },
  { label: 'Saturday', value: 'sat' },
  { label: 'Sunday', value: 'sun' },
]

const WEEKDAY_OPTIONS = [
  { label: 'Monday', value: 1 },
  { label: 'Tuesday', value: 2 },
  { label: 'Wednesday', value: 4 },
  { label: 'Thursday', value: 8 },
  { label: 'Friday', value: 16 },
  { label: 'Saturday', value: 32 },
  { label: 'Sunday', value: 64 },
]

const MONTH_OPTIONS = [
  { label: 'January', value: 0 }, { label: 'February', value: 1 }, { label: 'March', value: 2 },
  { label: 'April', value: 3 }, { label: 'May', value: 4 }, { label: 'June', value: 5 },
  { label: 'July', value: 6 }, { label: 'August', value: 7 }, { label: 'September', value: 8 },
  { label: 'October', value: 9 }, { label: 'November', value: 10 }, { label: 'December', value: 11 },
]

/**
 * Add/edit a planned transaction ('plan') or log it as executed ('execute').
 * Execute mode asks for the execution date instead of the due day; with tx = null it logs an unplanned transaction.
 */
export default function TransactionModal({ open, tx, accounts, planIntervalType, mode = 'plan', budgets, budgetLocked, plans, planId, onPlanChange, initialBudgetId, extra, resetKey, title, okText, okDisabled, editTags, initialTagIds, tagDefaults, onPartnerCreated, onPartnerRenamed, bankTicketControls, onBankTicketUnlinked, onBankTicketLinked, onOk, onCancel }: {
  open: boolean
  tx: TxModalTx | null
  accounts: AccountRef[]
  planIntervalType: string
  mode?: 'plan' | 'execute'
  /** Shows a budget picker (execute mode); a null value means "no budget" */
  budgets?: { value: string | null; label: string }[]
  budgetLocked?: boolean
  /** Shows a plan picker above the budget picker; the caller supplies the budgets of the chosen plan */
  plans?: { value: string; label: string }[]
  planId?: string
  onPlanChange?: (planId: string) => void
  /** Execute mode: budget to preselect for a new transaction (null = no budget) */
  initialBudgetId?: string | null
  /** Rendered above the form, e.g. plan and transaction pickers */
  extra?: ReactNode
  /** Changing it while open re-initializes the form from tx */
  resetKey?: string
  title?: string
  okText?: string
  okDisabled?: boolean
  /** Shows a tag picker and returns tagIds; the caller must persist them. Otherwise tags are shown read-only. */
  editTags?: boolean
  /** Preselected tags when the transaction has no id to load them from */
  initialTagIds?: string[]
  /**
   * New transactions (tx = null) start with the distinct union of the tags of the plan, the budget and the selected accounts,
   * until the user edits the tags. budgetTagIds overrides the stored tags of an unsaved or edited budget.
   */
  tagDefaults?: { planId?: string | null; budgetId?: string | null; budgetTagIds?: string[] }
  onOk: (body: TxModalBody) => Promise<void>
  onCancel: () => void
  /** Lets the caller add a partner account created from the dialog to its own account list */
  onPartnerCreated?: (account: AccountRef) => void
  /** Lets the caller apply a partner account name changed from the dialog */
  onPartnerRenamed?: (id: string, name: string) => void
  /** Shows the linked bank ticket of an existing transaction with a button to unlink it */
  bankTicketControls?: boolean
  onBankTicketUnlinked?: () => void
  onBankTicketLinked?: () => void
}) {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm()
  const [saving, setSaving] = useState(false)
  const [direction, setDirection] = useState<Direction>('expense')
  const [dueN, setDueN] = useState(1)
  const [dueDayType, setDueDayType] = useState('day')
  const [dueDirection, setDueDirection] = useState<'from_start' | 'from_end'>('from_start')
  const [dueWeekday, setDueWeekday] = useState(1)  // bitmask for weekly
  const [dueMonth, setDueMonth] = useState(0)       // 0-11 offset for yearly
  const [tags, setTags] = useState<{ id: string; name: string }[]>([])
  const [allTags, setAllTags] = useState<{ id: string; name: string }[]>([])
  const [tagIds, setTagIds] = useState<string[]>([])
  const txId = tx?.id ?? null
  const templateId = mode === 'execute' && !tx?.executedOn ? tx?.templateId ?? null : null
  const tagsTouched = useRef(false)
  const watchedBudgetId = Form.useWatch('budgetId', form) as string | null | undefined
  const watchedFromId = Form.useWatch('fromAccountId', form) as string | undefined
  const watchedToId = Form.useWatch('toAccountId', form) as string | undefined
  const [createdPartners, setCreatedPartners] = useState<AccountRef[]>([])
  // The field that receives the partner account created in the nested dialog
  const [newPartnerField, setNewPartnerField] = useState<'fromAccountId' | 'toAccountId' | null>(null)
  const [renamedPartners, setRenamedPartners] = useState<Record<string, string>>({})
  const [editPartnerId, setEditPartnerId] = useState<string | null>(null)
  // undefined while loading
  const [bankTicket, setBankTicket] = useState<BankTicketInfo | null | undefined>(undefined)
  const [unlinking, setUnlinking] = useState(false)
  // Unlinked tickets that fit the transaction, once searched for
  const [candidates, setCandidates] = useState<TicketCandidate[] | null>(null)
  const [finding, setFinding] = useState(false)
  const [linkingId, setLinkingId] = useState<string | null>(null)

  useEffect(() => {
    setBankTicket(undefined)
    setCandidates(null)
    if (!open || !bankTicketControls || !txId) return
    let cancelled = false
    apiClient.get<{ bankTicket?: BankTicketInfo | null }>(`/api/transactions/${txId}`)
      .then((res) => { if (!cancelled) setBankTicket(res.data.bankTicket ?? null) })
      .catch(() => { if (!cancelled) setBankTicket(null) })
    return () => { cancelled = true }
  }, [open, txId, bankTicketControls, resetKey])

  async function findTicket() {
    setFinding(true)
    try {
      const res = await apiClient.get<TicketCandidate[]>(`/api/transactions/${txId}/ticket-candidates`)
      setCandidates(res.data)
      if (res.data.length === 0) message.info('No unlinked bank ticket fits this transaction.')
    } catch (err) {
      message.error(apiError(err, 'Failed to search for bank tickets'))
    } finally {
      setFinding(false)
    }
  }

  async function linkTicket(candidate: TicketCandidate) {
    setLinkingId(candidate.id)
    try {
      await apiClient.post(`/api/transactions/${txId}/link-bank-ticket`, { ticketId: candidate.id })
      const res = await apiClient.get<{ bankTicket?: BankTicketInfo | null }>(`/api/transactions/${txId}`)
      setBankTicket(res.data.bankTicket ?? null)
      setCandidates(null)
      message.success('Bank ticket linked')
      onBankTicketLinked?.()
    } catch (err) {
      message.error(apiError(err, 'Failed to link bank ticket'))
    } finally {
      setLinkingId(null)
    }
  }

  async function unlinkBankTicket() {
    setUnlinking(true)
    try {
      await apiClient.post(`/api/transactions/${txId}/unlink-bank-ticket`)
      setBankTicket(null)
      message.success('Bank ticket unlinked')
      onBankTicketUnlinked?.()
    } catch {
      message.error('Failed to unlink bank ticket')
    } finally {
      setUnlinking(false)
    }
  }

  useEffect(() => {
    tagsTouched.current = false
    setTags([])
    setTagIds(initialTagIds ?? [])
    if (!open) return
    let cancelled = false
    if (editTags) {
      apiClient.get<{ id: string; name: string }[]>('/api/tags')
        .then((res) => { if (!cancelled) setAllTags(res.data) })
        .catch(() => undefined)
    }
    const fetchTags = (id: string) =>
      apiClient.get<{ tags?: { tag: { id: string; name: string } }[] }>(`/api/transactions/${id}`)
        .then((res) => (res.data.tags ?? []).map((t) => t.tag))
    if (txId && !initialTagIds) {
      fetchTags(txId)
        .then((own) => (own.length === 0 && templateId ? fetchTags(templateId) : own))
        .then((loaded) => {
          if (cancelled) return
          setTags(loaded)
          setTagIds(loaded.map((t) => t.id))
        })
        .catch(() => undefined) // unsaved transactions have no tags to load
    }
    return () => { cancelled = true }
  }, [open, txId, editTags, resetKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const defaultsPlanId = tagDefaults?.planId ?? null
  const budgetTagIds = tagDefaults?.budgetTagIds
  const defaultsBudgetId = budgets ? watchedBudgetId ?? null : tagDefaults?.budgetId ?? null
  const defaultsKey = [defaultsPlanId, defaultsBudgetId, budgetTagIds?.join(','), watchedFromId, watchedToId].join('|')

  useEffect(() => {
    if (!open || !editTags || !tagDefaults || tx || tagsTouched.current) return
    let cancelled = false
    const apply = (ids: string[]) => { if (!cancelled && !tagsTouched.current) setTagIds([...new Set([...ids, ...(budgetTagIds ?? [])])]) }
    const accountIds = [watchedFromId, watchedToId].filter(Boolean).join(',')
    apiClient.get<{ id: string }[]>('/api/tags/union', {
      params: {
        planId: defaultsPlanId ?? undefined,
        budgetId: budgetTagIds || !defaultsBudgetId ? undefined : defaultsBudgetId,
        accountIds: accountIds || undefined,
      },
    })
      .then((res) => apply(res.data.map((t) => t.id)))
      .catch(() => apply([]))
    return () => { cancelled = true }
  }, [open, editTags, tx, resetKey, defaultsKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const execute = mode === 'execute'
  const assetAccounts = accounts.filter((a) => ASSET_TYPES.has(a.type))
  const partnerAccounts = [...accounts, ...createdPartners.filter((c) => !accounts.some((a) => a.id === c.id))]
    .filter((a) => a.type === 'PAYMENT_PARTNER')
    .map((a) => ({ ...a, name: renamedPartners[a.id] ?? a.name }))
    .sort((a, b) => a.name.localeCompare(b.name))

  function directionFromTx(t: TxModalTx): Direction {
    const f = ASSET_TYPES.has(t.fromAccount?.type ?? '')
    const v = ASSET_TYPES.has(t.toAccount?.type ?? '')
    if (f && v) return 'movement'
    if (v && !f) return 'income'
    return 'expense'
  }

  function parseDueDateConfig(cfg: string) {
    try {
      const obj = JSON.parse(cfg) as { weekDay?: number; day?: number; backwards?: boolean; week?: number; month?: number }
      if (planIntervalType === 'WEEKLY') {
        setDueWeekday(obj.weekDay ?? 1)
      } else {
        if (obj.month !== undefined) setDueMonth(obj.month)
        if (obj.weekDay !== undefined) {
          setDueDayType(BITMASK_WEEKDAY[obj.weekDay] ?? 'mon')
          setDueN(obj.week ?? 1)
          setDueDirection(obj.backwards ? 'from_end' : 'from_start')
        } else if (obj.day !== undefined) {
          setDueDayType('day')
          setDueN(obj.day)
          setDueDirection(obj.backwards ? 'from_end' : 'from_start')
        }
      }
    } catch { /* ignore */ }
  }

  function buildDueDateConfig(): string | null {
    if (planIntervalType === 'WEEKLY') return JSON.stringify({ weekDay: dueWeekday })
    const base: Record<string, unknown> = {}
    if (planIntervalType === 'YEARLY' && dueMonth > 0) base.month = dueMonth
    if (dueDayType === 'day') {
      base.day = dueN
      if (dueDirection === 'from_end') base.backwards = true
    } else {
      base.weekDay = WEEKDAY_BITMASK[dueDayType]
      if (dueN > 1) base.week = dueN
      if (dueDirection === 'from_end') base.backwards = true
    }
    return JSON.stringify(base)
  }

  useEffect(() => {
    if (!open) return
    form.resetFields()
    setDueN(1); setDueDayType('day'); setDueDirection('from_start'); setDueWeekday(1); setDueMonth(0)
    if (execute) form.setFieldsValue({ executedOn: tx?.executedOn ? dayjs(tx.executedOn) : tx?.defaultExecutedOn ? dayjs(tx.defaultExecutedOn) : dayjs(), budgetId: tx?.budgetId ?? initialBudgetId ?? null })
    if (tx) {
      setDirection(directionFromTx(tx))
      form.setFieldsValue({
        note: tx.name ?? undefined,
        plannedAmount: tx.plannedAmount != null ? parseFloat(tx.plannedAmount) : undefined,
        fromAccountId: tx.fromAccountId ?? undefined,
        toAccountId: tx.toAccountId ?? undefined,
      })
      const cfg = tx.dueDateConfig ?? tx.template?.dueDateConfig
      if (cfg) parseDueDateConfig(cfg)
    } else {
      setDirection('expense')
    }
  }, [open, resetKey]) // eslint-disable-line react-hooks/exhaustive-deps

  function handleDirectionChange(newDir: Direction) {
    const fromId = form.getFieldValue('fromAccountId') as string | undefined
    const toId = form.getFieldValue('toAccountId') as string | undefined
    // Swap accounts when toggling income ↔ expense
    if ((direction === 'expense' && newDir === 'income') || (direction === 'income' && newDir === 'expense')) {
      form.setFieldsValue({ fromAccountId: toId, toAccountId: fromId })
    } else {
      const newFrom = newDir === 'income' ? partnerAccounts : assetAccounts
      const newTo = newDir === 'movement' || newDir === 'income' ? assetAccounts : partnerAccounts
      if (fromId && !newFrom.find((a) => a.id === fromId)) form.setFieldValue('fromAccountId', undefined)
      if (toId && !newTo.find((a) => a.id === toId)) form.setFieldValue('toAccountId', undefined)
    }
    setDirection(newDir)
  }

  async function handleOk() {
    const values = await form.validateFields()
    setSaving(true)
    try {
      await onOk({
        name: values.note || null,
        plannedAmount: values.plannedAmount != null ? String(values.plannedAmount) : null,
        fromAccountId: values.fromAccountId ?? null,
        toAccountId: values.toAccountId ?? null,
        dueDateConfig: !execute && planIntervalType !== 'ONE_TIME' ? buildDueDateConfig() : null,
        ...(execute ? { executedOn: (values.executedOn as Dayjs).hour(12).toISOString() } : {}),
        ...(execute && budgets ? { budgetId: (values.budgetId as string | null) ?? null } : {}),
        ...(editTags ? { tagIds } : {}),
      })
    } finally { setSaving(false) }
  }

  const fromLabel = direction === 'income' ? 'Payment Partner' : direction === 'expense' ? 'Account' : 'From Account'
  const toLabel = direction === 'income' ? 'Account' : direction === 'expense' ? 'Payment Partner' : 'To Account'
  const fromOptions = direction === 'income' ? partnerAccounts : assetAccounts
  const toOptions = direction === 'movement' || direction === 'income' ? assetAccounts : partnerAccounts

  const hasDueDate = !execute && planIntervalType !== 'ONE_TIME'
  const isWeekly = planIntervalType === 'WEEKLY'
  // The payment partner side is optional; the account of the user is always required
  const requiredRule = [{ required: true, message: 'Select an account' }]
  const fromRules = execute && direction !== 'income' ? requiredRule : []
  const toRules = execute && direction !== 'expense' ? requiredRule : []

  function partnerCreated(created: AccountRef) {
    setCreatedPartners((prev) => [...prev, created])
    onPartnerCreated?.(created)
    if (newPartnerField) form.setFieldValue(newPartnerField, created.id)
  }

  const newPartnerDropdown = (field: 'fromAccountId' | 'toAccountId') => (menu: ReactNode) => (
    <>
      {menu}
      <Divider style={{ margin: '4px 0' }} />
      <Button type="link" icon={<PlusOutlined />} onClick={() => setNewPartnerField(field)}>New partner account</Button>
    </>
  )

  return (
    <Modal
      open={open}
      title={title ?? (execute ? (tx ? 'Execute Transaction' : 'Log Transaction') : (tx ? 'Edit Transaction' : 'Add Transaction'))}
      okText={okText ?? (execute ? (tx ? 'Execute' : 'Log') : undefined)}
      okButtonProps={{ disabled: okDisabled }}
      onOk={handleOk}
      onCancel={onCancel}
      confirmLoading={saving}
      destroyOnClose
      width={500}
    >
      <Space direction="vertical" style={{ width: '100%', marginTop: 12 }} size={12}>
        {extra}
        {/* Direction selector */}
        <Radio.Group
          value={direction}
          onChange={(e) => handleDirectionChange(e.target.value as Direction)}
          optionType="button"
          buttonStyle="solid"
          style={{ width: '100%', display: 'flex' }}
        >
          <Radio.Button value="income" style={{ flex: 1, textAlign: 'center' }}>Income</Radio.Button>
          <Radio.Button value="expense" style={{ flex: 1, textAlign: 'center' }}>Expense</Radio.Button>
          <Radio.Button value="movement" style={{ flex: 1, textAlign: 'center' }}>Movement</Radio.Button>
        </Radio.Group>

        <Form form={form} layout="vertical" style={{ marginBottom: 0 }}>
          <Form.Item
            name="plannedAmount"
            label="Amount"
            rules={execute ? [{ required: true, type: 'number', min: 0.01, message: 'Enter a positive amount' }] : []}
          >
            <InputNumber style={{ width: '100%' }} precision={2} suffix="€" placeholder="0.00" />
          </Form.Item>
          {execute && (
            <Form.Item name="executedOn" label="Executed on" rules={[{ required: true }]}>
              <DatePicker allowClear={false} showToday style={{ width: '100%' }} />
            </Form.Item>
          )}
          <Form.Item name="note" label="Note">
            <Input allowClear placeholder="Description…" />
          </Form.Item>
          <Form.Item name="fromAccountId" label={fromLabel} rules={fromRules}>
            <Select
              allowClear
              showSearch={direction === 'income'}
              optionFilterProp="label"
              placeholder={`Select ${fromLabel.toLowerCase()}…`}
              options={fromOptions.map((a) => ({ value: a.id, label: a.name }))}
              popupRender={direction === 'income' ? newPartnerDropdown('fromAccountId') : undefined}
              labelRender={direction === 'income' ? partnerLabelRender(setEditPartnerId) : undefined}
            />
          </Form.Item>
          <Form.Item name="toAccountId" label={toLabel} rules={toRules} style={{ marginBottom: execute && budgets ? undefined : 0 }}>
            <Select
              allowClear
              showSearch={direction === 'expense'}
              optionFilterProp="label"
              placeholder={`Select ${toLabel.toLowerCase()}…`}
              options={toOptions.map((a) => ({ value: a.id, label: a.name }))}
              popupRender={direction === 'expense' ? newPartnerDropdown('toAccountId') : undefined}
              labelRender={direction === 'expense' ? partnerLabelRender(setEditPartnerId) : undefined}
            />
          </Form.Item>
          {execute && budgets && plans && (
            <Form.Item label="Plan">
              <Select
                showSearch optionFilterProp="label" options={plans} value={planId}
                onChange={(id: string) => { form.setFieldValue('budgetId', null); onPlanChange?.(id) }}
              />
            </Form.Item>
          )}
          {execute && budgets && (
            <Form.Item name="budgetId" label="Budget" style={{ marginBottom: 0 }}>
              <Select options={budgets} disabled={budgetLocked} />
            </Form.Item>
          )}
        </Form>

        {/* Due date configurator */}
        {hasDueDate && (
          <>
            <Divider style={{ margin: '4px 0' }} />
            <div>
              <Text strong>Due day</Text>
              <br />
              <Text type="secondary" style={{ fontSize: 12 }}>Set the day when the transaction should be executed.</Text>
            </div>
            {isWeekly ? (
              <Select
                value={dueWeekday}
                onChange={setDueWeekday}
                style={{ width: '100%' }}
                options={WEEKDAY_OPTIONS}
              />
            ) : (
              <Space wrap size={4}>
                <Select
                  value={dueN}
                  onChange={setDueN}
                  style={{ width: 68 }}
                  options={Array.from(
                    { length: dueDayType === 'day' ? 31 : 5 },
                    (_, i) => ({ value: i + 1, label: `${i + 1}.` })
                  )}
                />
                <Select
                  value={dueDayType}
                  onChange={(v) => { setDueDayType(v); if (v !== 'day' && dueN > 5) setDueN(1) }}
                  style={{ width: 130 }}
                  options={DAY_TYPE_OPTIONS}
                />
                <Select
                  value={dueDirection}
                  onChange={setDueDirection}
                  style={{ width: 172 }}
                  options={[
                    { label: 'of the', value: 'from_start' },
                    { label: 'before the end of', value: 'from_end' },
                  ]}
                />
                {planIntervalType === 'YEARLY' ? (
                  <Select
                    value={dueMonth}
                    onChange={setDueMonth}
                    style={{ width: 130 }}
                    options={MONTH_OPTIONS}
                  />
                ) : (
                  <Text>month.</Text>
                )}
              </Space>
            )}
          </>
        )}

        {(editTags || tags.length > 0) && (
          <>
            <Divider style={{ margin: '4px 0' }} />
            <div>
              <Text strong>Tags</Text>
              {editTags ? (
                <div style={{ marginTop: 8 }}>
                  <TagsField tags={allTags} value={tagIds} onChange={(ids) => { tagsTouched.current = true; setTagIds(ids) }} />
                </div>
              ) : (
                <div style={{ marginTop: 8 }}>
                  <Space size={[4, 4]} wrap>
                    {tags.map((t) => <Tag key={t.id}>{t.name}</Tag>)}
                  </Space>
                </div>
              )}
            </div>
          </>
        )}

        {bankTicket === null && (
          <div style={{ border: '1px solid #f0f0f0', borderRadius: 6, padding: '6px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Text strong style={{ flex: 1 }}>Bank ticket<Text type="secondary" style={{ fontWeight: 'normal' }}> - none linked</Text></Text>
              <Button size="small" loading={finding} onClick={() => void findTicket()}>Find matching ticket</Button>
            </div>
            {candidates && candidates.length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {candidates.map((c, i) => (
                  <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div style={{ flex: 1, minWidth: 0, fontSize: 12 }}>
                      <div>
                        {i === 0 && <Tag color="green" style={{ marginInlineEnd: 4 }}>Best match</Tag>}
                        {new Date(c.executedOn).toLocaleDateString('sk-SK')} · {Number(c.amount).toFixed(2)} € · {c.partnerName ?? '—'}
                      </div>
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        {c.accountName}{c.reference ? ` · ${c.reference}` : ''} · {c.days === 0 ? 'same day' : `${c.days} day${c.days === 1 ? '' : 's'} apart`}
                      </Text>
                    </div>
                    <Button size="small" type={i === 0 ? 'primary' : 'default'} loading={linkingId === c.id} disabled={linkingId !== null && linkingId !== c.id} onClick={() => void linkTicket(c)}>Link</Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {bankTicket && (
            <Collapse
              size="small"
              items={[{
                key: 'ticket',
                label: <Text strong>Bank ticket</Text>,
                extra: (
                  <span onClick={(e) => e.stopPropagation()}>
                    <Popconfirm
                      title="Unlink the bank ticket?"
                      description="The ticket stays stored as unlinked, so it can be matched to another transaction."
                      okText="Unlink"
                      okType="danger"
                      onConfirm={unlinkBankTicket}
                    >
                      <Button size="small" danger loading={unlinking}>Unlink</Button>
                    </Popconfirm>
                  </span>
                ),
                children: <Descriptions size="small" column={1} items={[
                { key: 'date', label: 'Date', children: new Date(bankTicket.executedOn).toLocaleDateString('sk-SK') },
                { key: 'amount', label: 'Amount', children: `${Number(bankTicket.amount).toFixed(2)} \u20ac` },
                ...([
                  ['partner', 'Partner', bankTicket.partnerName],
                  ['account', 'Partner account', bankTicket.partnerAccountNumber],
                  ['reference', 'Reference', bankTicket.reference],
                  ['vs', 'Variable symbol', bankTicket.variableSymbol],
                  ['ks', 'Constant symbol', bankTicket.constantSymbol],
                  ['ss', 'Specific symbol', bankTicket.specificSymbol],
                  ['ticket', 'Ticket ID', bankTicket.ticketId],
                ] as const).filter(([, , value]) => !!value).map(([key, label, value]) => ({ key, label, children: value })),
              ]} />,
              }]}
            />
        )}
      </Space>

      <PartnerTagsModal
        creating={newPartnerField !== null}
        existingNames={partnerAccounts.map((a) => a.name)}
        onClose={() => setNewPartnerField(null)}
        onCreated={partnerCreated}
      />

      <PartnerTagsModal
        partner={partnerAccounts.find((a) => a.id === editPartnerId) ?? null}
        existingNames={partnerAccounts.map((a) => a.name)}
        onClose={() => setEditPartnerId(null)}
        onSaved={(id, _tagIds, name) => { setRenamedPartners((prev) => ({ ...prev, [id]: name })); onPartnerRenamed?.(id, name) }}
      />
    </Modal>
  )
}
