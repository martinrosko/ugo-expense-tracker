import { useEffect, useState, useMemo, useCallback } from 'react'
import {
  Typography,
  Space,
  Checkbox,
  Radio,
  Row,
  Col,
  DatePicker,
  Spin,
  Alert,
  Empty,
  Switch,
} from 'antd'
import dayjs, { type Dayjs } from 'dayjs'
import isoWeek from 'dayjs/plugin/isoWeek'
import apiClient from '../api/apiClient'
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RTooltip,
  Legend,
  ReferenceLine,
  ReferenceDot,
} from 'recharts'
import { computePlannedOn } from '../features/helpers'
import { budgetRemaining, type BudgetWithTx } from '../features/planStats'

dayjs.extend(isoWeek)

const { Title, Text } = Typography
const { RangePicker } = DatePicker

// ─── Types ───────────────────────────────────────────────────────────────────

type FullAccount = { id: string; name: string; type: string; initialBalance: string | null, isDefault: boolean }

type PlanRef = { id: string; name: string; startDate: string | null; endDate: string | null; statusCode: number }

type Tx = {
  id: string
  amount: string | null
  /** Of planned transactions the amount comes from here (or their template) */
  plannedAmount: string | null
  executedOn: string | null
  plannedOn: string | null
  dueDateConfig: string | null
  fromAccount?: { id: string; name: string; type: string } | null
  toAccount?: { id: string; name: string; type: string } | null
  budget?: { id: string; name: string; plan: PlanRef } | null
  plan?: PlanRef | null
}

type ChartGroup = 'day' | 'week' | 'month'
type ProjectedBudget = BudgetWithTx & {
  defaultAccountId: string | null
  plan?: { startDate: string | null; endDate: string | null; statusCode: number }
}
type DisplayRange = '6m' | '1y' | '2y' | 'all' | 'custom'
type FutureHorizon = '1m' | '3m' | '6m' | '1y' | '2y'

const FUTURE_HORIZON_MONTHS: Record<FutureHorizon, number> = { '1m': 1, '3m': 3, '6m': 6, '1y': 12, '2y': 24 }

// ─── Constants ───────────────────────────────────────────────────────────────

const ASSET_ACCOUNT_TYPES = ['CASH', 'BANK', 'INVESTMENT']
const LINE_COLORS = ['#1677ff', '#389e0d', '#d46b08', '#531dab', '#08979c', '#c41d7f', '#7cb305', '#faad14']
const TOTAL_COLOR = '#222'

// ─── Helpers ─────────────────────────────────────────────────────────────────

function toLocalDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function fmt(v: number): string {
  return (v < 0 ? '-' : '') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €'
}

function bucketKeyFn(date: string | Date, g: ChartGroup): string {
  const d = dayjs(date)
  if (g === 'day') return d.format('YYYY-MM-DD')
  if (g === 'week') return `${d.isoWeekYear()}-W${String(d.isoWeek()).padStart(2, '0')}`
  return d.format('YYYY-MM')
}

function bucketLabelFn(key: string, g: ChartGroup): string {
  if (g === 'day') return dayjs(key).format('D MMM')
  if (g === 'week') {
    const [yr, w] = key.split('-W').map(Number)
    return `W${w} '${String(yr).slice(2)}`
  }
  return dayjs(`${key}-01`).format('MMM YYYY')
}

function getDisplayBuckets(
  range: DisplayRange,
  customRange: [Dayjs, Dayjs] | null,
  g: ChartGroup,
  futureMonths: number,
): { fromBucket: string | null; toBucket: string } {
  const horizonBucket = bucketKeyFn(
    dayjs().add(futureMonths, 'month').format('YYYY-MM-DD'),
    g,
  )
  if (range === 'custom' && customRange) {
    return {
      fromBucket: bucketKeyFn(customRange[0].format('YYYY-MM-DD'), g),
      toBucket: bucketKeyFn(customRange[1].format('YYYY-MM-DD'), g),
    }
  }
  if (range === 'all') return { fromBucket: null, toBucket: horizonBucket }
  const pastMonths = range === '6m' ? 6 : range === '1y' ? 12 : 24
  const from = dayjs().subtract(pastMonths, 'month')
  return {
    fromBucket: bucketKeyFn(from.format('YYYY-MM-DD'), g),
    toBucket: horizonBucket,
  }
}

