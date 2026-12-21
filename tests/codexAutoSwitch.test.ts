import { describe, it, expect, vi } from 'vitest'
import { CodexAutoSwitchMonitor } from '../src/main/services/codexAutoSwitchMonitor'
import { pickBestQuotaAccount } from '../src/main/services/quotaClient'
import {
  extractPaseoAgentIdFromCommandLine,
  isCodexAppServerProcess,
  mergePathIntoEnv,
  selectPaseoCodexAgentsToResume
} from '../src/main/codexSwitch'
import { Account, AppSettings } from '../src/main/store/models'
import { DEFAULT_SETTINGS } from '../src/main/store/settings'

function makeAcc(email: string, overrides: Partial<Account> = {}): Account {
  const now = new Date().toISOString()
  return {
    id: `id-${email}`,
    email,
    tokens: {
      accessToken: 'tok-valid',
      refreshToken: 'rt-valid',
      expiresIn: 864000,
      lastRefresh: now
    },
    planType: 'team',
    twoFactorStatus: 'enabled',
    status: 'ok',
    tags: [],
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

describe('CodexAutoSwitchMonitor', () => {
  it('keeps current account when its fresh quota is still below threshold', async () => {
    const active = makeAcc('active@example.com')
    const fetchQuota = vi.fn(async () => ({
      limitReached: false,
      primary: { usedPercent: 40 },
      secondary: { usedPercent: 25 },
      checkedAt: new Date().toISOString()
    }))
    const autoSwitch = vi.fn(async () => ({
      success: true,
      switched: true,
      toEmail: 'other@example.com',
      message: 'should not be called'
    }))
    const upsertAccount = vi.fn(async () => {})

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => 'active@example.com',
      listAccounts: async () => [active, makeAcc('other@example.com')],
      upsertAccount,
      fetchQuota,
      autoSwitch
    })

    const res = await monitor.checkOnce()
    expect(res.switched).toBe(false)
    expect(fetchQuota).toHaveBeenCalledTimes(1)
    expect(upsertAccount).toHaveBeenCalledTimes(1)
    expect(autoSwitch).not.toHaveBeenCalled()
  })

  it('switches automatically and broadcasts codex:switched when current account hits threshold', async () => {
    const active = makeAcc('full@example.com')
    const fetchQuota = vi.fn(async () => ({
      limitReached: false,
      primary: { usedPercent: 97 },
      secondary: { usedPercent: 30 },
      checkedAt: new Date().toISOString()
    }))
    const autoSwitch = vi.fn(async () => ({
      success: true,
      switched: true,
      fromEmail: 'full@example.com',
      toEmail: 'fresh@example.com',
      message: 'Đã tự động chuyển Codex CLI sang fresh@example.com'
    }))
    const events: Array<{ channel: string; data: any }> = []
    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => 'full@example.com',
      listAccounts: async () => [active, makeAcc('fresh@example.com')],
      upsertAccount: async () => {},
      fetchQuota,
      autoSwitch
    })
    monitor.setEventBroadcaster((channel, data) => events.push({ channel, data }))

    const res = await monitor.checkOnce()
    expect(res.switched).toBe(true)
    expect(res.toEmail).toBe('fresh@example.com')
    expect(autoSwitch).toHaveBeenCalledWith(95, {
      onlyTeamPlan: true,
      restartCodex: true,
      resumePaseo: true
    })
    expect(events.some((e) => e.channel === 'codex:switched' && e.data?.email === 'fresh@example.com')).toBe(
      true
    )
  })

  it('switches off a free account to a team account when autoSwitchCodexOnlyTeam is enabled', async () => {
    const freeActive = makeAcc('free-active@example.com', { planType: 'free' })
    const autoSwitch = vi.fn(async () => ({
      success: true,
      switched: true,
      fromEmail: 'free-active@example.com',
      toEmail: 'team-seat@example.com',
      message: 'Switched to team'
    }))

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexOnlyTeam: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => 'free-active@example.com',
      listAccounts: async () => [freeActive, makeAcc('team-seat@example.com', { planType: 'team' })],
      upsertAccount: async () => {},
      fetchQuota: async () => ({
        limitReached: false,
        primary: { usedPercent: 10 },
        checkedAt: new Date().toISOString()
      }),
      autoSwitch
    })

    const res = await monitor.checkOnce()
    expect(res.switched).toBe(true)
    expect(res.toEmail).toBe('team-seat@example.com')
    expect(autoSwitch).toHaveBeenCalledWith(95, {
      onlyTeamPlan: true,
      restartCodex: true,
      resumePaseo: true
    })
  })

  it('identifies only codex app-server processes and ignores Paseo, sandbox, and terminal CLI', () => {
    expect(
      isCodexAppServerProcess(
        'codex.exe',
        'C:\\Users\\user\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.EXE app-server --enable goals'
      )
    ).toBe(true)
    expect(isCodexAppServerProcess('codex', '/usr/local/bin/codex app-server')).toBe(true)
    expect(isCodexAppServerProcess('Codex Auto Login.exe', 'Codex Auto Login.exe app-server')).toBe(false)
    expect(isCodexAppServerProcess('Paseo.exe', 'Paseo.exe app-server')).toBe(false)
    expect(isCodexAppServerProcess('codex-windows-sandbox-service.exe', '')).toBe(false)
    expect(isCodexAppServerProcess('codex.exe', 'codex.exe resume --last')).toBe(false)
  })

  it('switches automatically when current account returns 401 expired error', async () => {
    const active = makeAcc('dead@example.com')
    const upsertAccount = vi.fn(async () => {})
    const autoSwitch = vi.fn(async () => ({
      success: true,
      switched: true,
      fromEmail: 'dead@example.com',
      toEmail: 'backup@example.com',
      message: 'Switched'
    }))

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => 'dead@example.com',
      listAccounts: async () => [active, makeAcc('backup@example.com')],
      upsertAccount,
      fetchQuota: async () => ({
        limitReached: false,
        checkedAt: new Date().toISOString(),
        error: 'Token hết hạn hoặc không hợp lệ (HTTP 401)'
      }),
      autoSwitch
    })

    const res = await monitor.checkOnce()
    expect(res.switched).toBe(true)
    expect(active.status).toBe('expired')
    expect(autoSwitch).toHaveBeenCalledTimes(1)
  })

  it('pickBestQuotaAccount always prefers non-owner Seat over Owner and falls back to Owner only when no Seat is available', () => {
    const owner = makeAcc('owner@example.com', {
      quota: { limitReached: false, primary: { usedPercent: 5 }, checkedAt: '' }
    })
    const seat = makeAcc('seat@example.com', {
      quota: { limitReached: false, primary: { usedPercent: 40 }, checkedAt: '' }
    })
    const exhaustedSeat = makeAcc('seat-full@example.com', {
      quota: { limitReached: true, primary: { usedPercent: 100 }, checkedAt: '' }
    })

    const pick1 = pickBestQuotaAccount([owner, seat], {
      thresholdPercent: 95,
      allowedPlans: ['team'],
      deprioritizeEmails: new Set(['owner@example.com'])
    })
    expect(pick1?.email).toBe('seat@example.com')

    const pick2 = pickBestQuotaAccount([owner, exhaustedSeat], {
      thresholdPercent: 95,
      allowedPlans: ['team'],
      deprioritizeEmails: new Set(['owner@example.com'])
    })
    expect(pick2?.email).toBe('owner@example.com')
  })

  it('triggers immediate seat rotation when Seat hits threshold, switches temporarily to Owner, and returns to new Seat when handleSeatReady fires', async () => {
    const owner = makeAcc('owner@example.com', { id: 'owner-id' })
    const oldSeat = makeAcc('seat-old@example.com', { id: 'seat-old-id' })
    const newSeat = makeAcc('seat-new@example.com', { id: 'seat-new-id' })
    let activeCodexEmail = 'seat-old@example.com'
    const accounts = [owner, oldSeat]

    const exhaustedTriggered: string[][] = []
    const usedAccounts: string[] = []
    const restarted = vi.fn(async () => ({ restarted: 1, resumed: 1, resumedIds: ['agent-1'] }))
    const autoSwitch = vi.fn(async (_threshold: number, _opts: any) => {
      activeCodexEmail = 'owner@example.com'
      return {
        success: true,
        switched: true,
        fromEmail: 'seat-old@example.com',
        toEmail: 'owner@example.com',
        usingFallbackOwner: true,
        message: 'Chuyển tạm sang Owner owner@example.com chờ đổi Seat'
      }
    })

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95,
        autoSwitchCodexRestartOnSwitch: true
      }),
      getCurrentEmail: () => activeCodexEmail,
      listAccounts: async () => accounts,
      upsertAccount: async () => {},
      fetchQuota: async (_tok, _acctId) => {
        if (activeCodexEmail === 'seat-old@example.com') {
          return { limitReached: false, primary: { usedPercent: 98 }, checkedAt: new Date().toISOString() }
        }
        return { limitReached: false, primary: { usedPercent: 2 }, planType: 'team', checkedAt: new Date().toISOString() }
      },
      autoSwitch,
      useAccount: async (acc) => {
        activeCodexEmail = acc.email
        usedAccounts.push(acc.email)
        return { success: true }
      },
      restartCodex: restarted,
      getOwnerAccountId: () => 'owner-id',
      onQuotaExhausted: (emails) => {
        exhaustedTriggered.push(emails)
      }
    })

    // 1. Seat hits 98% -> triggers seat rotate immediately & falls back to Owner
    const first = await monitor.checkOnce()
    expect(first.switched).toBe(true)
    expect(first.toEmail).toBe('owner@example.com')
    expect(exhaustedTriggered).toEqual([['seat-old@example.com']])
    expect(autoSwitch.mock.calls[0][1].deprioritizeEmails?.has('owner@example.com')).toBe(true)

    // 2. Seat rotation completes -> newSeat joins Vault -> handleSeatReady switches Codex from Owner back to newSeat
    accounts.push(newSeat)
    const back = await monitor.handleSeatReady('seat-new@example.com')
    expect(back.switched).toBe(true)
    expect(back.toEmail).toBe('seat-new@example.com')
    expect(usedAccounts).toEqual(['seat-new@example.com'])
    expect(restarted).toHaveBeenCalledWith({ resumePaseo: true })
    expect(back.message).toContain('từ Owner (owner@example.com) về lại Seat (seat-new@example.com)')
    expect(back.message).toContain('Đã gọi dậy 1 phiên Codex (Paseo) làm tiếp')
  })

  it('handleSeatReady does not interrupt when Codex is already on another healthy Seat', async () => {
    const owner = makeAcc('owner@example.com', { id: 'owner-id' })
    const seatA = makeAcc('seat-a@example.com', {
      quota: { limitReached: false, primary: { usedPercent: 20 }, checkedAt: new Date().toISOString() }
    })
    const seatB = makeAcc('seat-b@example.com')
    const useAccount = vi.fn(async () => ({ success: true }))

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => 'seat-a@example.com',
      listAccounts: async () => [owner, seatA, seatB],
      upsertAccount: async () => {},
      fetchQuota: async () => ({ limitReached: false, primary: { usedPercent: 0 }, checkedAt: '' }),
      useAccount,
      getOwnerAccountId: () => 'owner-id'
    })

    const res = await monitor.handleSeatReady('seat-b@example.com')
    expect(res.switched).toBe(false)
    expect(useAccount).not.toHaveBeenCalled()
  })

  it('periodic checkOnce while on healthy Owner tries to switch back to an available Seat', async () => {
    const owner = makeAcc('owner@example.com', { id: 'owner-id' })
    const seat = makeAcc('seat-ready@example.com')
    const autoSwitch = vi.fn(async () => ({
      success: true,
      switched: true,
      fromEmail: 'owner@example.com',
      toEmail: 'seat-ready@example.com',
      message: 'Switched back to seat'
    }))

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => 'owner@example.com',
      listAccounts: async () => [owner, seat],
      upsertAccount: async () => {},
      fetchQuota: async () => ({
        limitReached: false,
        primary: { usedPercent: 12 },
        planType: 'team',
        checkedAt: new Date().toISOString()
      }),
      autoSwitch,
      getOwnerAccountId: () => 'owner-id'
    })

    const res = await monitor.checkOnce()
    expect(res.switched).toBe(true)
    expect(res.toEmail).toBe('seat-ready@example.com')
    expect(autoSwitch).toHaveBeenCalledWith(95, {
      onlyTeamPlan: true,
      restartCodex: true,
      resumePaseo: true,
      deprioritizeEmails: new Set(['owner@example.com']),
      preferNonDeprioritized: true
    })
  })

  it('extractPaseoAgentIdFromCommandLine parses PASEO_AGENT_ID from codex app-server args', () => {
    expect(
      extractPaseoAgentIdFromCommandLine(
        '"C:\\bin\\codex.exe" app-server -c "shell_environment_policy.set.PASEO_AGENT_ID=\\"22730387-60d7-4142-a294-c8f7767c6ddd\\"" --enable goals'
      )
    ).toBe('22730387-60d7-4142-a294-c8f7767c6ddd')
    expect(extractPaseoAgentIdFromCommandLine('codex.exe app-server --enable goals')).toBeNull()
  })

  it('selectPaseoCodexAgentsToResume picks only running or recently-errored active Codex agents', () => {
    const now = Date.parse('2026-12-20T10:05:00.000Z')
    const picked = selectPaseoCodexAgentsToResume(
      [
        {
          id: 'codex-running',
          provider: 'codex/gpt-6.3-astra',
          status: 'running',
          updatedAt: '2026-12-20T10:04:50.000Z',
          archivedAt: null
        },
        {
          id: 'codex-recent-err',
          provider: 'codex/gpt-6.3-astra',
          status: 'error',
          updatedAt: '2026-12-20T10:02:00.000Z',
          archivedAt: null
        },
        {
          id: 'codex-old-err',
          provider: 'codex/gpt-6.3-astra',
          status: 'error',
          updatedAt: '2026-12-20T09:00:00.000Z',
          archivedAt: null
        },
        {
          id: 'codex-idle',
          provider: 'codex/gpt-6.3-astra',
          status: 'idle',
          updatedAt: '2026-12-20T10:04:00.000Z',
          archivedAt: null
        },
        {
          id: 'codex-archived',
          provider: 'codex/gpt-6.3-astra',
          status: 'running',
          updatedAt: '2026-12-20T10:04:55.000Z',
          archivedAt: '2026-12-20T10:04:56.000Z'
        },
        {
          id: 'antigravity-running',
          provider: 'antigravity/gemini-4-neon',
          status: 'running',
          updatedAt: '2026-12-20T10:04:55.000Z',
          archivedAt: null
        }
      ],
      now
    )
    expect(picked.map((a) => a.id)).toEqual(['codex-running', 'codex-recent-err'])
  })

  it('mergePathIntoEnv updates existing Windows Path key without creating duplicate PATH and strips PASEO_AGENT_ID', () => {
    const merged = mergePathIntoEnv(
      { Path: 'C:\\Windows\\System32', PASEO_AGENT_ID: 'abc' },
      'C:\\Program Files\\Paseo\\resources\\bin'
    )
    expect(merged.PASEO_AGENT_ID).toBeUndefined()
    expect(Object.keys(merged).filter((k) => k.toLowerCase() === 'path')).toEqual(['Path'])
    expect(merged.Path).toContain('C:\\Windows\\System32')
    expect(merged.Path).toContain('C:\\Program Files\\Paseo\\resources\\bin')
  })

  it('refreshes expired Seat OAuth token inline and reloads Codex without switching to Owner', async () => {
    const owner = makeAcc('owner@example.com', { id: 'owner-id' })
    const seat = makeAcc('seat@example.com', {
      tokens: { accessToken: 'dead-tok', refreshToken: 'rt-ok', expiresIn: 864000, lastRefresh: '' }
    })
    const autoSwitch = vi.fn()
    const useAccount = vi.fn(async () => ({ success: true }))
    const restartCodex = vi.fn(async () => ({ restarted: 1, resumed: 1 }))

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => 'seat@example.com',
      listAccounts: async () => [owner, seat],
      upsertAccount: async () => {},
      fetchQuota: async (token) =>
        token === 'dead-tok'
          ? { limitReached: false, checkedAt: '', error: 'Token hết hạn hoặc không hợp lệ (HTTP 401)' }
          : { limitReached: false, primary: { usedPercent: 10 }, planType: 'team', checkedAt: '' },
      refreshToken: async () => ({
        tokens: { access_token: 'fresh-tok', refresh_token: 'rt-new', expires_in: 864000 }
      }),
      useAccount,
      restartCodex,
      autoSwitch: autoSwitch as any,
      getOwnerAccountId: () => 'owner-id'
    })

    const res = await monitor.checkOnce()
    expect(res.switched).toBe(true)
    expect(res.toEmail).toBe('seat@example.com')
    expect(seat.tokens?.accessToken).toBe('fresh-tok')
    expect(useAccount).toHaveBeenCalledTimes(1)
    expect(restartCodex).toHaveBeenCalledWith({ resumePaseo: true })
    expect(autoSwitch).not.toHaveBeenCalled()
  })

  it('when Workspace Auto-Rotate is OFF and Seat returns 401, switches temporarily to Owner, relogins Seat, and returns to healed Seat', async () => {
    const owner = makeAcc('owner@example.com', { id: 'owner-id' })
    const seat = makeAcc('seat@example.com', {
      credential: { password: 'pw', totpSecret: 'SECRET' },
      tokens: { accessToken: 'dead-tok', refreshToken: 'rt-dead', expiresIn: 864000, lastRefresh: '' }
    })
    let currentEmail = 'seat@example.com'
    const used: string[] = []

    const reloginAccount = vi.fn(async () => ({
      success: true,
      tokens: { access_token: 'relogged-tok', refresh_token: 'rt-fresh', expires_in: 864000 },
      planType: 'team'
    }))

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => currentEmail,
      listAccounts: async () => [owner, seat],
      upsertAccount: async () => {},
      fetchQuota: async (token) =>
        token === 'dead-tok'
          ? { limitReached: false, checkedAt: '', error: 'Token hết hạn hoặc không hợp lệ (HTTP 401)' }
          : { limitReached: false, primary: { usedPercent: 0 }, planType: 'team', checkedAt: '' },
      refreshToken: async () => ({ error: 'HTTP 401: invalid_grant' }),
      reloginAccount,
      autoSwitch: async () => {
        currentEmail = 'owner@example.com'
        return {
          success: true,
          switched: true,
          fromEmail: 'seat@example.com',
          toEmail: 'owner@example.com',
          message: 'Fallback to owner'
        }
      },
      useAccount: async (acc) => {
        currentEmail = acc.email
        used.push(`${acc.email}:${acc.tokens?.accessToken}`)
        return { success: true }
      },
      restartCodex: async () => ({ restarted: 1, resumed: 1 }),
      getOwnerAccountId: () => 'owner-id',
      isWorkspaceMonitorRunning: () => false
    })

    const res = await monitor.checkOnce()
    expect(res.toEmail).toBe('owner@example.com')

    // Chờ background relogin hoàn tất và tự chuyển ngược về Seat
    await new Promise((r) => setTimeout(r, 40))
    expect(reloginAccount).toHaveBeenCalledTimes(1)
    expect(currentEmail).toBe('seat@example.com')
    expect(used).toEqual(['seat@example.com:relogged-tok'])
  })

  it('handleSeatReady with tokenHealed=true reloads auth.json even if Codex is still on the same Seat email', async () => {
    const seat = makeAcc('seat@example.com', {
      tokens: { accessToken: 'brand-new-tok', refreshToken: 'r', expiresIn: 864000, lastRefresh: '' }
    })
    const useAccount = vi.fn(async () => ({ success: true }))
    const restartCodex = vi.fn(async () => ({ restarted: 1, resumed: 1 }))

    const monitor = new CodexAutoSwitchMonitor({
      getSettings: async (): Promise<AppSettings> => ({
        ...DEFAULT_SETTINGS,
        autoSwitchCodexEnabled: true,
        autoSwitchCodexThresholdPercent: 95
      }),
      getCurrentEmail: () => 'seat@example.com',
      listAccounts: async () => [seat],
      upsertAccount: async () => {},
      fetchQuota: async () => ({
        limitReached: false,
        primary: { usedPercent: 0 },
        planType: 'team',
        checkedAt: ''
      }),
      useAccount,
      restartCodex
    })

    const res = await monitor.handleSeatReady('seat@example.com', { tokenHealed: true })
    expect(res.switched).toBe(true)
    expect(useAccount).toHaveBeenCalledTimes(1)
    expect(restartCodex).toHaveBeenCalledWith({ resumePaseo: true })
    expect(res.message).toContain('nạp lại token mới cho Codex CLI')
  })
})
