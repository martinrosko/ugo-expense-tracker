import { useCallback, useEffect, useState } from 'react'
import { App as AntApp, Button, DatePicker, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Table, Tag, Typography } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { AuditOutlined, DeleteOutlined, EditOutlined, PlusOutlined, TeamOutlined } from '@ant-design/icons'
import dayjs, { type Dayjs } from 'dayjs'
import apiClient from '../api/apiClient'
import { apiError } from '../features/planTransactions'
import { BANKS, BankLabel, bankByCode } from '../features/banks'

const { Title, Paragraph, Text } = Typography

type OwnAccount = { id: string; name: string; type: string; isOwner: boolean; bank?: string | null; initialBalance?: string | null; balance?: number; lastReconciledOn?: string | null }
type CoOwner = { userId: string; email: string; name: string }
type Reconciliation = { id: string; on: string; observed: number; unexplained: number }

const fmt = (v: number) => (v < 0 ? '-' : '') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €'
const diffColor = (v: number) => (Math.abs(v) < 0.005 ? undefined : v > 0 ? '#3f8600' : '#cf1322')

const ASSET_TYPES = ['CASH', 'BANK', 'INVESTMENT']

type NewAccount = { name: string; type: string; initialBalance?: number; bank?: string }

export default function SettingsAccountsPage() {
  const { message } = AntApp.useApp()
  const [accounts, setAccounts] = useState<OwnAccount[]>([])
  const [loading, setLoading] = useState(true)
  const [sharing, setSharing] = useState<OwnAccount | null>(null)
  const [coOwners, setCoOwners] = useState<CoOwner[]>([])
  const [email, setEmail] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<OwnAccount | null>(null)
  const [creating, setCreating] = useState(false)
  const [createForm] = Form.useForm<NewAccount>()
  const newType = Form.useWatch('type', createForm)
  const [reconciling, setReconciling] = useState<OwnAccount | null>(null)
  const [recDate, setRecDate] = useState<Dayjs>(() => dayjs())
  const [recBalance, setRecBalance] = useState<number | null>(null)
  const [tracked, setTracked] = useState<number | null>(null)
  const [history, setHistory] = useState<Reconciliation[]>([])
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await apiClient.get<OwnAccount[]>('/api/accounts', { params: { withBalance: 'true' } })
      setAccounts(res.data.filter((a) => ASSET_TYPES.includes(a.type)))
    } catch (err) {
      message.error(apiError(err, 'Failed to load accounts'))
    } finally {
      setLoading(false)
    }
  }, [message])

  const loadCoOwners = useCallback(async (account: OwnAccount) => {
    try {
      setCoOwners((await apiClient.get<CoOwner[]>(`/api/accounts/${account.id}/co-owners`)).data)
    } catch (err) {
      message.error(apiError(err, 'Failed to load co-owners'))
    }
  }, [message])

  useEffect(() => { void load() }, [load])

  const loadHistory = useCallback(async (account: OwnAccount) => {
    try {
      setHistory((await apiClient.get<Reconciliation[]>(`/api/accounts/${account.id}/reconciliations`)).data)
    } catch (err) {
      message.error(apiError(err, 'Failed to load reconciliations'))
    }
  }, [message])

  // What the tracked transactions say the balance was at the end of the chosen day
  useEffect(() => {
    if (!reconciling) return
    let cancelled = false
    apiClient.get<{ balance: number }>(`/api/accounts/${reconciling.id}/balance`, { params: { on: recDate.format('YYYY-MM-DD') } })
      .then((res) => { if (!cancelled) setTracked(res.data.balance) })
      .catch((err) => { if (!cancelled) message.error(apiError(err, 'Failed to load balance')) })
    return () => { cancelled = true }
  }, [reconciling, recDate, message])

  function openReconcile(account: OwnAccount) {
    setRecDate(dayjs())
    setRecBalance(null)
    setTracked(null)
    setHistory([])
    setReconciling(account)
    void loadHistory(account)
  }

  async function reconcile() {
    if (!reconciling || recBalance === null) return
    setSaving(true)
    try {
      const res = await apiClient.post<{ difference: number }>(`/api/accounts/${reconciling.id}/reconcile`, { balance: recBalance, date: recDate.format('YYYY-MM-DD') })
      message.success(`Balance recorded, difference ${fmt(res.data.difference)}`)
      setRecBalance(null)
      await Promise.all([loadHistory(reconciling), load()])
    } catch (err) {
      message.error(apiError(err, 'Failed to record balance'))
    } finally {
      setSaving(false)
    }
  }

  async function deleteReconciliation(account: OwnAccount, id: string) {
    try {
      await apiClient.delete(`/api/accounts/${account.id}/reconciliations/${id}`)
      await Promise.all([loadHistory(account), load()])
    } catch (err) {
      message.error(apiError(err, 'Failed to delete reconciliation'))
    }
  }

  useEffect(() => {
    setEmail('')
    if (sharing) void loadCoOwners(sharing)
  }, [sharing, loadCoOwners])

  async function createAccount() {
    const values = await createForm.validateFields()
    setCreating(true)
    try {
      const body = { name: values.name.trim(), initialBalance: values.initialBalance ?? 0, bank: (editing?.type ?? values.type) === 'BANK' ? values.bank ?? null : null }
      if (editing) await apiClient.patch(`/api/accounts/${editing.id}`, body)
      else await apiClient.post('/api/accounts', { ...body, type: values.type })
      setCreateOpen(false)
      setEditing(null)
      message.success(editing ? 'Account updated' : 'Account created')
      await load()
    } catch (err) {
      message.error(apiError(err, editing ? 'Failed to update account' : 'Failed to create account'))
    } finally {
      setCreating(false)
    }
  }

  function openEdit(account: OwnAccount) {
    createForm.setFieldsValue({ name: account.name, type: account.type, bank: account.bank ?? undefined, initialBalance: Number(account.initialBalance ?? 0) })
    setEditing(account)
  }

  async function addCoOwner() {
    if (!sharing) return
    try {
      await apiClient.post(`/api/accounts/${sharing.id}/co-owners`, { email })
      setEmail('')
      await loadCoOwners(sharing)
    } catch (err) {
      message.error(apiError(err, 'Failed to add co-owner'))
    }
  }

  async function removeCoOwner(account: OwnAccount, userId: string) {
    try {
      await apiClient.delete(`/api/accounts/${account.id}/co-owners/${userId}`)
      if (account.isOwner) await loadCoOwners(account)
      else { setSharing(null); await load() }
    } catch (err) {
      message.error(apiError(err, 'Failed to remove co-owner'))
    }
  }

  const columns: ColumnsType<OwnAccount> = [
    { title: 'Name', dataIndex: 'name', sorter: (a, b) => a.name.localeCompare(b.name) },
    { title: 'Type', dataIndex: 'type', width: 140 },
    {
      title: 'Bank', width: 220,
      render: (_, a) => { const bank = bankByCode(a.bank); return bank ? <BankLabel bank={bank} /> : null },
    },
    { title: 'Access', width: 140, render: (_, a) => <Tag color={a.isOwner ? 'blue' : 'purple'}>{a.isOwner ? 'Owner' : 'Co-owner'}</Tag> },
    {
      title: 'Balance', width: 170, align: 'right',
      render: (_, a) => a.balance === undefined ? null : (
        <div style={{ lineHeight: 1.3 }}>
          <Text strong style={{ color: a.balance < 0 ? '#cf1322' : undefined }}>{fmt(a.balance)}</Text>
          {a.lastReconciledOn && <div><Text type="secondary" style={{ fontSize: 11 }}>reconciled {dayjs(a.lastReconciledOn.slice(0, 10)).format('D MMM YYYY')}</Text></div>}
        </div>
      ),
    },
    {
      title: '', width: 130,
      render: (_, a) => (a.isOwner
        ? (
          <Space size={0}>
            <Button size="small" type="text" icon={<AuditOutlined />} title="Reconcile balance" onClick={() => openReconcile(a)} />
            <Button size="small" type="text" icon={<EditOutlined />} title="Edit" onClick={() => openEdit(a)} />
            <Button size="small" type="text" icon={<TeamOutlined />} title="Co-owners" onClick={() => setSharing(a)} />
          </Space>
        )
        : (
          <Space size={0}>
            <Button size="small" type="text" icon={<AuditOutlined />} title="Reconcile balance" onClick={() => openReconcile(a)} />
            <Popconfirm title="Stop co-owning this account?" okText="Leave" onConfirm={() => void removeCoOwnerSelf(a)}>
              <Button size="small" type="text" danger icon={<DeleteOutlined />} title="Leave" />
            </Popconfirm>
          </Space>
        )),
    },
  ]

  async function removeCoOwnerSelf(account: OwnAccount) {
    try {
      const me = await apiClient.get<{ id: string }>('/api/users/me')
      await removeCoOwner(account, me.data.id)
    } catch (err) {
      message.error(apiError(err, 'Failed to leave account'))
    }
  }

  return (
    <Space orientation="vertical" size="large" style={{ width: '100%' }}>
      <Title level={3} style={{ margin: 0 }}>Accounts</Title>
      <Paragraph type="secondary" style={{ margin: 0 }}>
        Co-owners see and manage the transactions and bank tickets of an account. Partner accounts cannot be shared.
      </Paragraph>
      <div>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => { createForm.resetFields(); setCreateOpen(true) }}>Add account</Button>
      </div>

      <Table rowKey="id" size="small" loading={loading} dataSource={accounts} columns={columns} pagination={{ pageSize: 30, hideOnSinglePage: true }} />

      <Modal
        open={createOpen || editing !== null} title={editing ? 'Edit account' : 'Add account'} okText={editing ? 'Save' : 'Create'} confirmLoading={creating}
        onOk={() => void createAccount()} onCancel={() => { setCreateOpen(false); setEditing(null) }} destroyOnHidden forceRender
      >
        <Form form={createForm} layout="vertical" style={{ marginTop: 12 }} initialValues={{ type: 'BANK', initialBalance: 0 }}>
          <Form.Item name="name" label="Name" rules={[{ required: true, whitespace: true, message: 'Name must not be empty' }]}>
            <Input autoFocus maxLength={100} />
          </Form.Item>
          <Form.Item name="type" label="Type" rules={[{ required: true }]}>
            <Select disabled={editing !== null} options={ASSET_TYPES.map((t) => ({ value: t, label: t.charAt(0) + t.slice(1).toLowerCase() }))} />
          </Form.Item>
          {newType === 'BANK' && (
            <Form.Item name="bank" label="Bank (optional)">
              <Select
                allowClear showSearch optionFilterProp="searchLabel" placeholder="Choose a bank"
                options={BANKS.map((b) => ({ value: b.code, searchLabel: b.label, label: <BankLabel bank={b} /> }))}
              />
            </Form.Item>
          )}
          <Form.Item name="initialBalance" label="Initial balance" style={{ marginBottom: 0 }}>
            <InputNumber style={{ width: '100%' }} precision={2} suffix="€" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={reconciling !== null} title={reconciling ? `Reconcile "${reconciling.name}"` : ''} okText="Record balance" confirmLoading={saving} width={600}
        okButtonProps={{ disabled: recBalance === null }} onOk={() => void reconcile()} onCancel={() => setReconciling(null)} destroyOnHidden
      >
        <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
          <Paragraph type="secondary" style={{ margin: 0 }}>
            Enter the balance your bank shows at the end of a day. Earlier transactions are then covered by it; what they do not explain is the difference,
            which shrinks as you add the missing transactions. The initial balance stays unchanged.
          </Paragraph>
          <Space wrap>
            <DatePicker value={recDate} allowClear={false} onChange={(d) => { if (d) setRecDate(d) }} disabledDate={(d) => d.isAfter(dayjs(), 'day')} />
            <InputNumber value={recBalance} onChange={setRecBalance} precision={2} suffix="€" placeholder="Bank balance" style={{ width: 180 }} />
          </Space>
          <div>
            <Text type="secondary">Tracked balance: </Text><Text>{tracked === null ? '…' : fmt(tracked)}</Text>
            {tracked !== null && recBalance !== null && (
              <>
                <Text type="secondary"> · Difference: </Text>
                <Text strong style={{ color: diffColor(recBalance - tracked) }}>{fmt(recBalance - tracked)}</Text>
              </>
            )}
          </div>
          <Table<Reconciliation>
            size="small" rowKey="id" pagination={false} dataSource={history} locale={{ emptyText: 'No reconciliations yet' }}
            columns={[
              { title: 'Date', dataIndex: 'on', render: (v: string) => dayjs(v.slice(0, 10)).format('D MMM YYYY') },
              { title: 'Bank balance', dataIndex: 'observed', align: 'right', render: (v: number) => fmt(v) },
              { title: 'Difference', dataIndex: 'unexplained', align: 'right', render: (v: number) => <span style={{ color: diffColor(v) }}>{fmt(v)}</span> },
              {
                title: '', width: 40,
                render: (_, r) => (
                  <Popconfirm title="Delete this reconciliation?" okText="Delete" onConfirm={() => reconciling && void deleteReconciliation(reconciling, r.id)}>
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                  </Popconfirm>
                ),
              },
            ]}
          />
        </Space>
      </Modal>

      <Modal open={sharing !== null} title={sharing ? `Co-owners of "${sharing.name}"` : ''} footer={null} onCancel={() => setSharing(null)} destroyOnHidden>
        <Table<CoOwner>
          size="small" rowKey="userId" pagination={false} dataSource={coOwners} locale={{ emptyText: 'Not shared with anyone' }}
          columns={[
            { title: 'User', render: (_, c) => (c.name ? `${c.name} (${c.email})` : c.email) },
            {
              title: '', width: 40,
              render: (_, c) => (
                <Popconfirm title="Remove this co-owner?" okText="Remove" onConfirm={() => sharing && void removeCoOwner(sharing, c.userId)}>
                  <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              ),
            },
          ]}
        />
        <Space.Compact style={{ width: '100%', marginTop: 16 }}>
          <Input placeholder="Email of a registered user" value={email} onChange={(e) => setEmail(e.target.value)} onPressEnter={() => void addCoOwner()} />
          <Button type="primary" disabled={!email.trim()} onClick={() => void addCoOwner()}>Add</Button>
        </Space.Compact>
      </Modal>
    </Space>
  )
}
