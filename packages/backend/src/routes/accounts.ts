import { Router } from 'express'
import { AccountType } from '@prisma/client'
import db from '../db.js'
import type { AuthenticatedRequest } from '../middleware/auth.js'
import { sortByName } from '../services/sortNames.js'
import { accountAccessWhere, ASSET_TYPES } from '../services/access.js'
import { balanceOn, endOfDay, loadMovements, reconciliationSteps } from '../services/accountBalance.js'

export const accountsRouter = Router()

export const BANK_CODES = [
  'VUB', 'CSOB', 'TATRABANKA', 'SLSP', 'POSTOVA', 'PRIMA', 'OTP', 'UNICREDIT', 'MBANK', 'FIO', 'B365', 'REVOLUT', 'OTHER',
]

// Only bank accounts have a bank; an unknown code is rejected
const bankOf = (type: unknown, bank: unknown): { ok: true; value: string | null | undefined } | { ok: false } => {
  if (bank === undefined) return { ok: true, value: undefined }
  if (bank === null || bank === '') return { ok: true, value: null }
  return type === 'BANK' && typeof bank === 'string' && BANK_CODES.includes(bank) ? { ok: true, value: bank } : { ok: false }
}

// GET /api/accounts?type=PAYMENT_PARTNER&withTags=true&withBalance=true  (own and co-owned accounts)
accountsRouter.get('/', async (req: AuthenticatedRequest, res) => {
  const { type, withTags, withBalance } = req.query
  const userId = req.user!.sub
  const accountType = Object.values(AccountType).find((t) => t === type)
  const accounts = await db.account.findMany({
    where: { ...accountAccessWhere(userId), ...(accountType ? { type: accountType } : {}) },
    ...(withTags === 'true' ? { include: { tags: { where: { tag: { ownerId: userId } }, include: { tag: true } } } } : {}),
  })
  const balances = new Map<string, { balance: number; lastReconciledOn: Date | null }>()
  if (withBalance === 'true') {
    for (const a of accounts.filter((a) => ASSET_TYPES.includes(a.type))) {
      const movements = await loadMovements(db, a.id)
      if (!movements) continue
      const latest = movements.checkpoints.map((c) => c.on).sort((x, y) => y.getTime() - x.getTime())[0] ?? null
      balances.set(a.id, { balance: balanceOn(movements), lastReconciledOn: latest })
    }
  }
  res.json(sortByName(accounts.map((a) => ({ ...a, isOwner: a.ownerId === userId, ...balances.get(a.id) }))))
})

// GET /api/accounts/:id
accountsRouter.get('/:id', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  const account = await db.account.findFirst({
    where: { id, ...accountAccessWhere(req.user!.sub) },
  })
  if (!account) { res.status(404).json({ error: 'Not found' }); return }
  res.json({ ...account, isOwner: account.ownerId === req.user!.sub })
})

// POST /api/accounts
accountsRouter.post('/', async (req: AuthenticatedRequest, res) => {
  const { id, name, type, initialBalance, isDefault, bank } = req.body
  const checked = bankOf(type, bank)
  if (!checked.ok) { res.status(400).json({ error: 'Unknown bank' }); return }
  const account = await db.account.create({
    data: { ...(id ? { id } : {}), name, type, initialBalance, isDefault, bank: checked.value, ownerId: req.user!.sub },
  })
  res.status(201).json(account)
})

// PATCH /api/accounts/:id
accountsRouter.patch('/:id', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  const existing = await db.account.findFirst({
    where: { id, ownerId: req.user!.sub },
  })
  if (!existing) { res.status(404).json({ error: 'Not found' }); return }
  const { name, type, initialBalance, isDefault, bank } = req.body
  const checked = bankOf(type ?? existing.type, bank)
  if (!checked.ok) { res.status(400).json({ error: 'Unknown bank' }); return }
  if (type === AccountType.PAYMENT_PARTNER && (await db.accountCoOwner.count({ where: { accountId: id } })) > 0) {
    res.status(409).json({ error: 'Remove the co-owners before making this a payment partner' }); return
  }
  const account = await db.account.update({
    where: { id },
    data: { name, type, initialBalance, isDefault, bank: checked.value },
  })
  res.json(account)
})

// DELETE /api/accounts/:id
accountsRouter.delete('/:id', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  const existing = await db.account.findFirst({
    where: { id, ownerId: req.user!.sub },
  })
  if (!existing) { res.status(404).json({ error: 'Not found' }); return }
  await db.account.delete({ where: { id } })
  res.status(204).end()
})

// ─── Balance & reconciliation ─────────────────────────────────────────────────

const DAY = /^\d{4}-\d{2}-\d{2}$/
const validDay = (v: unknown): v is string => typeof v === 'string' && DAY.test(v) && !isNaN(new Date(v).getTime())

// Owners and co-owners reconcile their asset accounts
const assetAccountOf = (id: string, userId: string) =>
  db.account.findFirst({ where: { id, type: { in: ASSET_TYPES as AccountType[] }, ...accountAccessWhere(userId) }, select: { id: true } })

