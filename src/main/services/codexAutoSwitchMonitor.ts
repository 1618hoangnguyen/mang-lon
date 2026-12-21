import { Account, AppSettings } from '../store/models'
import { settingsManager } from '../store/settings'
import { vault } from '../store/vault'
import {
  getCurrentCodexEmail,
  restartRunningCodexAppServers,
  useAccountForCodex
} from '../codexSwitch'
import { decodeJwt, refreshOAuthToken } from '../oauth/client'
import { callbackServer } from '../oauth/callbackServer'
import { BrowserPool } from '../automation/browserPool'
import { runLoginFlow } from '../automation/loginFlow'
import {
  autoSwitchCodexBestQuota,
  fetchAccountQuota,
  getMaxQuotaUsedPercent,
  isQuotaExhausted
} from './quotaClient'
import {
  CodexSessionLimitSignal,
  CodexSessionLimitWatcher
} from './codexSessionWatcher'

export interface CodexAutoSwitchStatus {
  enabled: boolean
  running: boolean
  checking: boolean
  watchingSessions: boolean
  intervalMinutes: number
  thresholdPercent: number
  lastRunAt?: string
  nextRunAt?: string
  lastMessage?: string
  lastSwitchedTo?: string
}

export type CodexAutoSwitchBroadcaster = (channel: string, data: any) => void

