import fs from 'fs'
import path from 'path'
import { vault } from './store/vault'
import { Account, AppSettings } from './store/models'
import { refreshOAuthToken, decodeJwt } from './oauth/client'
import { callbackServer } from './oauth/callbackServer'
import { BrowserPool } from './automation/browserPool'
import { runLoginFlow } from './automation/loginFlow'
import { sendSeatAlert } from './services/seatAlerts'
import { settingsManager, getAppDataDir } from './store/settings'
import {
  buildNineRouterConnection,
  importTo9Router,
  isNineRouterAuthFailure,
  isNineRouterQuotaFailure,
  listNineRouterCodexConnections
} from './integrations/nineRouter'
import {
  isCliProxyAuthFailure,
  isCliProxyQuotaFailure,
  listCliProxyCodexFiles,
  listCliProxyRuntimeCredentials,
  pushAccountsToCliProxyApi
} from './integrations/cliProxyApi'
import { ProxySyncTarget, resolveProxySyncFlags } from './services/workspaceAutoRotate'

export interface TokenRefresherLogEntry {
  time: string
  level: 'info' | 'success' | 'error'
  email?: string
  message: string
}

export interface TokenRefresherRunSummary {
  scanned: number
  candidates: number
  proxyScanned?: number
  proxyCandidates?: number
  proxyCandidatesMissingVault?: number
  refreshed: number
  reloggedIn: number
  syncedNineRouter: number
  syncedCliProxyApi: number
  failed: number
  skippedCooldown: number
  cancelled: boolean
  message: string
}

export interface TokenRefresherStatus {
  enabled: boolean
  running: boolean
  checking: boolean
  intervalMinutes: number
  autoRefreshHours: number
  proxySyncTarget: ProxySyncTarget
  autoRelogin: boolean
  checkNineRouter401: boolean
  lastRunAt?: string
  nextRunAt?: string
  lastSummary?: TokenRefresherRunSummary
  recentLogs: TokenRefresherLogEntry[]
}

export type TokenRefresherEventBroadcaster = (channel: string, data: any) => void

const FAILED_RELOGIN_COOLDOWN_MS = 4 * 60 * 60 * 1000 // 4 giờ
const FAILED_OAUTH_REFRESH_COOLDOWN_MS = 2 * 60 * 60 * 1000 // 2 giờ
const MAX_RECENT_LOGS = 40
const normalizeEmail = (email: string): string => email.trim().toLowerCase()

export function computeTokenExpiresAtIso(
  accessToken: string,
  expiresInSec?: number,
  nowMs = Date.now()
): string {
  const jwt = decodeJwt(accessToken)
  if (typeof jwt.exp === 'number' && Number.isFinite(jwt.exp) && jwt.exp * 1000 > nowMs) {
    return new Date(jwt.exp * 1000).toISOString()
  }
  const fallbackSec =
    typeof expiresInSec === 'number' && Number.isFinite(expiresInSec) && expiresInSec > 0
      ? expiresInSec
      : 864000 // 10 ngày mặc định của OpenAI Codex OAuth
  return new Date(nowMs + fallbackSec * 1000).toISOString()
}

export function getAccountTokenExpiryMs(acc: Account): number | null {
  if (!acc.tokens?.accessToken) return null

  if (acc.tokens.expiresAt) {
    const t = new Date(acc.tokens.expiresAt).getTime()
    if (Number.isFinite(t)) return t
  }

  const jwt = decodeJwt(acc.tokens.accessToken)
  if (typeof jwt.exp === 'number' && Number.isFinite(jwt.exp)) {
    return jwt.exp * 1000
  }

  if (acc.tokens.lastRefresh) {
    const lastMs = new Date(acc.tokens.lastRefresh).getTime()
    if (Number.isFinite(lastMs)) {
      const expiresInMs = (acc.tokens.expiresIn || 864000) * 1000
      return lastMs + expiresInMs
    }
  }

  return null
}

export function isAccountTokenExpiring(
  acc: Account,
  thresholdMs: number,
  nowMs = Date.now()
): boolean {
  const expMs = getAccountTokenExpiryMs(acc)
  if (expMs === null) return false
  return expMs - nowMs < thresholdMs
}

