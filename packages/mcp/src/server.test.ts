import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from './apiClient.js'
import { createServer } from './server.js'

function json(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function connect(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetchMock)
  const server = createServer(new ApiClient('http://backend', () => 'test-token'))
  const client = new Client({ name: 'test', version: '0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  return client
}

const text = (res: { content?: unknown }) => (res.content as { text: string }[])[0].text

afterEach(() => vi.unstubAllGlobals())

describe('tool catalog', () => {
  it('annotates deletes as destructive and reads as read-only', async () => {
    const client = await connect(vi.fn())
    const { tools } = await client.listTools()
    const byName = new Map(tools.map((t) => [t.name, t]))

    for (const name of ['delete_account', 'delete_tag', 'delete_plan', 'delete_budget', 'delete_transaction', 'complete_plan']) {
      expect(byName.get(name)?.annotations?.destructiveHint, name).toBe(true)
    }
    for (const name of ['list_plans', 'get_transaction', 'list_bank_tickets']) {
      expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true)
    }
    expect(byName.get('create_tag')?.annotations?.destructiveHint).toBe(false)
    expect(tools.some((t) => t.name.includes('import_bank'))).toBe(false)
  })
})

describe('tool calls', () => {
  it('forwards the token and query, trims the output', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, [{ id: 'a1', name: 'Cash', note: null, createdAt: 'x' }]))
    const client = await connect(fetchMock)

    const res = await client.callTool({ name: 'list_accounts', arguments: { type: 'CASH' } })

    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('http://backend/api/accounts?type=CASH')
    expect(init.headers.Authorization).toBe('Bearer test-token')
    expect(JSON.parse(text(res))).toEqual({ total: 1, returned: 1, items: [{ id: 'a1', name: 'Cash' }] })
  })

  it('turns backend errors into tool errors', async () => {
    const client = await connect(vi.fn().mockResolvedValue(json(409, { error: 'Plan has executed transactions' })))

    const res = await client.callTool({ name: 'delete_plan', arguments: { id: 'p1' } })

    expect(res.isError).toBe(true)
    expect(text(res)).toBe('Plan has executed transactions (HTTP 409)')
  })

  it('refuses to log into a plan that is not active', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, { id: 'p1', statusCode: 0, isTemplate: true }))
    const client = await connect(fetchMock)

    const res = await client.callTool({ name: 'log_transaction', arguments: { planId: 'p1', name: 'Coffee', amount: 3 } })

    expect(res.isError).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('logs into an active plan with the status the UI would set', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { id: 'p1', statusCode: 1, isTemplate: false }))
      .mockResolvedValueOnce(json(201, { id: 't1' }))
    const client = await connect(fetchMock)

    await client.callTool({ name: 'log_transaction', arguments: { planId: 'p1', name: 'Coffee', amount: 3, executedOn: '2026-11-25' } })

    const body = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(body).toMatchObject({ planId: 'p1', budgetId: null, executedOn: '2026-11-25', statusCode: 1, stateCode: 0, type: 'TRANSACTION' })
  })

  it('converts the due date to the backend bitmask format', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(201, { id: 't1' }))
    const client = await connect(fetchMock)

    await client.callTool({
      name: 'add_planned_transaction',
      arguments: { budgetId: 'b1', name: 'Rent', plannedAmount: 500, dueDate: { weekDay: 'WED', week: 2 } },
    })

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(JSON.parse(body.dueDateConfig)).toEqual({ week: 2, weekDay: 4 })
  })

  it('requires exactly one of planId and budgetId', async () => {
    const client = await connect(vi.fn())

    const res = await client.callTool({ name: 'add_planned_transaction', arguments: { name: 'x', plannedAmount: 1 } })

    expect(res.isError).toBe(true)
    expect(text(res)).toContain('exactly one')
  })
})

describe('execution figures', () => {
  const bank = { type: 'BANK' }
  const expense = { type: 'EXPENSE' }
  const tx = (over: object) => ({ type: 'TRANSACTION', amount: null, plannedAmount: null, executedOn: null, fromAccount: bank, toAccount: expense, ...over })
  const instance = (id: string, statusCode: number, startDate: string, budget: object) => ({
    id, name: 'Monthly', startDate, endDate: startDate, statusCode, isTemplate: false, templateId: 't1', budgets: [budget], transactions: [],
  })

  it('computes the figures of a template budget per instance, with only the relevant ones per status', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { id: 'b-t', name: 'Food', planId: 't1' }))
      .mockResolvedValueOnce(json(200, { id: 't1', name: 'Monthly', isTemplate: true, statusCode: 1, budgets: [], transactions: [] }))
      .mockResolvedValueOnce(json(200, [
        // Completed: 80 of the 100 envelope spent, nothing left to reserve
        instance('p1', 3, '2026-10-01', { id: 'b1', name: 'Food', templateId: 'b-t', amount: '100', statusCode: 3, transactions: [tx({ amount: '80', executedOn: '2026-10-05' })] }),
        // Active: 30 spent, 70 of the envelope still reserved
        instance('p2', 1, '2026-11-01', { id: 'b2', name: 'Food', templateId: 'b-t', amount: '100', statusCode: 1, transactions: [tx({ amount: '30', executedOn: '2026-11-05' })] }),
        // Not started yet
        instance('p3', 2, '2026-12-01', { id: 'b3', name: 'Food', templateId: 'b-t', amount: '100', statusCode: 1, transactions: [] }),
      ]))
    const client = await connect(fetchMock)

    const res = await client.callTool({ name: 'get_budget_execution', arguments: { budgetId: 'b-t', from: '2026-10-01', to: '2026-12-31' } })

    const [url] = fetchMock.mock.calls[2]
    expect(String(url)).toContain('/api/plans?detailed=true&templateId=t1&from=2026-10-01&to=2026-12-31')
    const out = JSON.parse(text(res))
    expect(out.instances.map((i: { planId: string }) => i.planId)).toEqual(['p3', 'p2', 'p1'])
    expect(out.instances[0]).toMatchObject({ status: 'planned', planned: -100 })
    expect(out.instances[0].actual).toBeUndefined()
    expect(out.instances[1]).toMatchObject({ status: 'active', planned: -100, actual: -30, reserved: -70, projected: -100, delta: 0 })
    expect(out.instances[2]).toMatchObject({ status: 'completed', planned: -100, actual: -80, delta: 20 })
    expect(out.instances[2].projected).toBeUndefined()
    expect(out.totals.net).toMatchObject({ planned: -300, actual: -110 })
  })

  it('refuses a half-open interval', async () => {
    const client = await connect(vi.fn())

    const res = await client.callTool({ name: 'get_plan_execution', arguments: { planId: 'p1', from: '2026-01-01' } })

    expect(res.isError).toBe(true)
  })
})