// ─── Chart data builder ───────────────────────────────────────────────────────

type LineDescriptor = { key: string; label: string; color: string; dashed: boolean }
type Marker = { label: string; color: string; y: number }

/** Last millisecond of the bucket, in local time */
function bucketEndMs(key: string, g: ChartGroup): number {
  if (g === 'day') return dayjs(key).endOf('day').valueOf()
  if (g === 'week') {
    const [yr, w] = key.split('-W').map(Number)
    // Week 1 is the one containing 4 January
    return dayjs(`${yr}-01-04`).isoWeekday(1).add(w - 1, 'week').add(6, 'day').endOf('day').valueOf()
  }
  return dayjs(`${key}-01`).endOf('month').valueOf()
}

function buildChartData(
  accountData: Array<{ account: FullAccount; txs: Tx[]; checkpoints: Tx[] }>,
  groupBy: ChartGroup,
  showTotal: boolean,
  fromBucket: string | null,
  toBucket: string,
  horizonDateStr: string,
  budgets: ProjectedBudget[],
): { data: Record<string, unknown>[]; todayLabel: string; lines: LineDescriptor[]; markers: Marker[] } {
  if (accountData.length === 0) return { data: [], todayLabel: '', lines: [], markers: [] }

  const today = toLocalDateStr(new Date())
  const todayBucket = bucketKeyFn(today, groupBy)

  // Collect all bucket keys from transactions + fill the full future horizon so the
  // projected line is continuous even when there are no planned transactions
  const allBucketKeys = new Set<string>([todayBucket])

  // Fill every bucket from today → horizonDateStr so projected line is unbroken
  const horizonDay = dayjs(horizonDateStr)
  let cur = dayjs(today)
  while (!cur.isAfter(horizonDay)) {
    allBucketKeys.add(bucketKeyFn(cur.format('YYYY-MM-DD'), groupBy))
    cur = groupBy === 'day' ? cur.add(1, 'day') : groupBy === 'week' ? cur.add(1, 'week') : cur.add(1, 'month')
  }

  const accountSeries = accountData.map(({ account, txs, checkpoints }) => {
    const initBal = parseFloat(account.initialBalance ?? '0') || 0
    const execDeltas = new Map<string, number>()
    const planDeltas = new Map<string, number>()
    const moves: { on: number; delta: number }[] = []
    // A reconciliation is the bank balance at the end of its day (stored as UTC end of day); it replaces everything tracked up to then
    const cps = checkpoints
      .filter((c) => c.executedOn)
      .map((c) => {
        const day = c.executedOn!.slice(0, 10)
        return { on: Date.parse(c.executedOn!), day, dayEnd: dayjs(day).endOf('day').valueOf(), observed: parseFloat(c.amount ?? '0') || 0, bucket: bucketKeyFn(day, groupBy) }
      })
      .sort((a, b) => a.on - b.on)
    for (const c of cps) allBucketKeys.add(c.bucket)
    for (const tx of txs) {
      const amt = parseFloat((tx.executedOn ? tx.amount : tx.plannedAmount) ?? '0') || 0
      // Determine signed delta relative to this account
      const signed =
        tx.toAccount?.id === account.id ? Math.abs(amt) :    // inflow  → +
        tx.fromAccount?.id === account.id ? -Math.abs(amt) : // outflow → -
        0

      if (tx.executedOn) {
        const k = bucketKeyFn(tx.executedOn, groupBy)
        allBucketKeys.add(k)
        execDeltas.set(k, (execDeltas.get(k) ?? 0) + signed)
        moves.push({ on: Date.parse(tx.executedOn), delta: signed })
      } else {
        const plan = tx.plan ?? tx.budget?.plan
        // Rows of plan templates, drafts and cancelled plans are not expected to happen
        if (!plan?.startDate || (plan.statusCode !== 1 && plan.statusCode !== 2 && plan.statusCode !== 3)) continue
        const due = computePlannedOn(tx.dueDateConfig, plan.startDate) ?? (tx.plannedOn ? new Date(tx.plannedOn) : null)
        if (!due || isNaN(due.getTime())) continue
        // A pending one of an active plan whose day has passed is still expected, so it lands today
        const overdue = bucketKeyFn(due, 'day') < today
        if (overdue && plan.statusCode !== 1) continue
        const k = overdue ? todayBucket : bucketKeyFn(due, groupBy)
        allBucketKeys.add(k)
        planDeltas.set(k, (planDeltas.get(k) ?? 0) + signed)
      }
    }
    // What is left of the envelopes of budgets that use this account, spread evenly over the days left in their plan
    for (const b of budgets) {
      const plan = b.plan
      if (b.defaultAccountId !== account.id || !plan?.startDate || !plan.endDate) continue
      const remaining = budgetRemaining(b, plan.statusCode === 3)
      if (remaining === 0) continue
      const planStart = dayjs(plan.startDate.slice(0, 10))
      const from = planStart.isAfter(dayjs(today)) ? planStart : dayjs(today)
      const days = dayjs(plan.endDate.slice(0, 10)).diff(from, 'day') + 1
      for (let i = 0; i < days; i++) {
        const k = bucketKeyFn(from.add(i, 'day').toDate(), groupBy)
        allBucketKeys.add(k)
        planDeltas.set(k, (planDeltas.get(k) ?? 0) + remaining / days)
      }
    }
    return { account, initBal, execDeltas, planDeltas, moves, cps }
  })

  const sortedKeys = [...allBucketKeys].sort()

  // Balance at the end of a bucket: the latest reconciliation at or before it, then the movements after that
  const balanceAt = (s: (typeof accountSeries)[number], cutoff: number) => {
    const base = s.cps.filter((c) => c.dayEnd <= cutoff).at(-1)
    let balance = base ? base.observed : s.initBal
    for (const m of s.moves) if ((!base || m.on > base.on) && m.on <= cutoff) balance += m.delta
    return balance
  }

  // Running cumulative balances
  const actualCumul = accountSeries.map((s) => s.initBal)
  let projCumul: number[] | null = null

  const data: Record<string, unknown>[] = []
  const markers: Marker[] = []
  // The projected line starts here, so it leaves the actual line instead of beginning with a gap
  const projectionStart = sortedKeys.filter((k) => k < todayBucket).at(-1)

  for (const key of sortedKeys) {
    // 1. Actual balances (executed txs and reconciliations, past only)
    if (key <= todayBucket) {
      const cutoff = bucketEndMs(key, groupBy)
      accountSeries.forEach((s, i) => {
        actualCumul[i] = balanceAt(s, cutoff)
      })
    }

    // 2. At today: snapshot actual balance as the starting point for projection
    if (key === todayBucket) {
      projCumul = actualCumul.slice()
    }

    // 3. Update projected cumulatives (planned txs, future only)
    if (key >= todayBucket && projCumul) {
      accountSeries.forEach(({ planDeltas }, i) => {
        projCumul![i] += planDeltas.get(key) ?? 0
      })
    }

    // Skip points outside the display range (but still computed cumulatives above)
    if (fromBucket && key < fromBucket) continue
    if (toBucket && key > toBucket) continue

    const label = bucketLabelFn(key, groupBy)
    const point: Record<string, unknown> = { key, label }

    let totalActual = 0
    let totalProjected = 0

    accountSeries.forEach(({ account }, i) => {
      if (key <= todayBucket) {
        point[`${account.id}_a`] = Math.round(actualCumul[i] * 100) / 100
        totalActual += actualCumul[i]
      }
      if (key >= todayBucket && projCumul) {
        point[`${account.id}_p`] = Math.round(projCumul[i] * 100) / 100
        totalProjected += projCumul[i]
      } else if (key === projectionStart) {
        point[`${account.id}_p`] = Math.round(actualCumul[i] * 100) / 100
        totalProjected += actualCumul[i]
      }
    })

    if (showTotal && accountData.length > 1) {
      if (key <= todayBucket) point['__total_a'] = Math.round(totalActual * 100) / 100
      if ((key >= todayBucket && projCumul) || key === projectionStart) point['__total_p'] = Math.round(totalProjected * 100) / 100
    }

    accountSeries.forEach(({ account, cps }, i) => {
      if (cps.some((c) => c.bucket === key)) {
        markers.push({ label, color: LINE_COLORS[i % LINE_COLORS.length], y: point[`${account.id}_a`] as number })
      }
    })

    data.push(point)
  }

  // Build line descriptors for the chart
  const lines: LineDescriptor[] = []
  accountSeries.forEach(({ account }, i) => {
    const color = LINE_COLORS[i % LINE_COLORS.length]
    lines.push({ key: `${account.id}_a`, label: account.name, color, dashed: false })
    lines.push({ key: `${account.id}_p`, label: `${account.name} (projected)`, color, dashed: true })
  })
  if (showTotal && accountData.length > 1) {
    lines.push({ key: '__total_a', label: 'Total', color: TOTAL_COLOR, dashed: false })
    lines.push({ key: '__total_p', label: 'Total (projected)', color: TOTAL_COLOR, dashed: true })
  }

  return { data, todayLabel: bucketLabelFn(todayBucket, groupBy), lines, markers }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function AccountBalancePage() {
  const [accounts, setAccounts] = useState<FullAccount[]>([])
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [txsByAccount, setTxsByAccount] = useState<Map<string, Tx[]>>(new Map())
  const [checkpointsByAccount, setCheckpointsByAccount] = useState<Map<string, Tx[]>>(new Map())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [groupBy, setGroupBy] = useState<ChartGroup>('month')
  const [displayRange, setDisplayRange] = useState<DisplayRange>('1y')
  const [customRange, setCustomRange] = useState<[Dayjs, Dayjs] | null>(null)
  const [futureHorizon, setFutureHorizon] = useState<FutureHorizon>('6m')
  const [showTotal, setShowTotal] = useState(true)
  const [budgets, setBudgets] = useState<ProjectedBudget[]>([])

  // Budgets of running and scheduled plans; those with a default account feed the projection
  useEffect(() => {
    apiClient.get<ProjectedBudget[]>('/api/budgets', { params: { active: 'true' } }).then((r) => setBudgets(r.data)).catch(() => {})
  }, [])

  // Fetch accounts once, pre-select all asset accounts
  useEffect(() => {
    apiClient.get<FullAccount[]>('/api/accounts').then((r) => {
      const assetAccounts = r.data.filter((a) => ASSET_ACCOUNT_TYPES.includes(a.type));
      setAccounts(assetAccounts);
      setSelectedIds(assetAccounts.filter(a => a.isDefault).map((a) => a.id));
    }).catch(() => {})
  }, [])

  // Fetch all transactions for each selected account (no date filter — needed for accurate running balance)
  const fetchTxs = useCallback(async () => {
    if (selectedIds.length === 0) { setTxsByAccount(new Map()); setCheckpointsByAccount(new Map()); return }
    setLoading(true)
    setError(null)
    try {
      const results = await Promise.all(
        selectedIds.map(async (id) => {
          const [txs, checkpoints] = await Promise.all([
            apiClient.get<Tx[]>('/api/transactions', { params: { accountId: id, isTemplate: 'false' } }),
            apiClient.get<Tx[]>('/api/transactions', { params: { accountId: id, type: 'BALANCE' } }),
          ])
          return { id, txs: txs.data, checkpoints: checkpoints.data }
        })
      )
      setTxsByAccount(new Map(results.map((r) => [r.id, r.txs])))
      setCheckpointsByAccount(new Map(results.map((r) => [r.id, r.checkpoints])))
    } catch (err: unknown) {
      const e = err as { response?: { data?: { message?: string } }; message?: string }
      setError(e?.response?.data?.message ?? e?.message ?? 'Failed to load')
    } finally {
      setLoading(false)
    }
  }, [selectedIds])

  useEffect(() => { fetchTxs() }, [fetchTxs])

  const accountData = useMemo(() =>
    selectedIds
      .map((id) => {
        const account = accounts.find((a) => a.id === id)
        if (!account) return null
        return { account, txs: txsByAccount.get(id) ?? [], checkpoints: checkpointsByAccount.get(id) ?? [] }
      })
      .filter(Boolean) as Array<{ account: FullAccount; txs: Tx[]; checkpoints: Tx[] }>,
    [selectedIds, accounts, txsByAccount, checkpointsByAccount]
  )

  const { fromBucket, toBucket } = useMemo(
    () => getDisplayBuckets(displayRange, customRange, groupBy, FUTURE_HORIZON_MONTHS[futureHorizon]),
    [displayRange, customRange, groupBy, futureHorizon]
  )

  // Horizon date string (YYYY-MM-DD) — used to fill future buckets in the chart
  const horizonDateStr = useMemo(() => {
    if (displayRange === 'custom' && customRange)
      return customRange[1].format('YYYY-MM-DD')
    return dayjs().add(FUTURE_HORIZON_MONTHS[futureHorizon], 'month').format('YYYY-MM-DD')
  }, [displayRange, customRange, futureHorizon])

  const { data, todayLabel, lines, markers } = useMemo(
    () => buildChartData(accountData, groupBy, showTotal, fromBucket, toBucket, horizonDateStr, budgets),
    [accountData, groupBy, showTotal, fromBucket, toBucket, horizonDateStr, budgets]
  )

  return (
    <Space direction="vertical" style={{ width: '100%' }} size="middle">
      <Title level={4} style={{ margin: 0 }}>Account Balance</Title>

      {/* Account checkboxes */}
      {accounts.length > 0 && (
        <Checkbox.Group
          value={selectedIds}
          onChange={(v) => setSelectedIds(v as string[])}
          options={accounts.map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }))}
        />
      )}

      {/* Controls */}
      <Row align="middle" gutter={[16, 8]}>
        <Col>
          <Space size={4} direction="vertical" style={{ gap: 2 }}>
            <Text type="secondary" style={{ fontSize: 11 }}>Past</Text>
            <Radio.Group
              value={displayRange}
              onChange={(e) => setDisplayRange(e.target.value as DisplayRange)}
              optionType="button"
              buttonStyle="solid"
            >
              <Radio.Button value="6m">6 M</Radio.Button>
              <Radio.Button value="1y">1 Y</Radio.Button>
              <Radio.Button value="2y">2 Y</Radio.Button>
              <Radio.Button value="all">All</Radio.Button>
              <Radio.Button value="custom">Custom</Radio.Button>
            </Radio.Group>
          </Space>
        </Col>
        <Col>
          <Space size={4} direction="vertical" style={{ gap: 2 }}>
            <Text type="secondary" style={{ fontSize: 11 }}>Future projection</Text>
            <Radio.Group
              value={futureHorizon}
              onChange={(e) => setFutureHorizon(e.target.value as FutureHorizon)}
              optionType="button"
              buttonStyle="solid"
            >
              <Radio.Button value="1m">1 M</Radio.Button>
              <Radio.Button value="3m">3 M</Radio.Button>
              <Radio.Button value="6m">6 M</Radio.Button>
              <Radio.Button value="1y">1 Y</Radio.Button>
              <Radio.Button value="2y">2 Y</Radio.Button>
            </Radio.Group>
          </Space>
        </Col>
        {displayRange === 'custom' && (
          <Col>
            <RangePicker
              value={customRange}
              onChange={(v) => setCustomRange(v && v[0] && v[1] ? [v[0], v[1]] : null)}
              format="D MMM YYYY"
            />
          </Col>
        )}
        <Col>
          <Radio.Group
            value={groupBy}
            onChange={(e) => setGroupBy(e.target.value as ChartGroup)}
            optionType="button"
            size="small"
          >
            <Radio.Button value="day">Day</Radio.Button>
            <Radio.Button value="week">Week</Radio.Button>
            <Radio.Button value="month">Month</Radio.Button>
          </Radio.Group>
        </Col>
        <Col>
          <Space size={6}>
            <Switch size="small" checked={showTotal} onChange={setShowTotal} />
            <Text type="secondary" style={{ fontSize: 12 }}>Show total</Text>
          </Space>
        </Col>
      </Row>

      {loading && <div style={{ textAlign: 'center', padding: 48 }}><Spin size="large" /></div>}
      {error && <Alert type="error" title={error} showIcon />}

      {!loading && !error && accounts.length === 0 && (
        <Empty description="No CASH, BANK or INVESTMENT accounts found" />
      )}

      {!loading && !error && data.length > 0 && (
        <>
          {/* Legend for actual vs projected */}
          <Row gutter={16}>
            <Col>
              <Space size={4}>
                <svg width="24" height="4"><line x1="0" y1="2" x2="24" y2="2" stroke="#888" strokeWidth="2" /></svg>
                <Text type="secondary" style={{ fontSize: 12 }}>Actual</Text>
              </Space>
            </Col>
            <Col>
              <Space size={4}>
                <svg width="24" height="4"><line x1="0" y1="2" x2="24" y2="2" stroke="#888" strokeWidth="1.5" strokeDasharray="5 3" /></svg>
                <Text type="secondary" style={{ fontSize: 12 }}>Projected to the end of the period (from scheduled plans)</Text>
              </Space>
            </Col>
            <Col>
              <Space size={4}>
                <svg width="12" height="12"><circle cx="6" cy="6" r="4.5" fill="#888" stroke="#fff" strokeWidth="1.5" /></svg>
                <Text type="secondary" style={{ fontSize: 12 }}>Reconciled with bank balance</Text>
              </Space>
            </Col>
          </Row>

          <ResponsiveContainer width="100%" height={420}>
            <LineChart data={data} margin={{ top: 5, right: 20, bottom: 5, left: 10 }}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} interval="preserveStartEnd" />
              <YAxis tick={{ fontSize: 11 }} />
              <RTooltip formatter={(v) => fmt(Number(v))} />
              <Legend />
              {/* Today divider */}
              <ReferenceLine
                x={todayLabel}
                stroke="#666"
                strokeDasharray="4 4"
                label={{ value: 'Today', position: 'insideTopRight', fontSize: 10, fill: '#666' }}
              />
              <ReferenceLine y={0} stroke="#ddd" />
              {markers.map((m, i) => (
                <ReferenceDot key={i} x={m.label} y={m.y} r={5} fill={m.color} stroke="#fff" strokeWidth={1.5} />
              ))}
              {lines.map(({ key, label, color, dashed }) => (
                <Line
                  key={key}
                  dataKey={key}
                  name={label}
                  stroke={color}
                  strokeWidth={dashed ? 1.5 : 2.5}
                  strokeDasharray={dashed ? '6 3' : undefined}
                  strokeOpacity={dashed ? 0.65 : 1}
                  dot={false}
                  connectNulls
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </>
      )}

      {!loading && !error && selectedIds.length > 0 && data.length === 0 && (
        <Empty description="No transaction data found for selected accounts in this period" />
      )}
    </Space>
  )
}