export interface TokenRefresherDeps {
  getSettings?: () => Promise<AppSettings>
  listAccounts?: () => Promise<Account[]>
  upsertAccount?: (acc: Account) => Promise<void>
  refreshToken?: typeof refreshOAuthToken
  reloginWithBrowser?: (
    acc: Account,
    settings: AppSettings,
    onStep: (step: string) => void
  ) => Promise<{
    success: boolean
    tokens?: {
      access_token: string
      refresh_token?: string
      id_token?: string
      expires_in?: number
    }
    accountId?: string
    planType?: string
    error?: string
    webOnly?: boolean
  }>
  sendAlert?: typeof sendSeatAlert
  listNineRouterConnections?: typeof listNineRouterCodexConnections
  importNineRouter?: typeof importTo9Router
  listCliProxyFiles?: typeof listCliProxyCodexFiles
  listCliProxyRuntime?: typeof listCliProxyRuntimeCredentials
  pushCliProxy?: typeof pushAccountsToCliProxyApi
  onProxyQuotaDetected?: (emails: string[]) => void | Promise<void>
}

async function defaultReloginWithBrowser(
  acc: Account,
  settings: AppSettings,
  onStep: (step: string) => void,
  onSession?: (session: { browser: any; context: any } | null) => void
): Promise<{
  success: boolean
  tokens?: {
    access_token: string
    refresh_token?: string
    id_token?: string
    expires_in?: number
  }
  accountId?: string
  planType?: string
  error?: string
  webOnly?: boolean
}> {
  if (!acc.credential?.password) {
    return { success: false, error: 'Chưa lưu mật khẩu trong Vault' }
  }
  await callbackServer.start()
  let browserSession: any
  try {
    browserSession = await BrowserPool.createSession({
      headless: true,
      channel: settings.browserChannel === 'msedge' ? 'msedge' : 'chrome'
    })
    onSession?.(browserSession)
    const res = await runLoginFlow(
      browserSession.page,
      acc.email,
      acc.credential.password,
      acc.credential.totpSecret,
      onStep
    )
    return {
      success: res.success,
      tokens: res.tokens,
      accountId: res.accountId,
      planType: res.planType,
      error: res.error,
      webOnly: res.webOnly
    }
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) }
  } finally {
    onSession?.(null)
    if (browserSession) {
      await BrowserPool.safeClose(browserSession.browser, browserSession.context)
    }
  }
}

export class TokenRefresher {
  private timer: NodeJS.Timeout | null = null
  private checking = false
  private cancelled = false
  private activeBrowserSession: { browser: any; context: any } | null = null
  private lastRunAt?: string
  private nextRunAt?: string
  private lastSummary?: TokenRefresherRunSummary
  private recentLogs: TokenRefresherLogEntry[] = []
  private reloginCooldowns = new Map<string, number>()
  private oauthRefreshCooldowns = new Map<string, number>()
  private broadcaster: TokenRefresherEventBroadcaster | null = null
  private proxyQuotaTrigger?: (emails: string[]) => void | Promise<void>
  private deps: TokenRefresherDeps
  private stateLoaded = false

  constructor(deps: TokenRefresherDeps = {}) {
    this.deps = deps
  }

  private isPersistenceEnabled(): boolean {
    return !this.deps.getSettings
  }

  private getStateFilePath(): string {
    return path.join(getAppDataDir(), 'auto-heal-state.json')
  }

  private loadPersistedState(): void {
    if (this.stateLoaded || !this.isPersistenceEnabled()) return
    this.stateLoaded = true
    try {
      const filePath = this.getStateFilePath()
      if (!fs.existsSync(filePath)) return
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as any
      if (typeof parsed?.lastRunAt === 'string') this.lastRunAt = parsed.lastRunAt
      if (parsed?.lastSummary && typeof parsed.lastSummary === 'object') {
        this.lastSummary = parsed.lastSummary
      }
      if (Array.isArray(parsed?.recentLogs)) {
        this.recentLogs = parsed.recentLogs.slice(-MAX_RECENT_LOGS)
      }
      if (parsed?.oauthRefreshCooldowns && typeof parsed.oauthRefreshCooldowns === 'object') {
        for (const [email, until] of Object.entries(parsed.oauthRefreshCooldowns)) {
          if (typeof until === 'number' && Number.isFinite(until) && until > Date.now()) {
            this.oauthRefreshCooldowns.set(email, until)
          }
        }
      }
      if (parsed?.reloginCooldowns && typeof parsed.reloginCooldowns === 'object') {
        for (const [email, until] of Object.entries(parsed.reloginCooldowns)) {
          if (typeof until === 'number' && Number.isFinite(until) && until > Date.now()) {
            this.reloginCooldowns.set(email, until)
          }
        }
      }
    } catch {
      // Ignore corrupt state file
    }
  }

