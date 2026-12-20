import { Account, AppSettings } from '../store/models'
import { settingsManager } from '../store/settings'
import { vault } from '../store/vault'
import {
  getCurrentCodexEmail,
  restartRunningCodexAppServers,
  useAccountForCodex
} from '../codexSwitch'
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
  autoSwitch?: typeof autoSwitchCodexBestQuota
  useAccount?: typeof useAccountForCodex
  restartCodex?: typeof restartRunningCodexAppServers
  getOwnerAccountId?: () => string | undefined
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
  private pendingReadySeatEmail: string | null = null
  private broadcaster: CodexAutoSwitchBroadcaster | null = null
  private quotaExhaustedTrigger: ((emails: string[]) => void | Promise<void>) | null = null
  private ownerAccountResolver: (() => string | undefined) | null = null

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
    while (this.pendingReadySeatEmail) {
      const email = this.pendingReadySeatEmail
      this.pendingReadySeatEmail = null
      const settings = await this.getSettings().catch(() => null)
      if (!settings?.autoSwitchCodexEnabled) return
      this.checking = true
      this.lastRunAt = new Date().toISOString()
      await this.broadcastStatus()
      try {
        await this.processSeatReady(email, settings)
      } catch (err: any) {
        console.warn('[CodexAutoSwitch] Deferred handleSeatReady error:', err?.message || err)
      } finally {
        this.checking = false
        await this.broadcastStatus()
      }
    }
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
      let currentHealthyOwner = false

      // Kiểm tra nhanh tài khoản đang dùng trước; nếu là Seat còn khoẻ thì không cần quét cả Vault.
      if (currentAcc?.tokens?.accessToken && !currentAcc.tokens.webOnly) {
        const fresh = await doFetchQuota(currentAcc.tokens.accessToken, currentAcc.chatgptAccountId)
        currentAcc.quota = fresh
        if (fresh.planType) currentAcc.planType = fresh.planType
        const isAuthError = Boolean(
          fresh.error && (fresh.error.includes('401') || fresh.error.includes('403'))
        )
        if (isAuthError) {
          currentAcc.status = 'expired'
          currentAcc.lastError = fresh.error
        } else if (!fresh.error) {
          currentAcc.status = 'ok'
        }
        currentAcc.updatedAt = new Date().toISOString()
        await upsertAcc(currentAcc)

        const planMatches = !onlyTeamPlan || (currentAcc.planType || 'free').toLowerCase() === 'team'
        const exhausted = isQuotaExhausted(fresh, threshold) || isAuthError
        currentExhaustedOrFailed = exhausted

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

      // Nếu Seat hiện tại chạm ngưỡng/hết quota -> kích hoạt Auto-Rotate Seat ngay lập tức
      if (currentAcc && currentExhaustedOrFailed && !currentIsOwner) {
        const used = getMaxQuotaUsedPercent(currentAcc.quota)
        const detail = currentAcc.quota?.error
          ? currentAcc.quota.error
          : `đã dùng ${used >= 0 ? used : 100}% >= ${threshold}%`
        this.emitLog(
          'error',
          `Seat ${currentAcc.email} hết quota (${detail}) → kích hoạt đổi Seat & chuyển tài khoản Codex...`,
          currentAcc.email
        )
        await this.notifyQuotaExhausted([currentAcc.email])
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
   * Được gọi ngay khi Workspace Auto-Rotate hoàn tất đưa một Seat mới vào và đăng nhập lại xong.
   * Nếu Codex đang dùng tạm Owner (hoặc acc hết quota/không hợp lệ) thì tự động chuyển về Seat mới ngay.
   */
  public async handleSeatReady(newSeatEmail: string): Promise<{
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

    if (this.checking) {
      this.pendingReadySeatEmail = cleanEmail
      return { switched: false, message: `Đang bận kiểm tra, đã xếp hàng chuyển sang Seat ${cleanEmail}` }
    }

    this.checking = true
    this.lastRunAt = new Date().toISOString()
    await this.broadcastStatus()

    try {
      return await this.processSeatReady(cleanEmail, settings)
    } finally {
      this.checking = false
      await this.broadcastStatus()
      await this.drainPendingReadySeat()
    }
  }

  private async processSeatReady(
    cleanEmail: string,
    settings: AppSettings
  ): Promise<{
    switched: boolean
    toEmail?: string
    message: string
  }> {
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

    if (currentEmail && currentEmail.toLowerCase() === cleanEmail.toLowerCase()) {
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
    if (currentUsable && !currentIsOwner) {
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
    const msg = currentIsOwner
      ? `Đổi Seat hoàn tất → đã chuyển Codex CLI từ Owner (${currentEmail}) về lại Seat (${seatAcc.email})${restartNote}${resumeNote}.`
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