// GET /api/accounts/:id/balance?on=YYYY-MM-DD  (balance at the end of that day, today by default)
// A reconciliation of that same day is ignored, so the result is what a new one would be compared with.
accountsRouter.get('/:id/balance', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  if (!(await assetAccountOf(id, req.user!.sub))) { res.status(404).json({ error: 'Not found' }); return }
  const on = req.query.on
  if (on !== undefined && !validDay(on)) { res.status(400).json({ error: 'Invalid date' }); return }
  const movements = (await loadMovements(db, id))!
  const cutoff = on ? endOfDay(on) : undefined
  const checkpoints = cutoff ? movements.checkpoints.filter((c) => c.on < cutoff) : movements.checkpoints
  res.json({ balance: balanceOn({ ...movements, checkpoints }, cutoff), on: on ?? null })
})

// GET /api/accounts/:id/reconciliations  (newest first, with the difference the tracked transactions leave unexplained)
accountsRouter.get('/:id/reconciliations', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  if (!(await assetAccountOf(id, req.user!.sub))) { res.status(404).json({ error: 'Not found' }); return }
  const steps = reconciliationSteps((await loadMovements(db, id))!)
  res.json(steps.map((s) => ({ id: s.id, on: s.on, observed: s.observed, unexplained: s.unexplained })).reverse())
})

// POST /api/accounts/:id/reconcile  body: { balance: number, date: 'YYYY-MM-DD' }
// Records the bank's balance at the end of that day; a second one for the same day replaces the first.
accountsRouter.post('/:id/reconcile', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  const userId = req.user!.sub
  if (!(await assetAccountOf(id, userId))) { res.status(404).json({ error: 'Not found' }); return }
  const { balance, date } = req.body ?? {}
  if (typeof balance !== 'number' || !Number.isFinite(balance)) { res.status(400).json({ error: 'A balance is required' }); return }
  if (!validDay(date)) { res.status(400).json({ error: 'A date is required' }); return }
  // A day of slack covers time zones ahead of UTC
  if (new Date(date).getTime() > Date.now() + 86400000) { res.status(400).json({ error: 'The date cannot be in the future' }); return }

  const on = endOfDay(date)
  const existing = await db.transaction.findFirst({ where: { type: 'BALANCE', toAccountId: id, executedOn: on }, select: { id: true } })
  const data = { amount: balance.toFixed(4), executedOn: on }
  const saved = existing
    ? await db.transaction.update({ where: { id: existing.id }, data })
    : await db.transaction.create({ data: { ...data, type: 'BALANCE', name: 'Balance reconciliation', toAccountId: id, createdById: userId } })
  const step = reconciliationSteps((await loadMovements(db, id))!).find((s) => s.id === saved.id)
  res.status(existing ? 200 : 201).json({ id: saved.id, difference: step?.unexplained ?? 0 })
})

// DELETE /api/accounts/:id/reconciliations/:txId
accountsRouter.delete('/:id/reconciliations/:txId', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  if (!(await assetAccountOf(id, req.user!.sub))) { res.status(404).json({ error: 'Not found' }); return }
  const { count } = await db.transaction.deleteMany({ where: { id: String(req.params.txId), type: 'BALANCE', toAccountId: id } })
  if (count === 0) { res.status(404).json({ error: 'Not found' }); return }
  res.status(204).end()
})

// ─── Co-owners ────────────────────────────────────────────────────────────────

// GET /api/accounts/:id/co-owners  (owner only)
accountsRouter.get('/:id/co-owners', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  if (!(await db.account.findFirst({ where: { id, ownerId: req.user!.sub }, select: { id: true } }))) { res.status(404).json({ error: 'Not found' }); return }
  const rows = await db.accountCoOwner.findMany({ where: { accountId: id }, include: { user: { select: { email: true, name: true } } }, orderBy: { createdAt: 'asc' } })
  res.json(rows.map((r) => ({ userId: r.userId, email: r.user.email, name: r.user.name })))
})

// POST /api/accounts/:id/co-owners  body: { email }  (owner only; not for payment partners)
accountsRouter.post('/:id/co-owners', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  const account = await db.account.findFirst({ where: { id, ownerId: req.user!.sub }, select: { id: true, type: true } })
  if (!account) { res.status(404).json({ error: 'Not found' }); return }
  if (!ASSET_TYPES.includes(account.type)) { res.status(400).json({ error: 'Payment partners cannot be shared' }); return }
  const email = req.body?.email
  const user = typeof email === 'string' && email.trim()
    ? await db.user.findFirst({ where: { email: { equals: email.trim(), mode: 'insensitive' } } })
    : null
  if (!user) { res.status(404).json({ error: 'No user with this email. They must sign in once first.' }); return }
  if (user.id === req.user!.sub) { res.status(409).json({ error: 'You already own this account' }); return }
  await db.accountCoOwner.upsert({
    where: { accountId_userId: { accountId: id, userId: user.id } },
    create: { accountId: id, userId: user.id },
    update: {},
  })
  res.status(201).json({ userId: user.id, email: user.email, name: user.name })
})

// DELETE /api/accounts/:id/co-owners/:userId  (the owner removes anyone; a co-owner can only leave)
accountsRouter.delete('/:id/co-owners/:userId', async (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id)
  const userId = String(req.params.userId)
  const caller = req.user!.sub
  const account = await db.account.findFirst({ where: { id, ...accountAccessWhere(caller) }, select: { ownerId: true } })
  if (!account || (account.ownerId !== caller && userId !== caller)) { res.status(404).json({ error: 'Not found' }); return }
  await db.accountCoOwner.deleteMany({ where: { accountId: id, userId } })
  res.status(204).end()
})