  private savePersistedState(): void {
    if (!this.isPersistenceEnabled()) return
    try {
      const filePath = this.getStateFilePath()
      const dir = path.dirname(filePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      fs.writeFileSync(
        filePath,
        JSON.stringify(
          {
            lastRunAt: this.lastRunAt,
            lastSummary: this.lastSummary,
            recentLogs: this.recentLogs.slice(-MAX_RECENT_LOGS),
            oauthRefreshCooldowns: Object.fromEntries(
              [...this.oauthRefreshCooldowns.entries()].filter(([, until]) => until > Date.now())
            ),
            reloginCooldowns: Object.fromEntries(
              [...this.reloginCooldowns.entries()].filter(([, until]) => until > Date.now())
            )
          },
          null,
          2
        ),
        'utf-8'
      )
    } catch {
      // Ignore disk write failure
    }
  }

  public setEventBroadcaster(fn: TokenRefresherEventBroadcaster | null): void {
    this.broadcaster = fn
  }

  public setProxyQuotaTrigger(fn: ((emails: string[]) => void | Promise<void>) | undefined): void {
    this.proxyQuotaTrigger = fn
  }

  private emit(channel: string, data: any): void {
    if (this.broadcaster) {
      try {
        this.broadcaster(channel, data)
      } catch {}
    }
  }

  private log(level: 'info' | 'success' | 'error', message: string, email?: string): void {
    const entry: TokenRefresherLogEntry = {
      time: new Date().toISOString(),
      level,
      email,
      message
    }
    this.recentLogs = [...this.recentLogs.slice(-(MAX_RECENT_LOGS - 1)), entry]
    const prefix = email ? `[TokenRefresher][${email}]` : '[TokenRefresher]'
    if (level === 'error') {
      console.warn(`${prefix} ${message}`)
    } else {
      console.log(`${prefix} ${message}`)
    }
    this.savePersistedState()
    this.emit('tokenRefresher:log', entry)
  }

  // Kết quả đáng báo: ghi log và gửi Telegram, chống lặp theo account + loại sự kiện.
  private report(level: 'success' | 'error', message: string, kind: string, email?: string): void {
    this.log(level, message, email)
    const send = this.deps.sendAlert || (this.isPersistenceEnabled() ? sendSeatAlert : undefined)
    const text = `${level === 'success' ? '✅' : '❌'} ${email ? `${email}: ` : ''}${message}`
    send?.(text, Date.now(), 'Auto-Heal', `${email || ''}:${kind}`).catch(() => {})
  }

  private async getSettings(): Promise<AppSettings> {
    return this.deps.getSettings ? this.deps.getSettings() : settingsManager.get()
  }

  public async getStatus(): Promise<TokenRefresherStatus> {
    this.loadPersistedState()
    const settings = await this.getSettings()
    const intervalMinutes = Math.max(1, Math.min(1440, Number(settings.autoRefreshIntervalMinutes || 1)))
    return {
      enabled: Boolean(settings.enableAutoRefresh),
      running: Boolean(this.timer),
      checking: this.checking,
      intervalMinutes,
      autoRefreshHours: Number(settings.autoRefreshHours || 120),
      proxySyncTarget: settings.autoRefreshProxySyncTarget || 'none',
      autoRelogin: settings.autoRefreshAutoRelogin !== false,
      checkNineRouter401: settings.autoRefreshCheckNineRouter401 !== false,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
      lastSummary: this.lastSummary,
      recentLogs: [...this.recentLogs]
    }
  }

  private async broadcastStatus(): Promise<void> {
    const st = await this.getStatus().catch(() => null)
    if (st) {
      this.emit('tokenRefresher:status', st)
    }
  }

  public async start(): Promise<void> {
    this.loadPersistedState()
    if (this.timer) return
    const settings = await this.getSettings()
    if (!settings.enableAutoRefresh) {
      this.nextRunAt = undefined
      console.log(
        '[TokenRefresher] Auto-Heal & làm mới token ngầm đang TẮT (Chỉ chạy khi bật trong Cài đặt hoặc bấm chạy thủ công).'
      )
      await this.broadcastStatus()
      return
    }

    const intervalMinutes = Math.max(1, Math.min(1440, Number(settings.autoRefreshIntervalMinutes || 1)))
    const intervalMs = intervalMinutes * 60 * 1000
    this.nextRunAt = new Date(Date.now() + intervalMs).toISOString()

    this.timer = setInterval(() => {
      this.nextRunAt = new Date(Date.now() + intervalMs).toISOString()
      this.checkAndRefreshExpiring().catch((err) => {
        this.report('error', `Lỗi chu kỳ quét ngầm: ${err?.message || String(err)}`, 'cycle')
      })
    }, intervalMs)

    this.log(
      'info',
      `Đã bật Auto-Heal ngầm (quét mỗi ${intervalMinutes} phút, làm mới trước hạn ${settings.autoRefreshHours || 120}h, đồng bộ: ${settings.autoRefreshProxySyncTarget || 'none'})`
    )
    await this.broadcastStatus()
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.nextRunAt = undefined
  }

  public async reconfigure(): Promise<TokenRefresherStatus> {
    this.stop()
    await this.start()
    return await this.getStatus()
  }

  public cancel(): void {
    this.stop()
    if (this.checking) {
      this.cancelled = true
      const session = this.activeBrowserSession
      if (session) {
        this.activeBrowserSession = null
        BrowserPool.safeClose(session.browser, session.context).catch(() => {})
      }
      this.log('info', 'Đã nhận lệnh dừng phiên quét Auto-Heal hiện tại...')
    }
    this.broadcastStatus().catch(() => {})
  }

  public isChecking(): boolean {
    return this.checking
  }

  private async syncAccountToProxies(
    acc: Account,
    settings: AppSettings
  ): Promise<{ nineRouter: boolean; cliProxyApi: boolean; details: string[] }> {
    const target: ProxySyncTarget = settings.autoRefreshProxySyncTarget || 'none'
    const { autoSyncNineRouter, autoSyncCliProxyApi } = resolveProxySyncFlags({
      proxySyncTarget: target
    })

    const details: string[] = []
    let synced9r = false
    let syncedCpa = false
    if (acc.tokens?.webOnly) return { nineRouter: false, cliProxyApi: false, details }

    if (autoSyncNineRouter && acc.tokens?.accessToken) {
      const expMs = getAccountTokenExpiryMs(acc)
      const expiresInSec =
        expMs && expMs > Date.now()
          ? Math.max(3600, Math.floor((expMs - Date.now()) / 1000))
          : acc.tokens.expiresIn || 864000

      const conn = buildNineRouterConnection(
        acc.tokens.accessToken,
        acc.tokens.refreshToken,
        acc.tokens.idToken,
        expiresInSec,
        {
          email: acc.email,
          accountId: acc.chatgptAccountId,
          planType: acc.planType
        }
      )
      const importer = this.deps.importNineRouter || importTo9Router
      const res = await importer(conn, settings.nineRouterPort || 20128, {
        replaceExisting: true
      })
      if (res.success) {
        synced9r = true
        details.push('9router')
      } else {
        this.report('error', `Đẩy sang 9router thất bại: ${res.error || 'unknown'}`, 'push-9router', acc.email)
      }
    }

    if (autoSyncCliProxyApi && acc.tokens?.accessToken) {
      const pusher = this.deps.pushCliProxy || pushAccountsToCliProxyApi
      const res = pusher([acc], settings.cliProxyAuthDir, {
        createDirIfMissing: false,
        deduplicateByEmail: true
      })
      if (res.success) {
        syncedCpa = true
        details.push('CLIProxyAPI')
      } else {
        this.report('error', `Đẩy sang CLIProxyAPI thất bại: ${res.error || 'unknown'}`, 'push-cpa', acc.email)
      }
    }

    return { nineRouter: synced9r, cliProxyApi: syncedCpa, details }
  }

  public async checkAndRefreshExpiring(options?: {
    force?: boolean
    ignoreCooldown?: boolean
  }): Promise<TokenRefresherRunSummary> {
    const settings = await this.getSettings()
    if (!options?.force && !settings.enableAutoRefresh) {
      return {
        scanned: 0,
        candidates: 0,
        refreshed: 0,
        reloggedIn: 0,
        syncedNineRouter: 0,
        syncedCliProxyApi: 0,
        failed: 0,
        skippedCooldown: 0,
        cancelled: false,
        message: 'Auto-Heal đang tắt'
      }
    }

    if (this.checking) {
      return {
        scanned: 0,
        candidates: 0,
        refreshed: 0,
        reloggedIn: 0,
        syncedNineRouter: 0,
        syncedCliProxyApi: 0,
        failed: 0,
        skippedCooldown: 0,
        cancelled: false,
        message: 'Đang có phiên quét Auto-Heal khác đang chạy'
      }
    }

    this.checking = true
    this.cancelled = false
    this.lastRunAt = new Date().toISOString()
    await this.broadcastStatus()

    const thresholdMs = Math.max(1, Number(settings.autoRefreshHours || 120)) * 60 * 60 * 1000
    const now = Date.now()
    const proxySyncTarget: ProxySyncTarget = settings.autoRefreshProxySyncTarget || 'none'
    const { autoSyncNineRouter, autoSyncCliProxyApi } = resolveProxySyncFlags({ proxySyncTarget })
    const allowAutoRelogin = settings.autoRefreshAutoRelogin !== false
    const checkNineRouter401 = settings.autoRefreshCheckNineRouter401 !== false
    // Chỉ quét proxy khớp với đích đồng bộ đã chọn (chỉ khi target = 'none' mới quét cả 2 để phát hiện lỗi)
    const scanNineRouter =
      checkNineRouter401 && (proxySyncTarget === 'none' || autoSyncNineRouter)
    const scanCliProxyFiles = autoSyncCliProxyApi
    const scanCliProxyRuntime =
      checkNineRouter401 && (proxySyncTarget === 'none' || autoSyncCliProxyApi)

    let scanned = 0
    let candidates = 0
    let proxyScanned = 0
    let proxyCandidates = 0
    let proxyCandidatesMissingVault = 0
    let refreshed = 0
    let reloggedIn = 0
    let syncedNineRouter = 0
    let syncedCliProxyApi = 0
    let failed = 0
    let skippedCooldown = 0

    try {
      // 1. Quét 9router để phát hiện sớm các connection bị 401 / auth_unavailable / sắp hết hạn
      const nineRouterBadMap = new Map<string, string>()
      const proxyEmails = new Set<string>()
      let proxySourceAvailable = false
      if (scanNineRouter) {
        const list9r = this.deps.listNineRouterConnections || listNineRouterCodexConnections
        const nr = await list9r(settings.nineRouterPort || 20128)
        if (nr.available) {
          proxySourceAvailable = true
          for (const conn of nr.connections) {
            const emailKey = normalizeEmail(conn.email)
            proxyEmails.add(emailKey)
            if (isNineRouterQuotaFailure(conn)) {
              nineRouterBadMap.set(emailKey, `9router báo hết quota (${conn.lastError || conn.testStatus})`)
              continue
            }
            if (isNineRouterAuthFailure(conn)) {
              nineRouterBadMap.set(emailKey, `9router lỗi xác thực (${conn.lastError || conn.testStatus})`)
              continue
            }
            if (conn.expiresAt) {
              const expMs = new Date(conn.expiresAt).getTime()
              if (Number.isFinite(expMs) && expMs - now < thresholdMs) {
                nineRouterBadMap.set(emailKey, '9router token sắp hết hạn')
              }
            }
          }
        }
      }

      // 2. Quét CLIProxyAPI (cả file auth-dir trên đĩa lẫn runtime /v8/management/credentials để bắt 401 realtime)
      const cpaBadMap = new Map<string, string>()
      // Người dùng chủ động tắt trên CLIProxyAPI: không phải lỗi, không refresh và không đẩy lại
      const cpaDisabled = new Set<string>()
      if (scanCliProxyFiles || scanCliProxyRuntime) {
        if (scanCliProxyFiles) {
          const listCpa = this.deps.listCliProxyFiles || listCliProxyCodexFiles
          const cpa = listCpa(settings.cliProxyAuthDir)
          if (cpa.available) {
            proxySourceAvailable = true
            for (const f of cpa.files) {
              const emailKey = normalizeEmail(f.email)
              proxyEmails.add(emailKey)
              if (f.disabled) {
                cpaDisabled.add(emailKey)
                continue
              }
              if (!f.hasRefreshToken) {
                cpaBadMap.set(emailKey, 'CLIProxyAPI thiếu refresh_token')
                continue
              }
              if (f.expired) {
                const expMs = new Date(f.expired).getTime()
                if (Number.isFinite(expMs) && expMs - now < thresholdMs) {
                  cpaBadMap.set(emailKey, 'CLIProxyAPI token sắp hết hạn')
                }
              }
            }
          }
        }

        if (scanCliProxyRuntime) {
          const listCpaRuntime = this.deps.listCliProxyRuntime || listCliProxyRuntimeCredentials
          const runtime = await listCpaRuntime(settings.cliProxyAuthDir)
          if (runtime.available) {
            proxySourceAvailable = true
            for (const cred of runtime.credentials) {
              const emailKey = normalizeEmail(cred.email)
              proxyEmails.add(emailKey)
              if (cred.disabled) {
                cpaDisabled.add(emailKey)
                continue
              }
              if (isCliProxyQuotaFailure(cred)) {
                cpaBadMap.set(emailKey, `CLIProxyAPI báo hết quota (${cred.statusMessage || cred.status})`)
                continue
              }
              if (isCliProxyAuthFailure(cred)) {
                cpaBadMap.set(
                  emailKey,
                  `CLIProxyAPI lỗi xác thực (${cred.statusMessage || cred.status})`
                )
                continue
              }
              if (cred.expired) {
                const expMs = new Date(cred.expired).getTime()
                if (Number.isFinite(expMs) && expMs - now < thresholdMs) {
                  cpaBadMap.set(emailKey, 'CLIProxyAPI token sắp hết hạn')
                }
              }
            }
          }
        }
      }

      const listAccs = this.deps.listAccounts || (() => vault.list())
      const upsertAcc = this.deps.upsertAccount || ((a: Account) => vault.upsert(a))
      const doRefresh = this.deps.refreshToken || refreshOAuthToken
      const doRelogin =
        this.deps.reloginWithBrowser ||
        ((acc: Account, s: AppSettings, onStep: (step: string) => void) =>
          defaultReloginWithBrowser(acc, s, onStep, (session) => {
            this.activeBrowserSession = session
            if (session && this.cancelled) {
              this.activeBrowserSession = null
              BrowserPool.safeClose(session.browser, session.context).catch(() => {})
            }
          }))

      for (const email of cpaDisabled) {
        cpaBadMap.delete(email)
        nineRouterBadMap.delete(email)
      }

      const allAccounts = await listAccs()
      const accounts = proxySourceAvailable
        ? allAccounts.filter((acc) => proxyEmails.has(normalizeEmail(acc.email)))
        : allAccounts
      proxyScanned = proxySourceAvailable ? proxyEmails.size : accounts.length
      scanned = proxyScanned

      const quotaEmails = [...new Set([...nineRouterBadMap.keys(), ...cpaBadMap.keys()])].filter((email) =>
        (nineRouterBadMap.get(email) || cpaBadMap.get(email) || '').toLowerCase().includes('quota')
      )
      if (quotaEmails.length > 0) {
        await this.deps.onProxyQuotaDetected?.(quotaEmails)
        await this.proxyQuotaTrigger?.(quotaEmails)
      }

      // Hết quota không phải lỗi token: không có gì để chữa, chỉ chờ reset. Đổi seat tự lo cho thành viên Workspace.
      const outOfQuota = new Set(
        [...nineRouterBadMap.keys(), ...cpaBadMap.keys()].filter((email) =>
          (nineRouterBadMap.get(email) || cpaBadMap.get(email) || '').includes('báo hết quota')
        )
      )
      const toHeal: Array<{ acc: Account; reason: string }> = []
      const proxyCandidateEmails = new Set<string>(
        [...nineRouterBadMap.keys(), ...cpaBadMap.keys()].filter((email) => !outOfQuota.has(email))
      )
      proxyCandidates = proxySourceAvailable ? proxyCandidateEmails.size : 0
      proxyCandidatesMissingVault = proxySourceAvailable
        ? [...proxyCandidateEmails].filter(
            (email) => !allAccounts.some((acc) => normalizeEmail(acc.email) === email)
          ).length
        : 0
      for (const acc of accounts) {
        // Đăng nhập lại account chỉ có session web không chữa được proxy, tránh lặp mỗi phút.
        if (acc.tokens?.webOnly) continue
        const emailKey = normalizeEmail(acc.email)
        if (outOfQuota.has(emailKey)) continue
        const nrReason = nineRouterBadMap.get(emailKey)
        const cpaReason = cpaBadMap.get(emailKey)
        const vaultExpired = acc.status === 'expired'
        const vaultExpiring = Boolean(acc.tokens?.accessToken) && isAccountTokenExpiring(acc, thresholdMs, now)
        const reason = proxySourceAvailable
          ? nrReason || cpaReason || ''
          : nrReason ||
            cpaReason ||
            (vaultExpired ? 'Vault đang ở trạng thái hết hạn' : vaultExpiring ? 'Token trong Vault sắp hết hạn' : '')

        if (reason) {
          toHeal.push({ acc, reason })
        }
      }

      candidates = proxySourceAvailable ? proxyCandidates : toHeal.length
      if (candidates === 0) {
        const msg = outOfQuota.size
          ? `Đã quét ${scanned} tài khoản: token đều ổn, ${outOfQuota.size} acc đang hết quota chờ reset (${[...outOfQuota].join(', ')}).`
          : `Đã quét ${scanned} tài khoản: tất cả token đều còn hạn và khoẻ mạnh.`
        this.log('info', msg)
        const summary: TokenRefresherRunSummary = {
          scanned,
          candidates: 0,
          proxyScanned,
          proxyCandidates,
          proxyCandidatesMissingVault,
          refreshed: 0,
          reloggedIn: 0,
          syncedNineRouter: 0,
          syncedCliProxyApi: 0,
          failed: 0,
          skippedCooldown: 0,
          cancelled: false,
          message: msg
        }
        this.lastSummary = summary
        return summary
      }

      const missingVaultNote =
        proxyCandidatesMissingVault > 0
          ? ` (${proxyCandidatesMissingVault} lỗi proxy không có trong Vault, không thể tự đăng nhập lại)`
          : ''
      this.log(
        'info',
        `Phát hiện ${candidates}/${scanned} tài khoản proxy cần xử lý${missingVaultNote}...`
      )

      for (const { acc, reason } of toHeal) {
        if (this.cancelled) break

        const emailKey = normalizeEmail(acc.email)
        let healed = false
        let lastErr = ''

        // Lớp 1: Thử OAuth Refresh nhanh (~1 giây) nếu có refresh_token
        if (acc.tokens?.refreshToken) {
          const oauthCooldownUntil = this.oauthRefreshCooldowns.get(emailKey) || 0
          if (!options?.ignoreCooldown && oauthCooldownUntil > Date.now()) {
            skippedCooldown++
            const remainMin = Math.max(1, Math.ceil((oauthCooldownUntil - Date.now()) / 60000))
            lastErr = `OAuth Refresh đang cooldown (còn ~${remainMin} phút)`
            this.log('info', `${lastErr}, bỏ qua lần gọi OAuth`, acc.email)
          } else {
            this.log('info', `${reason} → Đang thử OAuth Refresh...`, acc.email)
            const res = await doRefresh(acc.tokens.refreshToken)

            if (res.tokens?.access_token) {
              const nowIso = new Date().toISOString()
              const jwtInfo = decodeJwt(res.tokens.access_token)
              acc.tokens.accessToken = res.tokens.access_token
              if (res.tokens.refresh_token) {
                acc.tokens.refreshToken = res.tokens.refresh_token
              }
              if (res.tokens.id_token) {
                acc.tokens.idToken = res.tokens.id_token
              }
              acc.tokens.expiresIn = res.tokens.expires_in || acc.tokens.expiresIn || 864000
              acc.tokens.expiresAt = computeTokenExpiresAtIso(
                res.tokens.access_token,
                res.tokens.expires_in
              )
              acc.tokens.lastRefresh = nowIso
              acc.status = 'ok'
              acc.lastError = undefined
              if (jwtInfo.accountId) acc.chatgptAccountId = jwtInfo.accountId
              if (jwtInfo.planType) acc.planType = jwtInfo.planType
              acc.updatedAt = nowIso

              await upsertAcc(acc)
              this.oauthRefreshCooldowns.delete(emailKey)
              this.reloginCooldowns.delete(emailKey)

              const synced = await this.syncAccountToProxies(acc, settings)
              if (synced.nineRouter) syncedNineRouter++
              if (synced.cliProxyApi) syncedCliProxyApi++

              refreshed++
              healed = true
              const syncNote =
                synced.details.length > 0 ? ` • Đã đồng bộ sang ${synced.details.join(' & ')}` : ''
              this.report('success', `Làm mới OAuth thành công${syncNote}`, 'ok', acc.email)
            } else {
              lastErr = res.error || 'OAuth Refresh thất bại'
              this.oauthRefreshCooldowns.set(
                emailKey,
                Date.now() + FAILED_OAUTH_REFRESH_COOLDOWN_MS
              )
              this.log('error', `OAuth Refresh thất bại: ${lastErr} (nghỉ 2h trước khi thử lại)`, acc.email)
            }
          }
        } else {
          lastErr = 'Không có refresh_token trong Vault'
        }

        if (healed || this.cancelled) continue

        // Lớp 2: Refresh thất bại / bị OpenAI thu hồi → Tự động chạy Playwright đăng nhập lại
        if (!allowAutoRelogin) {
          acc.status = 'expired'
          acc.lastError = lastErr
          acc.updatedAt = new Date().toISOString()
          await upsertAcc(acc)
          failed++
          this.report('error', `Refresh thất bại (${lastErr}) — Auto Re-Login đang tắt`, 'fail', acc.email)
          continue
        }

        if (!acc.credential?.password) {
          acc.status = 'expired'
          acc.lastError = `${lastErr} (chưa lưu mật khẩu để tự đăng nhập lại)`
          acc.updatedAt = new Date().toISOString()
          await upsertAcc(acc)
          failed++
          this.report('error', `Không thể tự đăng nhập lại: chưa lưu mật khẩu trong Vault`, 'fail', acc.email)
          continue
        }

        const cooldownUntil = this.reloginCooldowns.get(emailKey) || 0
        if (!options?.ignoreCooldown && cooldownUntil > Date.now()) {
          skippedCooldown++
          const remainMin = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 60000))
          this.log('info', `Đang trong cooldown lỗi đăng nhập (còn ~${remainMin} phút), bỏ qua lượt này`, acc.email)
          continue
        }

        this.log(
          'info',
          `Refresh thất bại (${lastErr}) → Tự động mở Playwright đăng nhập lại...`,
          acc.email
        )

        const loginRes = await doRelogin(acc, settings, (stepText) => {
          this.emit('accounts:reloginProgress', {
            id: acc.id,
            email: acc.email,
            step: `[Auto-Heal] ${stepText}`
          })
        })

        if (this.cancelled) break

        if (loginRes.success && loginRes.tokens?.access_token) {
          const nowIso = new Date().toISOString()
          const jwtInfo = decodeJwt(loginRes.tokens.access_token)
          acc.tokens = {
            webOnly: loginRes.webOnly,
            accessToken: loginRes.tokens.access_token,
            refreshToken: loginRes.tokens.refresh_token,
            idToken: loginRes.tokens.id_token,
            expiresIn: loginRes.tokens.expires_in || 864000,
            expiresAt: computeTokenExpiresAtIso(
              loginRes.tokens.access_token,
              loginRes.tokens.expires_in
            ),
            lastRefresh: nowIso
          }
          acc.status = 'ok'
          acc.lastError = undefined
          if (loginRes.accountId || jwtInfo.accountId) {
            acc.chatgptAccountId = loginRes.accountId || jwtInfo.accountId
          }
          if (loginRes.planType || jwtInfo.planType) {
            acc.planType = loginRes.planType || jwtInfo.planType
          }
          acc.updatedAt = nowIso

          await upsertAcc(acc)
          this.oauthRefreshCooldowns.delete(emailKey)
          this.reloginCooldowns.delete(emailKey)

          const synced = await this.syncAccountToProxies(acc, settings)
          if (synced.nineRouter) syncedNineRouter++
          if (synced.cliProxyApi) syncedCliProxyApi++

          const syncNote =
            synced.details.length > 0 ? ` • Đã đồng bộ sang ${synced.details.join(' & ')}` : ''
          if (acc.tokens.webOnly) {
            failed++
            this.report('error', 'Dính phone verify: chỉ lưu được session web, proxy chưa được chữa', 'fail', acc.email)
          } else {
            reloggedIn++
            this.report('success', `Hồi sinh thành công bằng Auto Re-Login${syncNote}`, 'ok', acc.email)
          }
        } else {
          const errMsg = loginRes.error || 'Auto Re-Login thất bại'
          this.reloginCooldowns.set(emailKey, Date.now() + FAILED_RELOGIN_COOLDOWN_MS)
          acc.status = 'expired'
          acc.lastError = errMsg
          acc.updatedAt = new Date().toISOString()
          await upsertAcc(acc)
          failed++
          this.report('error', `Auto Re-Login thất bại: ${errMsg} (nghỉ 4h trước khi thử lại)`, 'fail', acc.email)
        }
      }

      const parts = [
        `Quét ${scanned} acc proxy (${candidates} lỗi proxy, xử lý được ${toHeal.length})`,
        proxyCandidatesMissingVault > 0 ? `Thiếu Vault: ${proxyCandidatesMissingVault}` : null,
        refreshed > 0 ? `Refresh: ${refreshed}` : null,
        reloggedIn > 0 ? `Re-login: ${reloggedIn}` : null,
        syncedNineRouter > 0 ? `Đẩy 9router: ${syncedNineRouter}` : null,
        syncedCliProxyApi > 0 ? `Đẩy CPA: ${syncedCliProxyApi}` : null,
        failed > 0 ? `Lỗi: ${failed}` : null,
        skippedCooldown > 0 ? `Cooldown: ${skippedCooldown}` : null,
        this.cancelled ? 'Đã dừng giữa chừng' : null
      ].filter(Boolean)

      const summary: TokenRefresherRunSummary = {
        scanned,
        candidates,
        proxyScanned,
        proxyCandidates,
        proxyCandidatesMissingVault,
        refreshed,
        reloggedIn,
        syncedNineRouter,
        syncedCliProxyApi,
        failed,
        skippedCooldown,
        cancelled: this.cancelled,
        message: parts.join(' | ')
      }
      this.lastSummary = summary
      this.log(failed > 0 && refreshed + reloggedIn === 0 ? 'error' : 'success', summary.message)
      return summary
    } finally {
      this.checking = false
      const wasCancelled = this.cancelled
      this.cancelled = false
      this.savePersistedState()
      await this.broadcastStatus()
      this.emit('tokenRefresher:done', {
        summary: this.lastSummary,
        cancelled: wasCancelled
      })
    }
  }
}

export const tokenRefresher = new TokenRefresher()
