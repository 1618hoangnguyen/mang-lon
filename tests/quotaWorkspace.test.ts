import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  parseWhamUsageResponse,
  isQuotaExhausted,
  pickBestQuotaAccount,
  pickNextAvailableResetCredit,
  consumeResetCredit
} from '../src/main/services/quotaClient'
import {
  listWorkspaceMembers,
  inviteWorkspaceMembers,
  removeWorkspaceMember
} from '../src/main/services/workspaceClient'
import { pickReplacementCandidate } from '../src/main/services/workspaceAutoRotate'
import { Account } from '../src/main/store/models'

function makeAccount(overrides: Partial<Account>): Account {
  const now = new Date().toISOString()
  return {
    id: overrides.id || 'acc-1',
    email: overrides.email || 'user@example.com',
    status: 'ok',
    twoFactorStatus: 'unknown',
    tags: [],
    createdAt: now,
    updatedAt: now,
    tokens: { accessToken: 'tok-1' },
    ...overrides
  }
}

describe('quotaClient & workspaceClient', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('parseWhamUsageResponse parses 5h, 7d windows, reset credits, and detects limitReached', () => {
    const q = parseWhamUsageResponse({
      plan_type: 'team',
      rate_limit: {
        limit_reached: false,
        primary_window: { used_percent: 42.5, limit_window_seconds: 18000, reset_at: 1790000000 },
        secondary_window: { used_percent: 96, limit_window_seconds: 604800, reset_at: 1790500000 }
      },
      rate_limit_reset_credits: {
        available_count: 4,
        applicable_available_count: 1
      }
    })
    expect(q.planType).toBe('team')
    expect(q.primary?.usedPercent).toBe(42.5)
    expect(q.secondary?.usedPercent).toBe(96)
    expect(q.resetCredits?.availableCount).toBe(4)
    expect(q.resetCredits?.applicableAvailableCount).toBe(1)
    expect(q.limitReached).toBe(false)
    expect(isQuotaExhausted(q, 95)).toBe(true)
    expect(isQuotaExhausted(q, 100)).toBe(false)
  })

  it('pickNextAvailableResetCredit picks earliest expiring available credit and consumeResetCredit posts redeem payload', async () => {
    const chosen = pickNextAvailableResetCredit([
      {
        id: 'c-used',
        isSupportedByPlan: true,
        status: 'redeemed',
        expiresAt: '2026-11-28T00:00:00Z'
      },
      {
        id: 'c-late',
        isSupportedByPlan: true,
        status: 'available',
        expiresAt: '2026-12-20T00:00:00Z'
      },
      {
        id: 'c-soon',
        isSupportedByPlan: true,
        status: 'available',
        expiresAt: '2026-12-01T00:00:00Z'
      }
    ])
    expect(chosen?.id).toBe('c-soon')

    const calls: Array<{ url: string; method: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      calls.push({
        url: String(url),
        method: init?.method || 'GET',
        body: init?.body ? JSON.parse(init.body) : undefined
      })
      if (String(url).endsWith('/rate-limit-reset-credits')) {
        return new Response(
          JSON.stringify({
            credits: [
              {
                id: 'RateLimitResetCredit_soon',
                status: 'available',
                is_supported_by_plan: true,
                expires_at: '2026-12-01T00:00:00Z'
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (String(url).endsWith('/rate-limit-reset-credits/consume')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as any

    const res = await consumeResetCredit('tok-abc', 'acct-1')
    expect(res.success).toBe(true)
    expect(res.redeemedCreditId).toBe('RateLimitResetCredit_soon')
    const postCall = calls.find((c) => c.method === 'POST')
    expect(postCall?.body?.credit_id).toBe('RateLimitResetCredit_soon')
    expect(typeof postCall?.body?.redeem_request_id).toBe('string')
  })

  it('pickBestQuotaAccount chooses the lowest used quota account and skips exhausted ones', () => {
    const accounts: Account[] = [
      makeAccount({
        id: '1',
        email: 'exhausted@example.com',
        quota: {
          limitReached: true,
          primary: { usedPercent: 100 },
          checkedAt: new Date().toISOString()
        }
      }),
      makeAccount({
        id: '2',
        email: 'mid@example.com',
        quota: {
          limitReached: false,
          primary: { usedPercent: 60 },
          checkedAt: new Date().toISOString()
        }
      }),
      makeAccount({
        id: '3',
        email: 'fresh@example.com',
        quota: {
          limitReached: false,
          primary: { usedPercent: 12 },
          secondary: { usedPercent: 20 },
          checkedAt: new Date().toISOString()
        }
      })
    ]

    const best = pickBestQuotaAccount(accounts, { thresholdPercent: 95 })
    expect(best?.email).toBe('fresh@example.com')

    const teamOnly = pickBestQuotaAccount(
      [
        makeAccount({
          id: 'f1',
          email: 'free-empty@example.com',
          planType: 'free',
          quota: { limitReached: false, primary: { usedPercent: 0 }, checkedAt: new Date().toISOString() }
        }),
        makeAccount({
          id: 't1',
          email: 'team-ok@example.com',
          planType: 'team',
          quota: { limitReached: false, primary: { usedPercent: 40 }, checkedAt: new Date().toISOString() }
        })
      ],
      { thresholdPercent: 95, allowedPlans: ['team'] }
    )
    expect(teamOnly?.email).toBe('team-ok@example.com')
  })

  it('pickReplacementCandidate prefers non-member account with password and low quota', () => {
    const accounts: Account[] = [
      makeAccount({ id: '1', email: 'in-ws@example.com', credential: { password: 'pw' } }),
      makeAccount({ id: '2', email: 'nopass@example.com' }),
      makeAccount({
        id: '3',
        email: 'ready@example.com',
        credential: { password: 'pw' },
        quota: { limitReached: false, primary: { usedPercent: 5 }, checkedAt: new Date().toISOString() }
      })
    ]

    const chosen = pickReplacementCandidate(accounts, {
      inWorkspaceEmails: new Set(['in-ws@example.com']),
      usedReplacementEmails: new Set(),
      thresholdPercent: 95,
      preferWithPassword: true
    })
    expect(chosen?.email).toBe('ready@example.com')
  })

  it('workspaceClient calls expected endpoints for list, invite, and remove', async () => {
    const requests: Array<{ url: string; method: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      requests.push({
        url: String(url),
        method: init?.method || 'GET',
        body: init?.body ? JSON.parse(init.body) : undefined
      })
      if (String(url).includes('/users?')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 'u-1', email: 'member@example.com', role: 'standard-user' }],
            total: 1
          }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as any

    const members = await listWorkspaceMembers('owner-tok', 'ws-123')
    expect(members.items).toHaveLength(1)
    expect(members.items[0].email).toBe('member@example.com')

    await inviteWorkspaceMembers('owner-tok', 'ws-123', ['new@example.com'])
    await removeWorkspaceMember('owner-tok', 'ws-123', 'u-1')

    expect(requests[1].method).toBe('POST')
    expect(requests[1].url).toContain('/accounts/ws-123/invites')
    expect(requests[1].body.email_addresses).toEqual(['new@example.com'])
    expect(requests[2].method).toBe('DELETE')
    expect(requests[2].url).toContain('/accounts/ws-123/users/u-1')
  })
})