export interface CodexAutoSwitchDeps {
  getSettings?: () => Promise<AppSettings>
  getCurrentEmail?: () => string | null
  listAccounts?: () => Promise<Account[]>
  upsertAccount?: (acc: Account) => Promise<void>
  fetchQuota?: typeof fetchAccountQuota
  refreshToken?: typeof refreshOAuthToken
  reloginAccount?: (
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
  autoSwitch?: typeof autoSwitchCodexBestQuota
  useAccount?: typeof useAccountForCodex
  restartCodex?: typeof restartRunningCodexAppServers
  getOwnerAccountId?: () => string | undefined
  isWorkspaceMonitorRunning?: () => boolean
  onSwitched?: (
    email: string,
    info?: { fromEmail?: string | null; toOwnerFallback?: boolean }
  ) => void | Promise<void>
  onQuotaExhausted?: (emails: string[]) => void | Promise<void>
  sessionWatcher?: Pick<CodexSessionLimitWatcher, 'start' | 'stop' | 'markSwitchedNow'> & {
    isRunning?: () => boolean
  }
  disableSessionWatcher?: boolean
}

const SEAT_RELOGIN_COOLDOWN_MS = 30 * 60 * 1000

async function defaultReloginSeat(
  acc: Account,
  settings: AppSettings,
  onStep: (step: string) => void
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
  let session: any
  try {
    session = await BrowserPool.createSession({
      headless: true,
      channel: settings.browserChannel === 'msedge' ? 'msedge' : 'chrome'
    })
    const res = await runLoginFlow(
      session.page,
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
    if (session) {
      await BrowserPool.safeClose(session.browser, session.context)
    }
  }
}

export class CodexAutoSwitchMonitor {
  private timer: NodeJS.Timeout | null = null
  private watcher: (Pick<CodexSessionLimitWatcher, 'start' | 'stop' | 'markSwitchedNow'> & {
    isRunning?: () => boolean
  }) | null = null
  private checking = false
  private currentThresholdPercent = 95
  private lastRunAt?: string
  private nextRunAt?: string
  private lastMessage?: string
  private lastSwitchedTo?: string
  private pendingReadySeat: { email: string; tokenHealed: boolean } | null = null
  private reloginCooldowns = new Map<string, number>()
  private reloggingEmails = new Set<string>()
  private broadcaster: CodexAutoSwitchBroadcaster | null = null
  private quotaExhaustedTrigger: ((emails: string[]) => void | Promise<void>) | null = null
  private ownerAccountResolver: (() => string | undefined) | null = null
  private workspaceMonitorRunningChecker: (() => boolean) | null = null

  constructor(private deps: CodexAutoSwitchDeps = {}) {}

  public setEventBroadcaster(fn: CodexAutoSwitchBroadcaster | null): void {
    this.broadcaster = fn
  }

  public setQuotaExhaustedTrigger(fn: ((emails: string[]) => void | Promise<void>) | null): void {
    this.quotaExhaustedTrigger = fn
  }

  public setOwnerAccountResolver(fn: (() => string | undefined) | null): void {
    this.ownerAccountResolver = fn
  }

  public setWorkspaceMonitorRunningChecker(fn: (() => boolean) | null): void {
    this.workspaceMonitorRunningChecker = fn
  }

  private isWorkspaceRotateActive(): boolean {
    if (this.workspaceMonitorRunningChecker) return this.workspaceMonitorRunningChecker()
    if (this.deps.isWorkspaceMonitorRunning) return this.deps.isWorkspaceMonitorRunning()
    return false
  }

  private emit(channel: string, data: any): void {
    if (!this.broadcaster) return
    try {
      this.broadcaster(channel, data)
    } catch {}
  }

  private emitLog(
    level: 'info' | 'success' | 'error',
    message: string,
    email?: string
  ): void {
    this.emit('codex:log', {
      time: new Date().toISOString(),
      level,
      email,
      message
    })
  }

  private async notifyQuotaExhausted(emails: string[]): Promise<void> {
    if (emails.length === 0) return
    try {
      await this.deps.onQuotaExhausted?.(emails)
    } catch (err: any) {
      console.warn('[CodexAutoSwitch] onQuotaExhausted error:', err?.message || err)
    }
    try {
      await this.quotaExhaustedTrigger?.(emails)
    } catch (err: any) {
      console.warn('[CodexAutoSwitch] quotaExhaustedTrigger error:', err?.message || err)
    }
  }

  private resolveOwnerEmail(accounts: Account[]): string | undefined {
    const ownerId = this.ownerAccountResolver?.() || this.deps.getOwnerAccountId?.()
    if (!ownerId) return undefined
    return accounts.find((a) => a.id === ownerId)?.email
  }

  private async getSettings(): Promise<AppSettings> {
    return this.deps.getSettings ? this.deps.getSettings() : settingsManager.get()
  }

  public async getStatus(): Promise<CodexAutoSwitchStatus> {
    const settings = await this.getSettings()
    const intervalMinutes = Math.max(
      1,
      Math.min(120, Number(settings.autoSwitchCodexIntervalMinutes || 5))
    )
    const thresholdPercent = Math.max(
      50,
      Math.min(100, Number(settings.autoSwitchCodexThresholdPercent || 95))
    )
    return {
      enabled: Boolean(settings.autoSwitchCodexEnabled),
      running: Boolean(this.timer),
      checking: this.checking,
      watchingSessions: Boolean(this.watcher?.isRunning ? this.watcher.isRunning() : this.watcher),
      intervalMinutes,
      thresholdPercent,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
      lastMessage: this.lastMessage,
      lastSwitchedTo: this.lastSwitchedTo
    }
  }

  private async broadcastStatus(): Promise<void> {
    const st = await this.getStatus().catch(() => null)
    if (st) this.emit('codexAutoSwitch:status', st)
  }

  private startSessionWatcher(): void {
    if (this.deps.disableSessionWatcher) return
    if (this.deps.sessionWatcher) {
      this.watcher = this.deps.sessionWatcher
      this.watcher.start()
      return
    }
    // Trong unit test mock getSettings mà không truyền sessionWatcher thì không watch ~/.codex thật
    if (this.deps.getSettings) return

    this.watcher = new CodexSessionLimitWatcher({
      getThresholdPercent: () => this.currentThresholdPercent,
      onLimitDetected: (signal) => this.handleSessionLimitSignal(signal)
    })
    this.watcher.start()
  }

  private async handleSessionLimitSignal(signal: CodexSessionLimitSignal): Promise<void> {
    const getCur = this.deps.getCurrentEmail || getCurrentCodexEmail
    const currentEmail = getCur() || undefined
    console.log(`[CodexAutoSwitch] ${signal.reason} — kiểm tra và đổi acc ngay`)
    this.emitLog('error', `${signal.reason} → kiểm tra và đổi tài khoản Codex ngay...`, currentEmail)
    await this.checkOnce({ reason: signal.reason })
  }

  public async start(): Promise<void> {
    if (this.timer) return
    const settings = await this.getSettings()
    if (!settings.autoSwitchCodexEnabled) {
      this.nextRunAt = undefined
      await this.broadcastStatus()
      return
    }

    const intervalMinutes = Math.max(
      1,
      Math.min(120, Number(settings.autoSwitchCodexIntervalMinutes || 5))
    )
    this.currentThresholdPercent = Math.max(
      50,
      Math.min(100, Number(settings.autoSwitchCodexThresholdPercent || 95))
    )
    const intervalMs = intervalMinutes * 60 * 1000
    this.nextRunAt = new Date(Date.now() + intervalMs).toISOString()

    this.timer = setInterval(() => {
      this.nextRunAt = new Date(Date.now() + intervalMs).toISOString()
      this.checkOnce().catch((err) => {
        console.warn('[CodexAutoSwitch] Background tick error:', err?.message || err)
      })
    }, intervalMs)

    this.startSessionWatcher()

    const startMsg = `Đã bật tự động đổi Codex CLI (theo dõi session realtime + kiểm tra mỗi ${intervalMinutes} phút, ngưỡng ${this.currentThresholdPercent}%)`
    console.log(`[CodexAutoSwitch] ${startMsg}`)
    this.emitLog('info', startMsg)
    await this.broadcastStatus()
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.watcher) {
      this.watcher.stop()
      this.watcher = null
    }
    this.nextRunAt = undefined
  }

  public async reconfigure(): Promise<CodexAutoSwitchStatus> {
    this.stop()
    await this.start()
    return await this.getStatus()
  }

  private async drainPendingReadySeat(): Promise<void> {
    while (this.pendingReadySeat) {
      const next = this.pendingReadySeat
      this.pendingReadySeat = null
      const settings = await this.getSettings().catch(() => null)
      if (!settings?.autoSwitchCodexEnabled) return
      this.checking = true
      this.lastRunAt = new Date().toISOString()
      await this.broadcastStatus()
      try {
        await this.processSeatReady(next.email, settings, { tokenHealed: next.tokenHealed })
      } catch (err: any) {
        console.warn('[CodexAutoSwitch] Deferred handleSeatReady error:', err?.message || err)
      } finally {
        this.checking = false
        await this.broadcastStatus()
      }
    }
  }

  private scheduleStandaloneSeatRelogin(acc: Account, settings: AppSettings): void {
    const emailLower = acc.email.toLowerCase()
    if (!acc.credential?.password) return
    if (this.reloggingEmails.has(emailLower)) return
    const cooldownUntil = this.reloginCooldowns.get(emailLower) || 0
    if (cooldownUntil > Date.now()) return

    this.reloggingEmails.add(emailLower)
    const doRelogin = this.deps.reloginAccount || defaultReloginSeat
    const upsertAcc = this.deps.upsertAccount || ((a: Account) => vault.upsert(a))

    void (async () => {
      try {
        this.emitLog(
          'info',
          `Auto-Rotate Seat đang tắt → tự mở trình duyệt đăng nhập lại Seat ${acc.email} (không cần bật Auto-Heal)...`,
          acc.email
        )
        const res = await doRelogin(acc, settings, (step) => {
          this.emitLog('info', `[Tự đăng nhập lại Seat] ${step}`, acc.email)
        })
        if (res.success && res.tokens && !res.webOnly) {
          const now = new Date().toISOString()
          const jwtInfo = decodeJwt(res.tokens.access_token)
          acc.tokens = {
            accessToken: res.tokens.access_token,
            refreshToken: res.tokens.refresh_token,
            idToken: res.tokens.id_token,
            expiresIn: res.tokens.expires_in || 864000,
            expiresAt:
              typeof jwtInfo.exp === 'number' && Number.isFinite(jwtInfo.exp)
                ? new Date(jwtInfo.exp * 1000).toISOString()
                : undefined,
            lastRefresh: now
          }
          if (res.accountId) acc.chatgptAccountId = res.accountId
          if (res.planType) acc.planType = res.planType
          acc.status = 'ok'
          acc.lastError = undefined
          acc.updatedAt = now
          await upsertAcc(acc)
          this.reloginCooldowns.delete(emailLower)
          this.emitLog(
            'success',
            `Đã tự đăng nhập lại và cấp token mới cho Seat ${acc.email}!`,
            acc.email
          )
          await this.handleSeatReady(acc.email, { tokenHealed: true })
        } else {
          this.reloginCooldowns.set(emailLower, Date.now() + SEAT_RELOGIN_COOLDOWN_MS)
          const errText = res.webOnly
            ? 'dính phone verify, chỉ lấy được session web'
            : res.error || 'đăng nhập không trả token'
          this.emitLog('error', `Tự đăng nhập lại Seat ${acc.email} thất bại: ${errText}`, acc.email)
        }
      } catch (err: any) {
        this.reloginCooldowns.set(emailLower, Date.now() + SEAT_RELOGIN_COOLDOWN_MS)
        this.emitLog(
          'error',
          `Tự đăng nhập lại Seat ${acc.email} lỗi: ${err?.message || String(err)}`,
          acc.email
        )
      } finally {
        this.reloggingEmails.delete(emailLower)
      }
    })()
  }

  public async checkOnce(_trigger?: { reason?: string }): Promise<{
    switched: boolean
    toEmail?: string
    message: string
  }> {
    if (this.checking) {
      return { switched: false, message: 'Đang kiểm tra quota Codex...' }
    }
    this.checking = true
    this.lastRunAt = new Date().toISOString()
    await this.broadcastStatus()

    try {
      const settings = await this.getSettings()
      const threshold = Math.max(
        50,
        Math.min(100, Number(settings.autoSwitchCodexThresholdPercent || 95))
      )
      this.currentThresholdPercent = threshold
      const onlyTeamPlan = settings.autoSwitchCodexOnlyTeam !== false
      const restartCodex = settings.autoSwitchCodexRestartOnSwitch !== false
      const resumePaseo = restartCodex && settings.autoSwitchCodexResumePaseo !== false
      const getCur = this.deps.getCurrentEmail || getCurrentCodexEmail
      const listAccs = this.deps.listAccounts || (() => vault.list())
      const upsertAcc = this.deps.upsertAccount || ((a: Account) => vault.upsert(a))
      const doFetchQuota = this.deps.fetchQuota || fetchAccountQuota
      const doRefresh = this.deps.refreshToken || (this.deps.getSettings ? undefined : refreshOAuthToken)
      const doUseAccount = this.deps.useAccount || useAccountForCodex
      const doRestart = this.deps.restartCodex || restartRunningCodexAppServers
      const doSwitch = this.deps.autoSwitch || autoSwitchCodexBestQuota

      const currentEmail = getCur()
      const all = await listAccs()
      const ownerEmail = this.resolveOwnerEmail(all)
      const currentAcc = currentEmail
        ? all.find((a) => a.email.toLowerCase() === currentEmail.toLowerCase())
        : undefined
      const currentIsOwner = Boolean(
        currentAcc && ownerEmail && currentAcc.email.toLowerCase() === ownerEmail.toLowerCase()
      )

      let currentExhaustedOrFailed = false
      let currentAuthFailed = false
      let currentHealthyOwner = false

      // Kiểm tra nhanh tài khoản đang dùng trước; nếu là Seat còn khoẻ thì không cần quét cả Vault.
      if (currentAcc?.tokens?.accessToken && !currentAcc.tokens.webOnly) {
        let fresh = await doFetchQuota(currentAcc.tokens.accessToken, currentAcc.chatgptAccountId)
        let isAuthError = Boolean(
          fresh.error && (fresh.error.includes('401') || fresh.error.includes('403'))
        )

        // Nếu token vừa gặp 401/403 -> thử OAuth Refresh nhanh (~1s) trước khi phải chuyển sang Owner / mở Playwright
        if (isAuthError && doRefresh && currentAcc.tokens.refreshToken) {
          this.emitLog(
            'info',
            `Token ${currentAcc.email} báo lỗi (${fresh.error}) → đang thử làm mới OAuth nhanh...`,
            currentAcc.email
          )
          const refRes = await doRefresh(currentAcc.tokens.refreshToken).catch((err: any) => ({
            error: err?.message || String(err),
            tokens: undefined
          }))
          if (refRes.tokens?.access_token) {
            const nowIso = new Date().toISOString()
            const jwtInfo = decodeJwt(refRes.tokens.access_token)
            currentAcc.tokens = {
              accessToken: refRes.tokens.access_token,
              refreshToken: refRes.tokens.refresh_token || currentAcc.tokens.refreshToken,
              idToken: refRes.tokens.id_token || currentAcc.tokens.idToken,
              expiresIn: refRes.tokens.expires_in || currentAcc.tokens.expiresIn || 864000,
              expiresAt:
                typeof jwtInfo.exp === 'number' && Number.isFinite(jwtInfo.exp)
                  ? new Date(jwtInfo.exp * 1000).toISOString()
                  : undefined,
              lastRefresh: nowIso
            }
            if (jwtInfo.accountId) currentAcc.chatgptAccountId = jwtInfo.accountId
            if (jwtInfo.planType) currentAcc.planType = jwtInfo.planType
            currentAcc.status = 'ok'
            currentAcc.lastError = undefined
            currentAcc.updatedAt = nowIso
            await upsertAcc(currentAcc)

            fresh = await doFetchQuota(currentAcc.tokens.accessToken, currentAcc.chatgptAccountId)
            isAuthError = Boolean(
              fresh.error && (fresh.error.includes('401') || fresh.error.includes('403'))
            )
            if (!fresh.error && !isQuotaExhausted(fresh, threshold)) {
              const planMatchesAfterRefresh =
                !onlyTeamPlan || (currentAcc.planType || 'free').toLowerCase() === 'team'
              if (planMatchesAfterRefresh && !currentIsOwner) {
                const useRes = await doUseAccount(currentAcc)
                if (useRes.success) {
                  let restartedCount = 0
                  let resumedCount = 0
                  if (restartCodex) {
                    const r = await doRestart({ resumePaseo }).catch(() => ({
                      restarted: 0,
                      resumed: 0
                    }))
                    restartedCount = r.restarted || 0
                    resumedCount = r.resumed || 0
                  }
                  const restartNote =
                    restartedCount > 0 ? ` • Đã restart ${restartedCount} codex app-server` : ''
                  const resumeNote =
                    resumedCount > 0
                      ? ` • Đã gọi dậy ${resumedCount} phiên Codex (Paseo) làm tiếp`
                      : ''
                  const msg = `Đã tự làm mới OAuth Token cho Seat ${currentAcc.email} và nạp lại Codex CLI${restartNote}${resumeNote}.`
                  currentAcc.quota = fresh
                  currentAcc.updatedAt = new Date().toISOString()
                  await upsertAcc(currentAcc)
                  this.lastMessage = msg
                  this.lastSwitchedTo = currentAcc.email
                  this.watcher?.markSwitchedNow()
                  this.emit('codex:switched', { email: currentAcc.email, message: msg })
                  return { switched: true, toEmail: currentAcc.email, message: msg }
                }
              }
            }
          }
        }

        currentAcc.quota = fresh
        if (fresh.planType) currentAcc.planType = fresh.planType
        if (isAuthError) {
          currentAcc.status = 'expired'
          currentAcc.lastError = fresh.error
        } else if (!fresh.error) {
          currentAcc.status = 'ok'
          currentAcc.lastError = undefined
        }
        currentAcc.updatedAt = new Date().toISOString()
        await upsertAcc(currentAcc)

        const planMatches = !onlyTeamPlan || (currentAcc.planType || 'free').toLowerCase() === 'team'
        const exhausted = isQuotaExhausted(fresh, threshold) || isAuthError
        currentExhaustedOrFailed = exhausted
        currentAuthFailed = isAuthError

        if (planMatches && !fresh.error && !exhausted) {
          if (!currentIsOwner) {
            const used = getMaxQuotaUsedPercent(fresh)
            const msg = `${currentAcc.email} vẫn còn quota (đã dùng ${used >= 0 ? used : 0}% < ${threshold}%).`
            this.lastMessage = msg
            return { switched: false, message: msg }
          }
          currentHealthyOwner = true
        }
      }

      // Nếu Seat hiện tại chạm ngưỡng/hết quota hoặc hết hạn token -> kích hoạt Auto-Rotate Seat ngay lập tức
      if (currentAcc && currentExhaustedOrFailed && !currentIsOwner) {
        const used = getMaxQuotaUsedPercent(currentAcc.quota)
        const detail = currentAcc.quota?.error
          ? currentAcc.quota.error
          : `đã dùng ${used >= 0 ? used : 100}% >= ${threshold}%`
        this.emitLog(
          'error',
          currentAuthFailed
            ? `Token Seat ${currentAcc.email} hết hạn (${detail}) → kích hoạt tự đăng nhập lại Seat & chuyển tạm tài khoản Codex...`
            : `Seat ${currentAcc.email} hết quota (${detail}) → kích hoạt đổi Seat & chuyển tài khoản Codex...`,
          currentAcc.email
        )
        await this.notifyQuotaExhausted([currentAcc.email])
        if (currentAuthFailed && !this.isWorkspaceRotateActive()) {
          this.scheduleStandaloneSeatRelogin(currentAcc, settings)
        }
      }

      const switchOptions: Parameters<typeof autoSwitchCodexBestQuota>[1] = {
        onlyTeamPlan,
        restartCodex,
        resumePaseo,
        ...(ownerEmail
          ? {
              deprioritizeEmails: new Set([ownerEmail]),
              ...(currentHealthyOwner ? { preferNonDeprioritized: true } : {})
            }
          : {})
      }

      const res = await doSwitch(threshold, switchOptions)
      this.lastMessage = res.message
      if (res.switched && res.toEmail) {
        this.lastSwitchedTo = res.toEmail
        this.watcher?.markSwitchedNow()
        const toOwnerFallback = Boolean(
          ownerEmail && res.toEmail.toLowerCase() === ownerEmail.toLowerCase()
        )
        console.log(`[CodexAutoSwitch] ${res.message}`)
        this.emit('codex:switched', { email: res.toEmail, message: res.message })
        await this.deps.onSwitched?.(res.toEmail, {
          fromEmail: res.fromEmail ?? currentEmail,
          toOwnerFallback
        })
      } else if (!res.success) {
        this.emitLog('error', res.message, currentEmail || undefined)
      }
      return {
        switched: Boolean(res.switched),
        toEmail: res.toEmail,
        message: res.message
      }
    } finally {
      this.checking = false
      await this.broadcastStatus()
      await this.drainPendingReadySeat()
    }
  }

  /**
   * Được gọi ngay khi Workspace Auto-Rotate hoàn tất đưa một Seat mới vào hoặc tự đăng nhập lại Seat hết hạn token.
   * Nếu Codex đang dùng tạm Owner (hoặc đang dùng chính Seat vừa được hồi sinh token) thì tự động nạp ngay.
   */
  public async handleSeatReady(
    newSeatEmail: string,
    options?: { tokenHealed?: boolean }
  ): Promise<{
    switched: boolean
    toEmail?: string
    message: string
  }> {
    const cleanEmail = String(newSeatEmail || '').trim()
    if (!cleanEmail) {
      return { switched: false, message: 'Thiếu email Seat mới' }
    }

    const settings = await this.getSettings()
    if (!settings.autoSwitchCodexEnabled) {
      return { switched: false, message: 'Auto-Switch Codex đang tắt' }
    }

    const tokenHealed = Boolean(options?.tokenHealed)
    if (this.checking) {
      this.pendingReadySeat = { email: cleanEmail, tokenHealed }
      return { switched: false, message: `Đang bận kiểm tra, đã xếp hàng chuyển sang Seat ${cleanEmail}` }
    }

    this.checking = true
    this.lastRunAt = new Date().toISOString()
    await this.broadcastStatus()

    try {
      return await this.processSeatReady(cleanEmail, settings, { tokenHealed })
    } finally {
      this.checking = false
      await this.broadcastStatus()
      await this.drainPendingReadySeat()
    }
  }

  private async processSeatReady(
    cleanEmail: string,
    settings: AppSettings,
    options?: { tokenHealed?: boolean }
  ): Promise<{
    switched: boolean
    toEmail?: string
    message: string
  }> {
    const tokenHealed = Boolean(options?.tokenHealed)
    const threshold = Math.max(
      50,
      Math.min(100, Number(settings.autoSwitchCodexThresholdPercent || 95))
    )
    const onlyTeamPlan = settings.autoSwitchCodexOnlyTeam !== false
    const restartCodex = settings.autoSwitchCodexRestartOnSwitch !== false
    const resumePaseo = restartCodex && settings.autoSwitchCodexResumePaseo !== false
    const getCur = this.deps.getCurrentEmail || getCurrentCodexEmail
    const listAccs = this.deps.listAccounts || (() => vault.list())
    const upsertAcc = this.deps.upsertAccount || ((a: Account) => vault.upsert(a))
    const doFetchQuota = this.deps.fetchQuota || fetchAccountQuota
    const doUseAccount = this.deps.useAccount || useAccountForCodex
    const doRestart = this.deps.restartCodex || restartRunningCodexAppServers

    const all = await listAccs()
    const ownerEmail = this.resolveOwnerEmail(all)
    const currentEmail = getCur()
    const currentAcc = currentEmail
      ? all.find((a) => a.email.toLowerCase() === currentEmail.toLowerCase())
      : undefined

    const sameAccount = Boolean(
      currentEmail && currentEmail.toLowerCase() === cleanEmail.toLowerCase()
    )
    if (sameAccount && !tokenHealed) {
      return { switched: false, message: `Codex CLI đã đang dùng Seat ${cleanEmail}` }
    }

    const currentIsOwner = Boolean(
      currentEmail && ownerEmail && currentEmail.toLowerCase() === ownerEmail.toLowerCase()
    )
    const currentUsable = Boolean(
      currentAcc &&
        currentAcc.tokens?.accessToken &&
        !currentAcc.tokens.webOnly &&
        currentAcc.status !== 'expired' &&
        currentAcc.status !== 'locked' &&
        (!onlyTeamPlan || (currentAcc.planType || 'free').toLowerCase() === 'team') &&
        !isQuotaExhausted(currentAcc.quota, threshold)
    )

    // Đang chạy trên một Seat khoẻ khác rồi thì không ngắt ngang phiên làm việc
    if (!sameAccount && currentUsable && !currentIsOwner) {
      const msg = `Seat mới ${cleanEmail} đã sẵn sàng; giữ nguyên Seat đang dùng (${currentEmail}) để không gián đoạn.`
      this.emitLog('info', msg, cleanEmail)
      return { switched: false, message: msg }
    }

    const seatAcc = all.find((a) => a.email.toLowerCase() === cleanEmail.toLowerCase())
    if (!seatAcc?.tokens?.accessToken || seatAcc.tokens.webOnly) {
      const msg = `Seat mới ${cleanEmail} chưa có OAuth token hợp lệ trong Vault.`
      this.emitLog('error', msg, cleanEmail)
      return { switched: false, message: msg }
    }

    const fresh = await doFetchQuota(seatAcc.tokens.accessToken, seatAcc.chatgptAccountId)
    seatAcc.quota = fresh
    if (fresh.planType) seatAcc.planType = fresh.planType
    if (!fresh.error) seatAcc.status = 'ok'
    seatAcc.updatedAt = new Date().toISOString()
    await upsertAcc(seatAcc)

    const seatPlanOk = !onlyTeamPlan || (seatAcc.planType || 'free').toLowerCase() === 'team'
    if (fresh.error || !seatPlanOk || isQuotaExhausted(fresh, threshold)) {
      const msg = `Seat mới ${seatAcc.email} chưa đủ điều kiện chuyển (${fresh.error || `plan=${seatAcc.planType || 'free'}`}).`
      this.emitLog('error', msg, seatAcc.email)
      return { switched: false, message: msg }
    }

    const switchRes = await doUseAccount(seatAcc)
    if (!switchRes.success) {
      const msg = switchRes.error || `Không thể chuyển Codex CLI sang Seat ${seatAcc.email}`
      this.emitLog('error', msg, seatAcc.email)
      return { switched: false, message: msg }
    }

    let restartedCount = 0
    let resumedCount = 0
    let resumeError: string | undefined
    if (restartCodex) {
      const r = await doRestart({ resumePaseo }).catch((err: any) => ({
        restarted: 0,
        resumed: 0,
        resumeError: err?.message || String(err)
      }))
      restartedCount = r.restarted || 0
      resumedCount = r.resumed || 0
      resumeError = r.resumeError
    }

    const restartNote =
      restartedCount > 0 ? ` • Đã restart ${restartedCount} codex app-server` : ''
    const resumeNote =
      resumedCount > 0
        ? ` • Đã gọi dậy ${resumedCount} phiên Codex (Paseo) làm tiếp`
        : resumeError
        ? ` • Lỗi gọi dậy Paseo: ${resumeError}`
        : ''
    const msg = sameAccount
      ? `Đã tự đăng nhập lại Seat ${seatAcc.email} → nạp lại token mới cho Codex CLI${restartNote}${resumeNote}.`
      : currentIsOwner
      ? tokenHealed
        ? `Đã tự đăng nhập lại Seat ${seatAcc.email} → chuyển Codex CLI từ Owner (${currentEmail}) về lại Seat (${seatAcc.email})${restartNote}${resumeNote}.`
        : `Đổi Seat hoàn tất → đã chuyển Codex CLI từ Owner (${currentEmail}) về lại Seat (${seatAcc.email})${restartNote}${resumeNote}.`
      : `Seat mới ${seatAcc.email} đã sẵn sàng → đã tự động chuyển Codex CLI sang ${seatAcc.email}${restartNote}${resumeNote}.`

    this.lastMessage = msg
    this.lastSwitchedTo = seatAcc.email
    this.watcher?.markSwitchedNow()
    console.log(`[CodexAutoSwitch] ${msg}`)
    this.emit('codex:switched', { email: seatAcc.email, message: msg })
    await this.deps.onSwitched?.(seatAcc.email, {
      fromEmail: currentEmail,
      toOwnerFallback: false
    })
    return { switched: true, toEmail: seatAcc.email, message: msg }
  }
}

export const codexAutoSwitchMonitor = new CodexAutoSwitchMonitor()
