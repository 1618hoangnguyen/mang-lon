import { describe, it, expect, vi } from 'vitest'
import { isNineRouterAuthFailure, isNineRouterQuotaFailure } from '../src/main/integrations/nineRouter'
import { isCliProxyAuthFailure, isCliProxyQuotaFailure } from '../src/main/integrations/cliProxyApi'
import {
  computeTokenExpiresAtIso,
  TokenRefresher
} from '../src/main/tokenRefresher'
import { Account, AppSettings } from '../src/main/store/models'
import { DEFAULT_SETTINGS } from '../src/main/store/settings'

function makeJwtWithExp(expUnixSec: number, email = 'user@example.com'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      exp: expUnixSec,
      'https://api.openai.com/profile': { email },
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-123',
        chatgpt_plan_type: 'plus'
      }
    })
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

function makeAccount(overrides: Partial<Account> = {}): Account {
  const now = new Date().toISOString()
  return {
    id: 'acc-1',
    email: 'user@example.com',
    credential: { password: 'secret', totpSecret: 'JBSWY3DPEHPK3PXP' },
    tokens: {
      accessToken: makeJwtWithExp(Math.floor(Date.now() / 1000) + 3600),
      refreshToken: 'rt-old',
      expiresIn: 864000,
      lastRefresh: now
    },
    planType: 'plus',
    chatgptAccountId: 'acct-123',
    twoFactorStatus: 'enabled',
    status: 'ok',
    tags: [],
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

describe('Auto-Heal TokenRefresher & 9router 401 detection', () => {
  it('detects 401/auth errors in 9router while ignoring 400 unsupported model errors', () => {
    expect(
      isNineRouterAuthFailure({
        lastError: '[400]: {"detail":"The \'gpt-6.2-sol\' model is not supported","error":{"type":"invalid_request_error"}}',
        testStatus: 'unavailable'
      })
    ).toBe(false)

    expect(
      isNineRouterAuthFailure({
        lastError: '[401]: {"error":{"code":"auth_unavailable","message":"Encountered invalidated oauth token for user"}}',
        testStatus: 'unavailable'
      })
    ).toBe(true)

    expect(
      isNineRouterAuthFailure({
        lastError: 'refresh_token_reused',
        testStatus: 'error'
      })
    ).toBe(true)

    expect(
      isNineRouterAuthFailure({
        lastError: null,
        testStatus: 'expired'
      })
    ).toBe(true)

    expect(isNineRouterAuthFailure({ testStatus: 'HTTP 401 unauthorized' })).toBe(true)
    expect(isNineRouterAuthFailure({ lastError: '[400] unauthorized' })).toBe(true)
  })

  it('detects proxy-reported quota exhaustion separately from authentication failures', () => {
    expect(isNineRouterQuotaFailure({ lastError: '[429]: rate_limit_exceeded' })).toBe(true)
    expect(isNineRouterAuthFailure({ lastError: '[429]: rate_limit_exceeded' })).toBe(false)
    expect(isCliProxyQuotaFailure({ statusMessage: 'HTTP 429: quota exceeded' })).toBe(true)
    expect(isCliProxyAuthFailure({ statusMessage: 'HTTP 429: quota exceeded' })).toBe(false)
  })

  it('scans only accounts present in an available proxy and triggers seat rotation on quota', async () => {
    const proxyAccount = makeAccount({ email: 'proxy@example.com' })
    const vaultOnlyAccount = makeAccount({ id: 'acc-2', email: 'vault-only@example.com' })
    const trigger = vi.fn()
    const refresher = new TokenRefresher({
      getSettings: async () => ({ ...DEFAULT_SETTINGS, enableAutoRefresh: true }),
      listAccounts: async () => [proxyAccount, vaultOnlyAccount],
      listNineRouterConnections: async () => ({
        available: true,
        port: 20128,
        connections: [
          {
            id: 'proxy-1', email: 'proxy@example.com', name: 'proxy@example.com', isActive: true,
            testStatus: 'rate_limit_exceeded', lastError: '[429] quota exceeded'
          },
          {
            id: 'proxy-2', email: 'missing@example.com', name: 'missing@example.com', isActive: true,
            testStatus: 'unauthorized', lastError: '[401] auth_unavailable'
          }
        ]
      }),
      listCliProxyRuntime: async () => ({ available: false, port: 8317, credentials: [] }),
      refreshToken: async () => ({ error: 'quota' }),
      reloginWithBrowser: async () => ({ success: false, error: 'disabled for test' }),
      onProxyQuotaDetected: trigger
    })

    const summary = await refresher.checkAndRefreshExpiring()
    expect(summary.scanned).toBe(2)
    // proxy@example.com chỉ hết quota nên không tính là cần chữa
    expect(summary.candidates).toBe(1)
    expect(summary.proxyCandidatesMissingVault).toBe(1)
    expect(trigger).toHaveBeenCalledWith(['proxy@example.com'])
  })

  it('leaves credentials the user disabled in CLIProxyAPI alone', async () => {
    const refreshToken = vi.fn(async () => ({ error: 'must not be called' }))
    const pushCliProxy = vi.fn()
    const refresher = new TokenRefresher({
      getSettings: async () => ({
        ...DEFAULT_SETTINGS,
        enableAutoRefresh: true,
        autoRefreshProxySyncTarget: 'cliProxyApi',
        autoRefreshCheckNineRouter401: false
      }),
      listAccounts: async () => [makeAccount({ email: 'off@example.com' })],
      listCliProxyFiles: () => ({
        available: true,
        authDir: 'x',
        files: [
          { fileName: 'a.json', email: 'off@example.com', disabled: true, hasRefreshToken: true }
        ]
      }),
      refreshToken,
      pushCliProxy
    })

    const summary = await refresher.checkAndRefreshExpiring()
    expect(summary.candidates).toBe(0)
    expect(refreshToken).not.toHaveBeenCalled()
    expect(pushCliProxy).not.toHaveBeenCalled()
  })

  it('computes expiresAt from JWT exp claim when available', () => {
    const expSec = Math.floor(Date.now() / 1000) + 86400 * 10
    const jwt = makeJwtWithExp(expSec)
    const iso = computeTokenExpiresAtIso(jwt)
    expect(iso).toBe(new Date(expSec * 1000).toISOString())
  })

  it('Tier 1: refreshes expiring account, updates expiresAt, and syncs only to selected proxy (nineRouter)', async () => {
    const futureExpSec = Math.floor(Date.now() / 1000) + 86400 * 10
    const freshJwt = makeJwtWithExp(futureExpSec)
    const acc = makeAccount({
      tokens: {
        accessToken: makeJwtWithExp(Math.floor(Date.now() / 1000) + 3600), // 1h left (< 120h)
        refreshToken: 'rt-old',
        expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
        expiresIn: 864000,
        lastRefresh: new Date().toISOString()
      }
    })

    const saved: Account[] = []
    const import9r = vi.fn(async () => ({ success: true, replaced: 1, port: 20128 }))
    const pushCpa = vi.fn(() => ({
      success: true,
      count: 1,
      targetDir: '/tmp/cpa',
      writtenFiles: ['codex.json']
    }))

    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      enableAutoRefresh: true,
      autoRefreshHours: 120,
      autoRefreshProxySyncTarget: 'nineRouter',
      autoRefreshCheckNineRouter401: false
    }

    const refresher = new TokenRefresher({
      getSettings: async () => settings,
      listAccounts: async () => [acc],
      upsertAccount: async (a) => {
        saved.push(JSON.parse(JSON.stringify(a)))
      },
      refreshToken: async () => ({
        tokens: {
          access_token: freshJwt,
          refresh_token: 'rt-new',
          expires_in: 864000
        }
      }),
      importNineRouter: import9r as any,
      pushCliProxy: pushCpa as any
    })

    const summary = await refresher.checkAndRefreshExpiring()
    expect(summary.refreshed).toBe(1)
    expect(summary.reloggedIn).toBe(0)
    expect(summary.syncedNineRouter).toBe(1)
    expect(summary.syncedCliProxyApi).toBe(0)
    expect(import9r).toHaveBeenCalledTimes(1)
    expect(pushCpa).not.toHaveBeenCalled()
    expect(saved[0].tokens?.refreshToken).toBe('rt-new')
    expect(saved[0].tokens?.expiresAt).toBe(new Date(futureExpSec * 1000).toISOString())
  })

  it('Tier 2: detects 9router 401 -> refresh fails -> auto relogins via Playwright -> pushes back to 9router', async () => {
    const freshExpSec = Math.floor(Date.now() / 1000) + 86400 * 10
    const freshJwt = makeJwtWithExp(freshExpSec, 'victim@example.com')

    // Vault thinks token still has 8 days left, but 9router reports 401!
    const acc = makeAccount({
      email: 'victim@example.com',
      tokens: {
        accessToken: makeJwtWithExp(Math.floor(Date.now() / 1000) + 86400 * 8, 'victim@example.com'),
        refreshToken: 'rt-revoked',
        expiresAt: new Date(Date.now() + 86400 * 8 * 1000).toISOString(),
        expiresIn: 864000,
        lastRefresh: new Date().toISOString()
      }
    })

    const saved: Account[] = []
    const import9r = vi.fn(async () => ({ success: true, replaced: 1, port: 20128 }))
    const reloginMock = vi.fn(async () => ({
      success: true,
      tokens: {
        access_token: freshJwt,
        refresh_token: 'rt-brand-new',
        id_token: 'id-new',
        expires_in: 864000
      },
      accountId: 'acct-123',
      planType: 'plus'
    }))

    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      enableAutoRefresh: true,
      autoRefreshHours: 120,
      autoRefreshProxySyncTarget: 'nineRouter',
      autoRefreshAutoRelogin: true,
      autoRefreshCheckNineRouter401: true
    }

    const refresher = new TokenRefresher({
      getSettings: async () => settings,
      listAccounts: async () => [acc],
      upsertAccount: async (a) => {
        saved.push(JSON.parse(JSON.stringify(a)))
      },
      listNineRouterConnections: async () => ({
        available: true,
        port: 20128,
        connections: [
          {
            id: 'c1',
            email: 'victim@example.com',
            name: 'victim@example.com',
            isActive: true,
            testStatus: 'unavailable',
            lastError: '[401]: Encountered invalidated oauth token for user'
          }
        ]
      }),
      refreshToken: async () => ({ error: 'HTTP 401: refresh_token_reused' }),
      reloginWithBrowser: reloginMock,
      importNineRouter: import9r as any
    })

    const summary = await refresher.checkAndRefreshExpiring()
    expect(summary.candidates).toBe(1)
    expect(summary.refreshed).toBe(0)
    expect(summary.reloggedIn).toBe(1)
    expect(summary.syncedNineRouter).toBe(1)
    expect(reloginMock).toHaveBeenCalledTimes(1)
    expect(import9r).toHaveBeenCalledTimes(1)
    expect(saved[0].status).toBe('ok')
    expect(saved[0].tokens?.refreshToken).toBe('rt-brand-new')
  })

  it('applies 4h cooldown after failed relogin unless ignoreCooldown is true', async () => {
    const acc = makeAccount({
      email: 'broken@example.com',
      status: 'expired',
      tokens: undefined
    })

    const reloginMock = vi.fn(async () => ({
      success: false,
      error: 'Sai mật khẩu'
    }))

    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      enableAutoRefresh: true,
      autoRefreshAutoRelogin: true,
      autoRefreshCheckNineRouter401: false
    }

    const refresher = new TokenRefresher({
      getSettings: async () => settings,
      listAccounts: async () => [acc],
      upsertAccount: async () => {},
      reloginWithBrowser: reloginMock
    })

    const first = await refresher.checkAndRefreshExpiring()
    expect(first.failed).toBe(1)
    expect(reloginMock).toHaveBeenCalledTimes(1)

    // Lần 2 chạy ngầm sẽ bỏ qua vì đang trong cooldown 4h
    const second = await refresher.checkAndRefreshExpiring()
    expect(second.skippedCooldown).toBe(1)
    expect(reloginMock).toHaveBeenCalledTimes(1)

    // Lần 3 người dùng bấm chạy thủ công bỏ qua cooldown
    const third = await refresher.checkAndRefreshExpiring({ force: true, ignoreCooldown: true })
    expect(third.failed).toBe(1)
    expect(reloginMock).toHaveBeenCalledTimes(2)
  })

  it('skips OAuth refresh for 2h after a failed refresh unless ignoreCooldown is true', async () => {
    const acc = makeAccount({
      email: 'oauth-broken@example.com',
      status: 'expired'
    })
    const refreshMock = vi.fn(async () => ({ error: 'HTTP 401: invalid_grant' }))

    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      enableAutoRefresh: true,
      autoRefreshAutoRelogin: false,
      autoRefreshCheckNineRouter401: false
    }

    const sendAlert = vi.fn(async (..._args: unknown[]) => true)

    const refresher = new TokenRefresher({
      getSettings: async () => settings,
      listAccounts: async () => [acc],
      upsertAccount: async () => {},
      refreshToken: refreshMock,
      sendAlert
    })

    const first = await refresher.checkAndRefreshExpiring()
    expect(first.failed).toBe(1)
    expect(refreshMock).toHaveBeenCalledTimes(1)

    const second = await refresher.checkAndRefreshExpiring()
    expect(second.failed).toBe(1)
    expect(second.skippedCooldown).toBe(1)
    expect(refreshMock).toHaveBeenCalledTimes(1)

    const manual = await refresher.checkAndRefreshExpiring({ force: true, ignoreCooldown: true })
    expect(manual.failed).toBe(1)
    expect(refreshMock).toHaveBeenCalledTimes(2)

    // Nội dung đổi theo cooldown nhưng khoá chống lặp giữ nguyên
    expect(sendAlert).toHaveBeenCalledTimes(3)
    expect(new Set(sendAlert.mock.calls.map((c) => c[3]))).toEqual(new Set([`${acc.email}:fail`]))
    expect(new Set(sendAlert.mock.calls.map((c) => c[2]))).toEqual(new Set(['Auto-Heal']))
  })

  it('CLIProxyAPI v8: detects runtime 401/invalidated (ignores 429 cooldown) and heals + pushes new CPA file', async () => {
    expect(
      isCliProxyAuthFailure({
        status: 'cooldown',
        statusMessage: 'HTTP 429: rate_limit_exceeded'
      })
    ).toBe(false)

    expect(
      isCliProxyAuthFailure({
        status: 'unavailable',
        statusMessage: 'Status: 401 {"error":{"code":"auth_unavailable","message":"Encountered invalidated oauth token for user"}}'
      })
    ).toBe(true)

    const freshExpSec = Math.floor(Date.now() / 1000) + 86400 * 10
    const freshJwt = makeJwtWithExp(freshExpSec, 'cpa-user@example.com')

    const acc = makeAccount({
      email: 'cpa-user@example.com',
      tokens: {
        accessToken: makeJwtWithExp(Math.floor(Date.now() / 1000) + 86400 * 8, 'cpa-user@example.com'),
        refreshToken: 'rt-cpa-revoked',
        expiresAt: new Date(Date.now() + 86400 * 8 * 1000).toISOString(),
        expiresIn: 864000,
        lastRefresh: new Date().toISOString()
      }
    })

    const pushCpa = vi.fn(() => ({
      success: true,
      count: 1,
      targetDir: '/home/hhh/.cli-proxy-api',
      writtenFiles: ['codex-cpa-user.json']
    }))
    const reloginMock = vi.fn(async () => ({
      success: true,
      tokens: {
        access_token: freshJwt,
        refresh_token: 'rt-cpa-new',
        expires_in: 864000
      },
      accountId: 'acct-123',
      planType: 'plus'
    }))

    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      enableAutoRefresh: true,
      autoRefreshHours: 120,
      autoRefreshProxySyncTarget: 'cliProxyApi',
      autoRefreshAutoRelogin: true,
      autoRefreshCheckNineRouter401: true
    }

    const refresher = new TokenRefresher({
      getSettings: async () => settings,
      listAccounts: async () => [acc],
      upsertAccount: async () => {},
      listNineRouterConnections: async () => ({ available: false, connections: [] }),
      listCliProxyFiles: () => ({ available: true, authDir: '/tmp/cpa', files: [] }),
      listCliProxyRuntime: async () => ({
        available: true,
        port: 8317,
        credentials: [
          {
            id: 'codex-1',
            name: 'codex-cpa-user@example.com.json',
            email: 'cpa-user@example.com',
            provider: 'codex',
            status: 'unavailable',
            statusMessage: '401 auth_unavailable: Encountered invalidated oauth token for user',
            disabled: false,
            unavailable: true
          }
        ]
      }),
      refreshToken: async () => ({ error: 'HTTP 401: invalid_grant' }),
      reloginWithBrowser: reloginMock,
      pushCliProxy: pushCpa as any
    })

    const summary = await refresher.checkAndRefreshExpiring()
    expect(summary.candidates).toBe(1)
    expect(summary.reloggedIn).toBe(1)
    expect(summary.syncedCliProxyApi).toBe(1)
    expect(summary.syncedNineRouter).toBe(0)
    expect(pushCpa).toHaveBeenCalledTimes(1)
  })

  it('does not scan 9router when proxySyncTarget is cliProxyApi', async () => {
    const acc = makeAccount({ email: 'only-cpa@example.com' })
    const list9r = vi.fn(async () => ({
      available: true,
      port: 20128,
      connections: [
        {
          id: 'nr-1',
          email: 'only-cpa@example.com',
          name: 'only-cpa@example.com',
          isActive: true,
          testStatus: 'unavailable',
          lastError: '[401] token_revoked'
        }
      ]
    }))
    const refreshToken = vi.fn(async () => ({ error: 'should not refresh' }))

    const refresher = new TokenRefresher({
      getSettings: async () => ({
        ...DEFAULT_SETTINGS,
        enableAutoRefresh: true,
        autoRefreshProxySyncTarget: 'cliProxyApi',
        autoRefreshCheckNineRouter401: true
      }),
      listAccounts: async () => [acc],
      listNineRouterConnections: list9r,
      listCliProxyFiles: () => ({
        available: true,
        authDir: '/tmp/cpa',
        files: [
          {
            fileName: 'codex-only-cpa.json',
            email: 'only-cpa@example.com',
            disabled: false,
            hasRefreshToken: true,
            expired: new Date(Date.now() + 86400 * 9 * 1000).toISOString()
          }
        ]
      }),
      listCliProxyRuntime: async () => ({ available: true, port: 8317, credentials: [] }),
      refreshToken
    })

    const summary = await refresher.checkAndRefreshExpiring()
    expect(list9r).not.toHaveBeenCalled()
    expect(refreshToken).not.toHaveBeenCalled()
    expect(summary.candidates).toBe(0)
  })

  it('does not scan CLIProxyAPI when proxySyncTarget is nineRouter', async () => {
    const acc = makeAccount({ email: 'only-9r@example.com' })
    const listCpaFiles = vi.fn(() => ({ available: true, authDir: '/tmp/cpa', files: [] }))
    const listCpaRuntime = vi.fn(async () => ({ available: true, port: 8317, credentials: [] }))

    const refresher = new TokenRefresher({
      getSettings: async () => ({
        ...DEFAULT_SETTINGS,
        enableAutoRefresh: true,
        autoRefreshProxySyncTarget: 'nineRouter',
        autoRefreshCheckNineRouter401: true
      }),
      listAccounts: async () => [acc],
      listNineRouterConnections: async () => ({
        available: true,
        port: 20128,
        connections: [
          {
            id: 'nr-1',
            email: 'only-9r@example.com',
            name: 'only-9r@example.com',
            isActive: true,
            testStatus: 'active',
            expiresAt: new Date(Date.now() + 86400 * 9 * 1000).toISOString()
          }
        ]
      }),
      listCliProxyFiles: listCpaFiles,
      listCliProxyRuntime: listCpaRuntime
    })

    const summary = await refresher.checkAndRefreshExpiring()
    expect(listCpaFiles).not.toHaveBeenCalled()
    expect(listCpaRuntime).not.toHaveBeenCalled()
    expect(summary.candidates).toBe(0)
  })

  it('does not record failure or cooldown when cancelled during relogin', async () => {
    const acc = makeAccount({
      email: 'cancel-me@example.com',
      status: 'expired',
      tokens: undefined
    })
    const upsertAccount = vi.fn(async () => {})
    let refresher!: TokenRefresher
    const reloginMock = vi.fn(async () => {
      refresher.cancel()
      return { success: false, error: 'Target page, context or browser has been closed' }
    })

    refresher = new TokenRefresher({
      getSettings: async () => ({
        ...DEFAULT_SETTINGS,
        enableAutoRefresh: true,
        autoRefreshAutoRelogin: true,
        autoRefreshCheckNineRouter401: false
      }),
      listAccounts: async () => [acc],
      upsertAccount,
      reloginWithBrowser: reloginMock
    })

    const summary = await refresher.checkAndRefreshExpiring()
    expect(summary.cancelled).toBe(true)
    expect(summary.failed).toBe(0)
    expect(upsertAccount).not.toHaveBeenCalled()
  })
})
