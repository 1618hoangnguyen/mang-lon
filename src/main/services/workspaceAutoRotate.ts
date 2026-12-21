import fs from 'fs'
import path from 'path'
import { vault } from '../store/vault'
import { settingsManager, getAppDataDir } from '../store/settings'
import { Account, AccountQuota, QuotaWindow } from '../store/models'
import { BrowserPool } from '../automation/browserPool'
import { runWorkspaceJoinFlow } from '../automation/workspaceJoinFlow'
import { fetchInviteLink } from './emailOtpClient'
import { runLoginFlow } from '../automation/loginFlow'
import { callbackServer } from '../oauth/callbackServer'
import { decodeJwt, refreshOAuthToken } from '../oauth/client'
import { fetchAccountQuota, isQuotaExhausted, getMaxQuotaUsedPercent } from './quotaClient'
import {
  getWorkspaceOverview,
  inviteWorkspaceMembers,
  removeWorkspaceMember,
  resolveWorkspaceAccountId,
  revokeWorkspaceInvite
} from './workspaceClient'
import { sendSeatAlert } from './seatAlerts'
import { loadPendingSwaps, savePendingSwaps, PendingSwap } from './pendingSwaps'
import {
  buildNineRouterConnection,
  detectNineRouter,
  importTo9Router,
  removeFrom9RouterByEmail,
  NineRouterDetectionResult
} from '../integrations/nineRouter'
import {
  detectCliProxyApi,
  pushAccountsToCliProxyApi,
  removeAccountFromCliProxyApiByEmail,
  listCliProxyRuntimeCredentials,
  listCliProxyCodexFiles,
  CliProxyDetectionResult
} from '../integrations/cliProxyApi'

export type ProxySyncTarget = 'none' | 'nineRouter' | 'cliProxyApi' | 'both'

export interface WorkspaceRotateOptions {
  ownerAccountId: string
  workspaceAccountId?: string
  quotaThresholdPercent?: number
  replacementAccountIds?: string[]
  autoJoin?: boolean
  reloginAfterJoin?: boolean
  proxySyncTarget?: ProxySyncTarget
  autoSyncNineRouter?: boolean
  autoSyncCliProxyApi?: boolean
  removeKickedFromProxies?: boolean
  headed?: boolean
  proxyQuotaEmails?: string[]
}

export function resolveProxySyncFlags(options: {
  proxySyncTarget?: ProxySyncTarget
  autoSyncNineRouter?: boolean
  autoSyncCliProxyApi?: boolean
}): { autoSyncNineRouter: boolean; autoSyncCliProxyApi: boolean } {
  if (options.proxySyncTarget) {
    return {
      autoSyncNineRouter:
        options.proxySyncTarget === 'nineRouter' || options.proxySyncTarget === 'both',
      autoSyncCliProxyApi:
        options.proxySyncTarget === 'cliProxyApi' || options.proxySyncTarget === 'both'
    }
  }
  return {
    autoSyncNineRouter: options.autoSyncNineRouter ?? false,
    autoSyncCliProxyApi: options.autoSyncCliProxyApi ?? false
  }
}

export interface WorkspaceSwapRecord {
  kickedEmail: string
  kickedReason: string
  replacementEmail?: string
  kicked: boolean
  invited: boolean
  joined: boolean
  reloggedIn: boolean
  syncedNineRouter?: boolean
  syncedCliProxyApi?: boolean
  removedKickedFromNineRouter?: boolean
  removedKickedFromCliProxyApi?: boolean
  error?: string
}

export interface WorkspaceRotateResult {
  success: boolean
  checkedMembers: number
  exhaustedCount: number
  swaps: WorkspaceSwapRecord[]
  error?: string
  /** Chu kỳ khác đang chạy nên lần gọi này không làm gì */
  busy?: boolean
  /** Email đang là thành viên hoặc đã được mời */
  workspaceEmails?: string[]
}

export interface WorkspaceProgressEvent {
  time: string
  message: string
  level: 'info' | 'success' | 'error'
  email?: string
}

export interface WorkspaceMonitorStatus {
  running: boolean
  intervalMinutes: number
  ownerAccountId?: string
  workspaceAccountId?: string
  quotaThresholdPercent: number
  lastRunAt?: string
  lastSummary?: string
}

export interface WorkspaceSeatReadyEvent {
  email: string
  workspaceId: string
  kickedEmail?: string
  tokenHealed?: boolean
}

const SEAT_RELOGIN_COOLDOWN_MS = 30 * 60 * 1000
const seatReloginCooldowns = new Map<string, number>()

export function clearSeatReloginCooldowns(): void {
  seatReloginCooldowns.clear()
}

export function isAuthQuotaError(error?: string): boolean {
  if (!error) return false
  return /(?:HTTP\s*)?(401|403)\b|token hết hạn|invalidated oauth token/i.test(error)
}

let externalBroadcaster: ((ev: WorkspaceProgressEvent) => void) | null = null
let seatReadyListener: ((ev: WorkspaceSeatReadyEvent) => void | Promise<void>) | null = null
let rotateCancelled = false

export function cancelWorkspaceAutoRotate(): void {
  rotateCancelled = true
}

export function setWorkspaceEventBroadcaster(fn: ((ev: WorkspaceProgressEvent) => void) | null): void {
  externalBroadcaster = fn
}

export function setWorkspaceSeatReadyListener(
  fn: ((ev: WorkspaceSeatReadyEvent) => void | Promise<void>) | null
): void {
  seatReadyListener = fn
}

function broadcastWorkspaceProgress(ev: WorkspaceProgressEvent): void {
  if (externalBroadcaster) {
    try {
      externalBroadcaster(ev)
    } catch {}
  }
  try {
    if (process.versions?.electron) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { BrowserWindow } = require('electron')
      for (const win of BrowserWindow.getAllWindows()) {
        try {
          win.webContents.send('workspace:progress', ev)
        } catch {}
      }
    }
  } catch {}
}

const DEFAULT_RECYCLE_COOLDOWN_MS = 5 * 60 * 60 * 1000

function getWindowResetMs(window?: QuotaWindow, checkedAt?: string): number | undefined {
  if (!window) return undefined
  if (typeof window.resetAt === 'number' && Number.isFinite(window.resetAt) && window.resetAt > 0) {
    return window.resetAt * 1000
  }
  if (checkedAt) {
    const checkedMs = Date.parse(checkedAt)
    if (Number.isFinite(checkedMs)) {
      if (
        typeof window.resetAfterSeconds === 'number' &&
        Number.isFinite(window.resetAfterSeconds) &&
        window.resetAfterSeconds >= 0
      ) {
        return checkedMs + window.resetAfterSeconds * 1000
      }
      if (
        typeof window.limitWindowSeconds === 'number' &&
        Number.isFinite(window.limitWindowSeconds) &&
        window.limitWindowSeconds > 0
      ) {
        return checkedMs + window.limitWindowSeconds * 1000
      }
    }
  }
  return undefined
}

function isWindowStillActive(
  window: QuotaWindow | undefined,
  checkedAt: string | undefined,
  nowMs: number
): boolean {
  if (!window) return false
  const resetMs = getWindowResetMs(window, checkedAt)
  if (resetMs !== undefined && resetMs <= nowMs) return false
  return true
}

/**
 * Kiểm tra quota lưu trong Vault có còn đang chạm ngưỡng hay không, có tính đến resetAt.
 * Nếu cửa sổ quota đã qua thời điểm resetAt thì coi như đã hồi, không chặn quay vòng Pool.
 */
export function isCachedQuotaStillExhausted(
  quota?: AccountQuota,
  thresholdPercent = 100,
  nowMs = Date.now()
): boolean {
  if (!quota || quota.error) return false
  const primaryActive = isWindowStillActive(quota.primary, quota.checkedAt, nowMs)
  const secondaryActive = isWindowStillActive(quota.secondary, quota.checkedAt, nowMs)
  const primaryOver = (quota.primary?.usedPercent ?? -1) >= thresholdPercent
  const secondaryOver = (quota.secondary?.usedPercent ?? -1) >= thresholdPercent
  if (primaryActive && primaryOver) return true
  if (secondaryActive && secondaryOver) return true
  if (quota.limitReached) {
    if (primaryOver || secondaryOver) return false
    if (!quota.primary && !quota.secondary) return true
    if (quota.primary) return primaryActive
    return secondaryActive
  }
  return false
}

function getEffectiveCachedQuotaPercent(quota?: AccountQuota, nowMs = Date.now()): number {
  if (!quota || quota.error) return -1
  const primaryActive = isWindowStillActive(quota.primary, quota.checkedAt, nowMs)
  const secondaryActive = isWindowStillActive(quota.secondary, quota.checkedAt, nowMs)
  const p = primaryActive ? (quota.primary?.usedPercent ?? -1) : -1
  const s = secondaryActive ? (quota.secondary?.usedPercent ?? -1) : -1
  if (quota.limitReached) {
    const primaryHit = (quota.primary?.usedPercent ?? -1) >= 95
    const secondaryHit = (quota.secondary?.usedPercent ?? -1) >= 95
    const limitStillActive =
      primaryHit || secondaryHit
        ? (primaryHit && primaryActive) || (secondaryHit && secondaryActive)
        : quota.primary
        ? primaryActive
        : quota.secondary
        ? secondaryActive
        : true
    if (limitStillActive) return 100
  }
  const activeMax = Math.max(p, s)
  if (activeMax >= 0) return activeMax
  // Có dữ liệu quota trước đó nhưng tất cả cửa sổ đều đã qua hạn reset -> coi như đã về 0%
  if (quota.primary || quota.secondary) return 0
  return -1
}

export function computeQuotaCooldownUntil(
  quota: AccountQuota | undefined,
  thresholdPercent: number,
  nowMs = Date.now()
): string {
  const candidates: number[] = []
  const primaryResetMs = getWindowResetMs(quota?.primary, quota?.checkedAt)
  const secondaryResetMs = getWindowResetMs(quota?.secondary, quota?.checkedAt)

  if (
    quota?.primary &&
    quota.primary.usedPercent >= thresholdPercent &&
    primaryResetMs !== undefined &&
    primaryResetMs > nowMs
  ) {
    candidates.push(primaryResetMs)
  }
  if (
    quota?.secondary &&
    quota.secondary.usedPercent >= thresholdPercent &&
    secondaryResetMs !== undefined &&
    secondaryResetMs > nowMs
  ) {
    candidates.push(secondaryResetMs)
  }

  if (candidates.length > 0) {
    return new Date(Math.max(...candidates) + 2 * 60 * 1000).toISOString()
  }
  return new Date(nowMs + DEFAULT_RECYCLE_COOLDOWN_MS).toISOString()
}

function getAccountRotationOrderMs(acc: Account): number {
  for (const iso of [acc.lastKickedAt, acc.tokens?.lastRefresh, acc.createdAt, acc.updatedAt]) {
    if (!iso) continue
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

interface ReplacementFilter {
  inWorkspaceEmails: Set<string>
  usedReplacementEmails: Set<string>
  allowedIds?: Set<string>
  thresholdPercent: number
  preferWithPassword: boolean
  requirePassword?: boolean
  nowMs?: number
}

export interface RecyclableCandidateResult {
  ready: Account[]
  coolingDown: Array<{ account: Account; readyAtMs: number }>
}

export function rankReplacementCandidates(
  vaultAccounts: Account[],
  options: ReplacementFilter
): Account[] {
  const nowMs = options.nowMs ?? Date.now()
  const candidates = vaultAccounts.filter((acc) => {
    const emailLower = acc.email.toLowerCase()
    if (options.inWorkspaceEmails.has(emailLower)) return false
    if (options.usedReplacementEmails.has(emailLower)) return false
    if (options.allowedIds && options.allowedIds.size > 0 && !options.allowedIds.has(acc.id)) {
      return false
    }
    if (acc.status === 'locked' || acc.status === 'expired') return false
    if (acc.tokens?.webOnly) return false
    if (options.requirePassword && !acc.credential?.password) return false
    if (acc.quotaCooldownUntil) {
      const cooldownMs = Date.parse(acc.quotaCooldownUntil)
      if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) return false
    }
    if (isCachedQuotaStillExhausted(acc.quota, options.thresholdPercent, nowMs)) return false
    return true
  })

  return candidates.sort((a, b) => {
    if (options.preferWithPassword) {
      const aPwd = a.credential?.password ? 1 : 0
      const bPwd = b.credential?.password ? 1 : 0
      if (aPwd !== bPwd) return bPwd - aPwd
    }
    const usedA = getEffectiveCachedQuotaPercent(a.quota, nowMs)
    const usedB = getEffectiveCachedQuotaPercent(b.quota, nowMs)
    const scoreA = usedA < 0 ? 10 : usedA
    const scoreB = usedB < 0 ? 10 : usedB
    if (scoreA !== scoreB) return scoreA - scoreB

    // Ưu tiên acc chưa từng bị kick trước; khi xoay vòng lại thì lấy acc cũ nhất lên đầu
    const aKicked = a.lastKickedAt ? 1 : 0
    const bKicked = b.lastKickedAt ? 1 : 0
    if (aKicked !== bKicked) return aKicked - bKicked

    return getAccountRotationOrderMs(a) - getAccountRotationOrderMs(b)
  })
}

/**
 * Lượt dự phòng khi Pool đã xoay hết các acc mới:
 * Tìm các acc cũ đã nghỉ đủ thời gian hồi quota (kể cả khi token Team cũ bị 401/expired sau khi kick)
 * để quay vòng lại từ acc cũ nhất và tự đăng nhập lại lấy token Team mới.
 */
export function rankRecyclableCandidates(
  vaultAccounts: Account[],
  options: ReplacementFilter & { liveExhaustedEmails?: Set<string> }
): RecyclableCandidateResult {
  const nowMs = options.nowMs ?? Date.now()
  const ready: Account[] = []
  const coolingDown: Array<{ account: Account; readyAtMs: number }> = []

  const activeQuotaReadyAtMs = (acc: Account, fallbackBaseMs: number): number => {
    const q = acc.quota
    const candidates: number[] = []
    if (q?.primary && q.primary.usedPercent >= options.thresholdPercent) {
      const r = getWindowResetMs(q.primary, q.checkedAt)
      if (r !== undefined && r > nowMs) candidates.push(r)
    }
    if (q?.secondary && q.secondary.usedPercent >= options.thresholdPercent) {
      const r = getWindowResetMs(q.secondary, q.checkedAt)
      if (r !== undefined && r > nowMs) candidates.push(r)
    }
    return candidates.length > 0 ? Math.max(...candidates) : fallbackBaseMs + DEFAULT_RECYCLE_COOLDOWN_MS
  }

  for (const acc of vaultAccounts) {
    const emailLower = acc.email.toLowerCase()
    if (options.inWorkspaceEmails.has(emailLower)) continue
    if (options.usedReplacementEmails.has(emailLower)) continue
    if (options.allowedIds && options.allowedIds.size > 0 && !options.allowedIds.has(acc.id)) {
      continue
    }
    if (acc.status === 'locked') continue
    if (acc.tokens?.webOnly) continue
    if (!acc.credential?.password) continue
    if (options.liveExhaustedEmails?.has(emailLower)) continue

    // 1. Có mốc hồi quota tường minh (từ lần bị kick gần nhất)
    if (acc.quotaCooldownUntil) {
      const cooldownMs = Date.parse(acc.quotaCooldownUntil)
      if (Number.isFinite(cooldownMs)) {
        if (cooldownMs > nowMs) {
          coolingDown.push({ account: acc, readyAtMs: cooldownMs })
        } else {
          ready.push(acc)
        }
        continue
      }
    }

    // 2. Có lastKickedAt (từ các phiên bản ghi nhận mốc kick)
    if (acc.lastKickedAt) {
      const kickedMs = Date.parse(acc.lastKickedAt)
      if (Number.isFinite(kickedMs)) {
        const hasActiveNonFreeExhausted =
          !acc.quota?.error &&
          (acc.quota?.planType || '').toLowerCase() !== 'free' &&
          isCachedQuotaStillExhausted(acc.quota, options.thresholdPercent, nowMs)
        if (hasActiveNonFreeExhausted) {
          coolingDown.push({ account: acc, readyAtMs: activeQuotaReadyAtMs(acc, kickedMs) })
        } else if (kickedMs + DEFAULT_RECYCLE_COOLDOWN_MS > nowMs) {
          coolingDown.push({ account: acc, readyAtMs: kickedMs + DEFAULT_RECYCLE_COOLDOWN_MS })
        } else {
          ready.push(acc)
        }
        continue
      }
    }

    // 3. Acc mới nhập email|pass|2FA chưa từng đăng nhập lấy token
    if (acc.status === 'new' && !acc.tokens?.accessToken) {
      ready.push(acc)
      continue
    }

    // 4. Tương thích ngược với các acc đã bị kick trước khi có lastKickedAt:
    //    dựa vào tokens.lastRefresh (chỉ cập nhật khi đăng nhập/refresh) để tránh nhận nhầm acc lỗi mới tinh.
    const lastRefreshMs = acc.tokens?.lastRefresh ? Date.parse(acc.tokens.lastRefresh) : NaN
    if (!Number.isFinite(lastRefreshMs)) continue

    const hasActiveNonFreeExhausted =
      !acc.quota?.error &&
      (acc.quota?.planType || '').toLowerCase() !== 'free' &&
      isCachedQuotaStillExhausted(acc.quota, options.thresholdPercent, nowMs)

    if (hasActiveNonFreeExhausted) {
      coolingDown.push({ account: acc, readyAtMs: activeQuotaReadyAtMs(acc, lastRefreshMs) })
    } else if (lastRefreshMs + DEFAULT_RECYCLE_COOLDOWN_MS > nowMs) {
      coolingDown.push({ account: acc, readyAtMs: lastRefreshMs + DEFAULT_RECYCLE_COOLDOWN_MS })
    } else {
      ready.push(acc)
    }
  }

  ready.sort((a, b) => getAccountRotationOrderMs(a) - getAccountRotationOrderMs(b))
  coolingDown.sort((a, b) => a.readyAtMs - b.readyAtMs)

  return { ready, coolingDown }
}

export function pickReplacementCandidate(
  vaultAccounts: Account[],
  options: ReplacementFilter
): Account | null {
  return rankReplacementCandidates(vaultAccounts, options)[0] ?? null
}

export async function syncSwappedSeatToLocalProxies(params: {
  kickedEmail?: string
  replacement?: Account
  record: WorkspaceSwapRecord
  detectedNineRouter: NineRouterDetectionResult
  detectedCliProxy: CliProxyDetectionResult
  autoSyncNineRouter: boolean
  autoSyncCliProxyApi: boolean
  removeKickedFromProxies: boolean
  emit: (message: string, level?: 'info' | 'success' | 'error', email?: string) => void
  nineRouterDataDir?: string
}): Promise<void> {
  const {
    kickedEmail,
    replacement,
    record,
    detectedNineRouter,
    detectedCliProxy,
    autoSyncNineRouter,
    autoSyncCliProxyApi,
    removeKickedFromProxies,
    emit,
    nineRouterDataDir
  } = params

  // A. Dọn nick cũ bị kick khỏi đích proxy đã chọn (chỉ đụng vào proxy mà người dùng đã chọn bật)
  if (kickedEmail && removeKickedFromProxies) {
    if (autoSyncNineRouter && detectedNineRouter.available && detectedNineRouter.port) {
      const rm9 = await removeFrom9RouterByEmail(kickedEmail, detectedNineRouter.port, nineRouterDataDir)
      if (rm9.success) {
        record.removedKickedFromNineRouter = rm9.removed > 0
        if (rm9.removed > 0) {
          emit(
            `[9router] Đã tự động gỡ ${kickedEmail} (${rm9.removed} kết nối cũ) khỏi cổng ${detectedNineRouter.port}.`,
            'info',
            kickedEmail
          )
        }
      } else {
        emit(`[9router] Không thể gỡ ${kickedEmail}: ${rm9.error}`, 'info', kickedEmail)
      }
    }

    if (autoSyncCliProxyApi && detectedCliProxy.available) {
      const rmCpa = removeAccountFromCliProxyApiByEmail(kickedEmail, detectedCliProxy.authDir)
      if (rmCpa.success) {
        record.removedKickedFromCliProxyApi = rmCpa.removedFiles.length > 0
        if (rmCpa.removedFiles.length > 0) {
          emit(
            `[CLIProxyAPI] Đã tự động xoá ${rmCpa.removedFiles.length} file auth cũ của ${kickedEmail}.`,
            'info',
            kickedEmail
          )
        }
      } else {
        emit(`[CLIProxyAPI] Không thể xoá file của ${kickedEmail}: ${rmCpa.error}`, 'info', kickedEmail)
      }
    }
  }

  // B. Đẩy nick thay thế mới vào 9router & CLIProxyAPI (nếu có Access Token hợp lệ)
  if (!replacement?.tokens?.accessToken) return

  if (autoSyncNineRouter && detectedNineRouter.available && detectedNineRouter.port) {
    const conn = buildNineRouterConnection(
      replacement.tokens.accessToken,
      replacement.tokens.refreshToken,
      replacement.tokens.idToken,
      replacement.tokens.expiresIn || 864000,
      {
        email: replacement.email,
        accountId: replacement.chatgptAccountId,
        planType: replacement.planType || 'team'
      }
    )
    const res9 = await importTo9Router(conn, detectedNineRouter.port, {
      replaceExisting: true,
      dataDir: nineRouterDataDir
    })
    record.syncedNineRouter = res9.success
    if (res9.success) {
      emit(
        `[9router] Đã tự động thêm ${replacement.email} vào 9router (cổng ${res9.port || detectedNineRouter.port})!`,
        'success',
        replacement.email
      )
    } else {
      emit(`[9router] Chưa thể đồng bộ ${replacement.email}: ${res9.error}`, 'error', replacement.email)
    }
  }

  if (autoSyncCliProxyApi && detectedCliProxy.available) {
    const resCpa = pushAccountsToCliProxyApi([replacement], detectedCliProxy.authDir, {
      createDirIfMissing: false,
      deduplicateByEmail: true
    })
    record.syncedCliProxyApi = resCpa.success
    if (resCpa.success) {
      emit(
        `[CLIProxyAPI] Đã tự động ghi ${resCpa.writtenFiles.join(', ')} vào ${resCpa.targetDir}!`,
        'success',
        replacement.email
      )
    } else {
      emit(
        `[CLIProxyAPI] Chưa thể ghi file auth cho ${replacement.email}: ${resCpa.error}`,
        'error',
        replacement.email
      )
    }
  }
}

const MAX_SWAP_ATTEMPTS = 3
const PENDING_SWAP_TTL_MS = 24 * 60 * 60 * 1000
const PROXY_POLL_MS = 30 * 1000
const PROXY_RETRIGGER_MS = 10 * 60 * 1000

let cycleRunning = false

export async function runWorkspaceAutoRotateOnce(
  options: WorkspaceRotateOptions,
  onProgress?: (ev: WorkspaceProgressEvent) => void
): Promise<WorkspaceRotateResult> {
  // Chạy tay và chạy theo lịch dùng chung danh sách swap dang dở nên không được chồng nhau
  if (cycleRunning) {
    const error = 'Đang có chu kỳ Auto-Rotate khác chạy.'
    return { success: false, busy: true, checkedMembers: 0, exhaustedCount: 0, swaps: [], error }
  }
  cycleRunning = true
  try {
    return await runRotateCycle(options, onProgress)
  } catch (err: any) {
    const error = err?.message || String(err)
    await sendSeatAlert(`Chu kỳ đổi seat bị lỗi: ${error}`)
    return { success: false, checkedMembers: 0, exhaustedCount: 0, swaps: [], error }
  } finally {
    cycleRunning = false
    await BrowserPool.closeSharedBrowser().catch(() => {})
  }
}

export const rotateTimings = { seatChecks: 3, seatCheckDelayMs: 5000, inviteMailWaitMs: 120000, inviteMailPollMs: 5000 }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function runRotateCycle(
  options: WorkspaceRotateOptions,
  onProgress?: (ev: WorkspaceProgressEvent) => void
): Promise<WorkspaceRotateResult> {
  rotateCancelled = false
  const emit = (message: string, level: 'info' | 'success' | 'error' = 'info', email?: string) => {
    const ev: WorkspaceProgressEvent = {
      time: new Date().toISOString(),
      message,
      level,
      email
    }
    onProgress?.(ev)
    broadcastWorkspaceProgress(ev)
  }
  const fail = async (message: string, email?: string) => {
    emit(message, 'error', email)
    await sendSeatAlert(message)
  }
  // Kèm giờ bắt đầu để hai lần đổi giống nhau không bị bộ chống gửi lặp nuốt mất
  const succeed = async (entry: PendingSwap, message: string) => {
    const startedAt = new Date(entry.createdAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
    await sendSeatAlert(`${message}\nLý do: ${entry.kickedReason}\nBắt đầu: ${startedAt}`)
  }
  const abort =async (error: string, email?: string): Promise<WorkspaceRotateResult> => {
    await fail(error, email)
    return { success: false, checkedMembers: 0, exhaustedCount: 0, swaps: [], error }
  }

  const threshold = Math.max(50, Math.min(100, options.quotaThresholdPercent ?? 95))
  const autoJoin = options.autoJoin ?? true
  const reloginAfterJoin = options.reloginAfterJoin ?? true
  const { autoSyncNineRouter, autoSyncCliProxyApi } = resolveProxySyncFlags(options)
  const removeKickedFromProxies = options.removeKickedFromProxies ?? true

  const owner = await vault.get(options.ownerAccountId)
  const ownerToken = owner?.tokens?.accessToken
  if (!owner || !ownerToken) {
    return abort('Tài khoản Owner không tồn tại hoặc chưa có access token.')
  }

  let workspaceId = options.workspaceAccountId?.trim() || ''
  try {
    if (!workspaceId) {
      workspaceId = await resolveWorkspaceAccountId(owner)
    }
  } catch (err: any) {
    return abort(`Không lấy được Workspace ID: ${err?.message || String(err)}`, owner.email)
  }

  emit(`Đang tải danh sách thành viên Workspace (${workspaceId})...`, 'info', owner.email)
  let overview
  try {
    overview = await getWorkspaceOverview(ownerToken, workspaceId)
  } catch (err: any) {
    return abort(`Lỗi đọc Workspace: ${err?.message || String(err)}`, owner.email)
  }
  const seatsOnHold = overview.seatsOnHold || 0
  let workspaceSeatBlocked =
    seatsOnHold > 0 &&
    overview.seatsEntitled !== undefined &&
    overview.members.length >= overview.seatsEntitled
  emit(
    `Workspace: ${overview.members.length} thành viên, ${overview.invites.length} lời mời` +
      (overview.seatsEntitled !== undefined
        ? ` • Seat khả dụng: ${overview.seatsAvailable ?? 0}/${overview.seatsEntitled}`
        : '') +
      (seatsOnHold > 0 ? ` • Đang bị OpenAI giữ (On hold): ${seatsOnHold}` : ''),
    seatsOnHold > 0 ? 'error' : 'info',
    owner.email
  )

  const allVaultAccounts = await vault.list()
  const vaultByEmail = new Map<string, Account>()
  for (const acc of allVaultAccounts) {
    vaultByEmail.set(acc.email.toLowerCase(), acc)
  }

  const memberEmails = new Set(overview.members.map((m) => m.email.toLowerCase()))
  const inWorkspaceEmails = new Set(memberEmails)
  for (const inv of overview.invites) inWorkspaceEmails.add(inv.emailAddress.toLowerCase())
  let seatCount = overview.members.length + overview.invites.length

  const allPending = loadPendingSwaps()
  const otherWorkspaces = allPending.filter((p) => p.workspaceId !== workspaceId)
  let pending = allPending.filter((p) => p.workspaceId === workspaceId)
  const persist = () => savePendingSwaps([...otherWorkspaces, ...pending])
  const drop = (entry: PendingSwap) => {
    pending = pending.filter((p) => p !== entry)
    persist()
  }

  const usedReplacementEmails = new Set<string>()
  for (const p of pending) {
    usedReplacementEmails.add(p.kickedEmail.toLowerCase())
    if (p.replacementEmail) usedReplacementEmails.add(p.replacementEmail.toLowerCase())
  }
  // Acc người dùng đã tắt trên CPA thì không đưa vào seat
  if (autoSyncCliProxyApi) {
    const { cliProxyAuthDir } = await settingsManager.get()
    for (const file of listCliProxyCodexFiles(cliProxyAuthDir).files) {
      if (file.disabled) usedReplacementEmails.add(file.email)
    }
  }
  const allowedIds =
    options.replacementAccountIds && options.replacementAccountIds.length > 0
      ? new Set(options.replacementAccountIds)
      : undefined

  const swaps: WorkspaceSwapRecord[] = []
  const settings = await settingsManager.get()
  const channel = settings.browserChannel === 'msedge' ? 'msedge' : 'chrome'

  // Tự động kiểm tra 9router & CLIProxyAPI theo đúng đích người dùng đã chọn
  const detectedNineRouter: NineRouterDetectionResult = autoSyncNineRouter
    ? await detectNineRouter(settings.nineRouterPort)
    : { available: false, hasCliAuth: false }
  const detectedCliProxy: CliProxyDetectionResult = autoSyncCliProxyApi
    ? detectCliProxyApi(settings.cliProxyAuthDir)
    : { available: false, authDir: settings.cliProxyAuthDir || '', fileCount: 0 }

  if (autoSyncNineRouter && !detectedNineRouter.available) {
    emit(`[Auto-Sync] Đã chọn đẩy 9router nhưng chưa phát hiện 9router đang chạy.`, 'info')
  }
  if (autoSyncCliProxyApi && !detectedCliProxy.available) {
    await fail(`[Auto-Sync] Đã chọn đẩy CLIProxyAPI nhưng không tìm thấy thư mục ${detectedCliProxy.authDir}.`)
  }

  // Chọn acc thay thế và check quota thật TRƯỚC khi đụng vào seat
  const chooseReplacement = async (
    exclude: string[]
  ): Promise<{ account: Account | null; coolingDownHint?: string }> => {
    const baseFilter: ReplacementFilter = {
      inWorkspaceEmails,
      usedReplacementEmails: new Set([...usedReplacementEmails, ...exclude]),
      allowedIds,
      thresholdPercent: threshold,
      preferWithPassword: autoJoin,
      requirePassword: autoJoin
    }
    const ranked = rankReplacementCandidates(allVaultAccounts, baseFilter)
    const liveExhaustedEmails = new Set<string>()
    for (const acc of ranked) {
      if (!acc.tokens?.accessToken) continue
      // Không lưu kết quả này vào Vault: đây là quota ngoài Workspace, sẽ ghi đè mốc hết quota cũ
      let quota = await fetchAccountQuota(acc.tokens.accessToken)
      if (isAuthQuotaError(quota.error) && acc.tokens.refreshToken) {
        const refRes = await refreshOAuthToken(acc.tokens.refreshToken).catch(() => ({
          tokens: undefined,
          error: 'refresh failed'
        }))
        if (refRes.tokens?.access_token) {
          const nowIso = new Date().toISOString()
          const jwtInfo = decodeJwt(refRes.tokens.access_token)
          acc.tokens = {
            accessToken: refRes.tokens.access_token,
            refreshToken: refRes.tokens.refresh_token || acc.tokens.refreshToken,
            idToken: refRes.tokens.id_token || acc.tokens.idToken,
            expiresIn: refRes.tokens.expires_in || acc.tokens.expiresIn || 864000,
            expiresAt:
              typeof jwtInfo.exp === 'number' && Number.isFinite(jwtInfo.exp)
                ? new Date(jwtInfo.exp * 1000).toISOString()
                : undefined,
            lastRefresh: nowIso
          }
          acc.status = 'ok'
          acc.lastError = undefined
          acc.updatedAt = nowIso
          await vault.upsert(acc)
          quota = await fetchAccountQuota(acc.tokens.accessToken)
        }
      }
      if (quota.error) {
        emit(`Bỏ qua acc dự phòng ${acc.email}: ${quota.error}`, 'info', acc.email)
      } else if (isQuotaExhausted(quota, threshold)) {
        emit(`Bỏ qua acc dự phòng ${acc.email}: đã hết quota`, 'info', acc.email)
        if ((quota.planType || '').toLowerCase() !== 'free') {
          liveExhaustedEmails.add(acc.email.toLowerCase())
        }
      } else {
        usedReplacementEmails.add(acc.email.toLowerCase())
        return { account: acc }
      }
    }

    // Lượt 2 (Quay vòng Pool): Khi các acc mới đã dùng hết lượt, quay về acc cũ nhất đã hồi quota
    if (reloginAfterJoin) {
      const { ready, coolingDown } = rankRecyclableCandidates(allVaultAccounts, {
        ...baseFilter,
        liveExhaustedEmails
      })
      if (ready.length > 0) {
        const recycled = ready[0]
        usedReplacementEmails.add(recycled.email.toLowerCase())
        emit(
          `Đã xoay hết lượt Pool → quay vòng lại acc cũ nhất ${recycled.email} (sẽ tự đăng nhập lại lấy token Team mới).`,
          'info',
          recycled.email
        )
        return { account: recycled }
      }
      if (coolingDown.length > 0) {
        const earliest = coolingDown[0]
        const remainMin = Math.max(1, Math.ceil((earliest.readyAtMs - Date.now()) / 60000))
        return {
          account: null,
          coolingDownHint: `${coolingDown.length} acc đang chờ hồi quota, sớm nhất ${earliest.account.email} còn ~${remainMin} phút`
        }
      }
    }

    return { account: null }
  }

  // Ghi nhận một lần thất bại; quá số lần thì bỏ acc này để chu kỳ sau chọn acc khác
  const recordFailure = async (entry: PendingSwap, message: string, invited: boolean) => {
    entry.attempts++
    const email = entry.replacementEmail as string
    let note = `sẽ thử lại (lần ${entry.attempts}/${MAX_SWAP_ATTEMPTS})`
    if (entry.attempts >= MAX_SWAP_ATTEMPTS) {
      try {
        if (invited) {
          try {
            await revokeWorkspaceInvite(ownerToken, workspaceId, email)
          } catch (revokeErr: any) {
            const msg = String(revokeErr?.message || revokeErr || '')
            const status = Number(revokeErr?.status || 0)
            // Lời mời đã bị tiêu thụ hoặc không còn tồn tại (404) thì coi như đã thu hồi
            if (status !== 404 && !/\b404\b|not found/i.test(msg)) {
              throw revokeErr
            }
          }
          inWorkspaceEmails.delete(email.toLowerCase())
          seatCount--
        }
        entry.failedReplacements.push(email.toLowerCase())
        entry.replacementEmail = undefined
        entry.invitedAt = undefined
        entry.attempts = 0
        note = 'chu kỳ sau sẽ chọn acc khác'
      } catch (err: any) {
        note = `không thu hồi được lời mời, cần xử lý tay: ${err?.message || String(err)}`
      }
    }
    persist()
    await fail(`${message} • ${note}`, email)
  }

  // Danh sách thành viên là căn cứ duy nhất để biết acc đã vào hay đã rời Workspace.
  const seesMembership = async (email: string, expected: boolean): Promise<boolean> => {
    for (let i = 0; i < rotateTimings.seatChecks; i++) {
      if (i) await sleep(rotateTimings.seatCheckDelayMs)
      const { members } = await getWorkspaceOverview(ownerToken, workspaceId)
      if (members.some((m) => m.email.toLowerCase() === email.toLowerCase()) === expected) return true
    }
    return false
  }
  const hasJoined = (email: string) => seesMembership(email, true)

  // Lượt đang chờ lấp một seat đã trống thật mà chưa có lời mời nào giữ chỗ
  const claimsEmptySeat = (p: PendingSwap) =>
    !p.joined &&
    !memberEmails.has(p.kickedEmail.toLowerCase()) &&
    !inWorkspaceEmails.has(p.replacementEmail?.toLowerCase() || '')
  const emptySeatClaims = () => pending.filter(claimsEmptySeat).length
  const seatName = (entry: PendingSwap) =>
    entry.kickedEmail ? `Seat của ${entry.kickedEmail}` : 'Seat trống'

  const waitForInviteLink = async (email: string, after: number) => {
    const gmailImap =
      settings.gmailImapEmail?.trim() && settings.gmailImapAppPassword?.trim()
        ? {
            email: settings.gmailImapEmail.trim(),
            appPassword: settings.gmailImapAppPassword.trim(),
            host: (settings.gmailImapHost || 'imap.gmail.com').trim()
          }
        : undefined
    const config = {
      workerUrl: settings.emailWorkerUrl || '',
      apiKey: settings.emailWorkerApiKey || '',
      gmailImap
    }
    const until = Date.now() + rotateTimings.inviteMailWaitMs
    let found = await fetchInviteLink(config, email, after)
    while (!found.link && !found.fatal && !rotateCancelled && Date.now() < until) {
      await sleep(rotateTimings.inviteMailPollMs)
      found = await fetchInviteLink(config, email, after)
    }
    return found
  }

  // Làm tiếp một lần đổi seat từ đúng bước còn thiếu. Trả về true khi không cần làm gì nữa.
  const completeSwap = async (entry: PendingSwap, record: WorkspaceSwapRecord): Promise<boolean> => {
    // Gỡ ở đây để lượt làm tiếp cũng gỡ, nếu không Auto-Heal sẽ đăng nhập lại acc đã bị kick
    if (entry.kickedEmail && removeKickedFromProxies && (autoSyncNineRouter || autoSyncCliProxyApi)) {
      await syncSwappedSeatToLocalProxies({
        kickedEmail: entry.kickedEmail,
        record,
        detectedNineRouter,
        detectedCliProxy,
        autoSyncNineRouter,
        autoSyncCliProxyApi,
        removeKickedFromProxies: true,
        emit
      })
    }

    let replacement = entry.replacementEmail
      ? vaultByEmail.get(entry.replacementEmail.toLowerCase())
      : undefined
    if (replacement && memberEmails.has(replacement.email.toLowerCase())) entry.joined = true

    if (!entry.joined) {
      if (workspaceSeatBlocked) {
        record.error =
          `Workspace đang có ${seatsOnHold || 1} seat bị OpenAI giữ (On hold), 0 seat trống — tạm hoãn chờ OpenAI nhả seat.`
        await fail(`${seatName(entry)}: ${record.error}`, entry.kickedEmail || undefined)
        return false
      }
      if (replacement && inWorkspaceEmails.has(replacement.email.toLowerCase())) {
        record.invited = true
      } else {
        if (seatCount >= entry.targetSeatCount) {
          emit(`${seatName(entry)} đã được lấp bằng cách khác, bỏ qua.`, 'info', entry.kickedEmail || undefined)
          return true
        }
        if (overview.seatsEntitled !== undefined && seatCount >= overview.seatsEntitled) {
          record.error =
            seatsOnHold > 0
              ? `Workspace đang có ${seatsOnHold} seat bị OpenAI giữ (On hold), 0 seat trống — tạm hoãn chờ OpenAI nhả seat.`
              : `Workspace đã đủ ${overview.seatsEntitled}/${overview.seatsEntitled} seat, không còn seat trống để mời thêm.`
          await fail(`${seatName(entry)}: ${record.error}`, entry.kickedEmail || undefined)
          return false
        }
        if (!replacement) {
          const picked = await chooseReplacement(entry.failedReplacements)
          replacement = picked.account ?? undefined
          if (!replacement) {
            record.error = picked.coolingDownHint
              ? `Không còn tài khoản dự phòng nào đủ điều kiện (${picked.coolingDownHint}).`
              : 'Không còn tài khoản dự phòng nào đủ điều kiện.'
            await fail(`${seatName(entry)} chưa lấp được: ${record.error}`, entry.kickedEmail || undefined)
            return false
          }
          entry.replacementEmail = replacement.email
          entry.invitedAt = undefined
          entry.attempts = 0
          persist()
        }
        record.replacementEmail = replacement.email
        try {
          const inviteSentAt = new Date().toISOString()
          emit(`Đang mời ${replacement.email} vào seat trống...`, 'info', replacement.email)
          await inviteWorkspaceMembers(ownerToken, workspaceId, [replacement.email])
          record.invited = true
          entry.invitedAt = inviteSentAt
          persist()
          inWorkspaceEmails.add(replacement.email.toLowerCase())
          seatCount++
          emit(`Đã gửi lời mời Workspace tới ${replacement.email}.`, 'success', replacement.email)
        } catch (err: any) {
          record.error = `Gửi lời mời thất bại: ${err?.message || String(err)}`
          await recordFailure(entry, `Mời ${replacement.email} lỗi: ${record.error}`, false)
          return false
        }
      }
      record.replacementEmail = replacement.email

      // Acc từng ở trong Workspace được vào lại ngay khi mời, không cần xác nhận.
      let joined = false
      try {
        emit(`Đang kiểm tra seat của ${replacement.email}...`, 'info', replacement.email)
        joined = await hasJoined(replacement.email)
      } catch (err: any) {
        record.error = `Không kiểm tra được seat: ${err?.message || String(err)}`
        await fail(`${replacement.email}: ${record.error} • sẽ thử lại`, replacement.email)
        return false
      }

      if (!joined) {
        if (!autoJoin) {
          const done = entry.kickedEmail ? `Đã kick ${entry.kickedEmail} và mời` : 'Seat trống: đã mời'
          await succeed(entry, `✅ ${done} ${replacement.email}, chờ tham gia tay`)
          return true
        }
        if (!replacement.credential?.password) {
          await recordFailure(entry, `${replacement.email} không có mật khẩu để Auto-Join`, true)
          return false
        }

        emit(`Seat còn trống, đang chờ thư mời gửi tới ${replacement.email}...`, 'info', replacement.email)
        const inviteAfterMs =
          entry.invitedAt && Number.isFinite(Date.parse(entry.invitedAt))
            ? Date.parse(entry.invitedAt) - 30 * 1000
            : Date.parse(entry.createdAt) - 5 * 60 * 1000
        const mail = await waitForInviteLink(replacement.email, inviteAfterMs)
        if (!mail.link) {
          record.error = `Không lấy được link mời: ${mail.error}`
          // Lỗi cấu hình Worker thì đổi acc cũng vô ích: giữ lời mời, không tính lượt.
          if (mail.fatal) {
            await fail(`Auto-Join ${replacement.email} chưa xong: ${record.error}`, replacement.email)
            return false
          }
          await recordFailure(entry, `Auto-Join ${replacement.email} chưa xong: ${record.error}`, true)
          return false
        }

        let joinSession: any
        let joinError = ''
        let joinSeatFilled = false
        try {
          joinSession = await BrowserPool.createSession({ headless: !options.headed, channel })
          const joinRes = await runWorkspaceJoinFlow(
            joinSession.page,
            replacement.email,
            replacement.credential.password,
            replacement.credential.totpSecret,
            (step) => emit(step, 'info', replacement!.email),
            mail.link
          )
          if (!joinRes.success) {
            joinError = joinRes.error || 'không rõ lý do'
            joinSeatFilled = Boolean(joinRes.seatFilled)
          }
          joined = await hasJoined(replacement.email)
        } catch (err: any) {
          joinError = err?.message || String(err)
        } finally {
          if (joinSession) {
            await BrowserPool.safeClose(joinSession.browser, joinSession.context)
          }
        }
        if (!joined) {
          if (joinSeatFilled) {
            workspaceSeatBlocked = true
            try {
              await revokeWorkspaceInvite(ownerToken, workspaceId, replacement.email)
              inWorkspaceEmails.delete(replacement.email.toLowerCase())
              seatCount--
            } catch {
              // Bỏ qua nếu lời mời đã bị tiêu thụ
            }
            entry.replacementEmail = undefined
            entry.invitedAt = undefined
            entry.attempts = 0
            persist()
            record.error = joinError
            await fail(
              `Tạm dừng đổi seat vì OpenAI báo hết chỗ / seat đang On hold (${replacement.email}): ${joinError}`,
              replacement.email
            )
            return false
          }
          record.error = joinError || 'đã mở link mời nhưng acc chưa có trong Workspace'
          await recordFailure(entry, `Auto-Join ${replacement.email} chưa xong: ${record.error}`, true)
          return false
        }
      }
      entry.joined = true
      entry.attempts = 0
      persist()
      emit(`${replacement.email} đã có trong Workspace.`, 'success', replacement.email)
    }

    if (!replacement) return true
    record.replacementEmail = replacement.email
    record.invited = true
    record.joined = true

    if (reloginAfterJoin) {
      let loginSession: any
      let loginError = ''
      try {
        if (!replacement.credential?.password) throw new Error('chưa lưu mật khẩu trong Vault')
        await callbackServer.start()
        loginSession = await BrowserPool.createSession({ headless: !options.headed, channel })
        const loginRes = await runLoginFlow(
          loginSession.page,
          replacement.email,
          replacement.credential.password,
          replacement.credential.totpSecret,
          (step) => emit(`[Cập nhật Token] ${step}`, 'info', replacement!.email)
        )
        if (loginRes.success && loginRes.tokens) {
          const now = new Date().toISOString()
          replacement.tokens = {
            webOnly: loginRes.webOnly,
            accessToken: loginRes.tokens.access_token,
            refreshToken: loginRes.tokens.refresh_token,
            idToken: loginRes.tokens.id_token,
            expiresIn: loginRes.tokens.expires_in || 864000,
            lastRefresh: now
          }
          replacement.chatgptAccountId = loginRes.accountId || workspaceId
          replacement.planType = loginRes.planType || 'team'
          replacement.status = 'ok'
          replacement.lastError = undefined
          replacement.quota = undefined
          replacement.quotaCooldownUntil = undefined
          replacement.updatedAt = now
          await vault.upsert(replacement)
          record.reloggedIn = true
          emit(`Đã cập nhật OAuth Token Team mới cho ${replacement.email}!`, 'success', replacement.email)
        } else {
          loginError = loginRes.error || 'đăng nhập không trả token'
        }
      } catch (err: any) {
        loginError = err?.message || String(err)
      } finally {
        if (loginSession) {
          await BrowserPool.safeClose(loginSession.browser, loginSession.context)
        }
      }
      if (loginError) {
        record.error = loginError
        entry.attempts++
        persist()
        const giveUp = entry.attempts >= MAX_SWAP_ATTEMPTS
        await fail(
          `${replacement.email} đã join nhưng chưa lấy được token: ${loginError}` +
            (giveUp ? ' • cần đăng nhập tay' : ' • sẽ thử lại'),
          replacement.email
        )
        return giveUp
      }
    }

    // Đăng nhập lại cũng chỉ ra session web nên không thử lại, báo để xử lý tay.
    if (replacement.tokens?.webOnly) {
      await fail(`${replacement.email} dính phone verify, chỉ có session web, không đẩy được lên proxy.`, replacement.email)
      return true
    }

    if (autoSyncNineRouter || autoSyncCliProxyApi) {
      await syncSwappedSeatToLocalProxies({
        replacement,
        record,
        detectedNineRouter,
        detectedCliProxy,
        autoSyncNineRouter,
        autoSyncCliProxyApi,
        removeKickedFromProxies: false,
        emit
      })
      if (record.syncedCliProxyApi === false || record.syncedNineRouter === false) {
        await fail(`Đổi seat xong nhưng chưa đẩy được ${replacement.email} lên proxy.`, replacement.email)
        return true
      }
    }
    if (seatReadyListener && replacement.tokens?.accessToken && !replacement.tokens.webOnly) {
      await Promise.resolve(
        seatReadyListener({
          email: replacement.email,
          workspaceId,
          kickedEmail: entry.kickedEmail || undefined
        })
      ).catch((err) => {
        console.warn('[WorkspaceRotate] seatReadyListener error:', err?.message || err)
      })
    }
    await succeed(
      entry,
      entry.kickedEmail
        ? `✅ Đổi seat thành công: ${entry.kickedEmail} → ${replacement.email}`
        : `✅ Đã lấp seat trống: ${replacement.email}`
    )
    return true
  }

  // A. Làm nốt các seat còn dang dở từ chu kỳ trước
  for (const entry of [...pending]) {
    if (rotateCancelled) break
    if (memberEmails.has(entry.kickedEmail.toLowerCase())) {
      drop(entry) // chưa kick được, hoặc đã được thêm lại
      usedReplacementEmails.delete(entry.replacementEmail?.toLowerCase() || '')
      continue
    }
    if (Date.now() - new Date(entry.createdAt).getTime() > PENDING_SWAP_TTL_MS) {
      await fail(`${seatName(entry)}: quá 24 giờ chưa lấp được, cần xử lý tay.`, entry.kickedEmail || undefined)
      drop(entry)
      continue
    }
    const record: WorkspaceSwapRecord = {
      kickedEmail: entry.kickedEmail,
      kickedReason: entry.kickedReason,
      kicked: Boolean(entry.kickedEmail),
      invited: false,
      joined: false,
      reloggedIn: false
    }
    if (await completeSwap(entry, record)) drop(entry)
    else persist()
    swaps.push(record)
  }

  // B. Quét quota. Bỏ qua Owner và acc đang được đưa vào seat
  const pendingReplacements = new Set(pending.map((p) => p.replacementEmail?.toLowerCase()))
  const nonOwnerMembers = overview.members.filter(
    (m) =>
      m.email.toLowerCase() !== owner.email.toLowerCase() &&
      !m.role.toLowerCase().includes('owner') &&
      !pendingReplacements.has(m.email.toLowerCase())
  )
  const proxyReported = new Set((options.proxyQuotaEmails || []).map((e) => e.toLowerCase()))

  // Tự phục hồi token Seat khi gặp 401/403 (không cần bật Auto-Heal):
  // Lớp 1: OAuth Refresh nhanh (~1s) -> Lớp 2: Playwright tự đăng nhập lại bằng email|pass|2FA.
  const healSeatToken = async (
    vaultAcc: Account,
    reason: string
  ): Promise<{ healed: boolean; quota?: Awaited<ReturnType<typeof fetchAccountQuota>>; error?: string }> => {
    const emailLower = vaultAcc.email.toLowerCase()
    let refreshErr = ''

    // Lớp 1: Thử OAuth Refresh nhanh nếu có refresh_token
    if (vaultAcc.tokens?.refreshToken && !vaultAcc.tokens.webOnly) {
      emit(`Token Seat ${vaultAcc.email} lỗi (${reason}) → đang thử OAuth Refresh...`, 'info', vaultAcc.email)
      try {
        const refRes = await refreshOAuthToken(vaultAcc.tokens.refreshToken)
        if (refRes.tokens?.access_token) {
          const now = new Date().toISOString()
          const jwtInfo = decodeJwt(refRes.tokens.access_token)
          vaultAcc.tokens = {
            accessToken: refRes.tokens.access_token,
            refreshToken: refRes.tokens.refresh_token || vaultAcc.tokens.refreshToken,
            idToken: refRes.tokens.id_token || vaultAcc.tokens.idToken,
            expiresIn: refRes.tokens.expires_in || vaultAcc.tokens.expiresIn || 864000,
            expiresAt:
              typeof jwtInfo.exp === 'number' && Number.isFinite(jwtInfo.exp)
                ? new Date(jwtInfo.exp * 1000).toISOString()
                : undefined,
            lastRefresh: now
          }
          if (jwtInfo.accountId) vaultAcc.chatgptAccountId = jwtInfo.accountId
          if (jwtInfo.planType) vaultAcc.planType = jwtInfo.planType
          vaultAcc.status = 'ok'
          vaultAcc.lastError = undefined
          vaultAcc.updatedAt = now
          await vault.upsert(vaultAcc)

          const freshQuota = await fetchAccountQuota(vaultAcc.tokens.accessToken, workspaceId)
          if (!isAuthQuotaError(freshQuota.error)) {
            seatReloginCooldowns.delete(emailLower)
            emit(`Đã làm mới OAuth Token thành công cho Seat ${vaultAcc.email}!`, 'success', vaultAcc.email)
            return { healed: true, quota: freshQuota }
          }
          refreshErr = freshQuota.error || 'token sau refresh vẫn bị 401'
        } else {
          refreshErr = refRes.error || 'OAuth Refresh không trả token'
        }
      } catch (err: any) {
        refreshErr = err?.message || String(err)
      }
    }

    if (rotateCancelled) {
      return { healed: false, error: 'đã dừng theo yêu cầu người dùng' }
    }

    // Lớp 2: Playwright tự đăng nhập lại
    const cooldownUntil = seatReloginCooldowns.get(emailLower) || 0
    if (cooldownUntil > Date.now()) {
      const remainMin = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 60000))
      return { healed: false, error: `đang tạm nghỉ sau lần đăng nhập lỗi (còn ~${remainMin} phút)` }
    }

    if (!vaultAcc.credential?.password) {
      return {
        healed: false,
        error: refreshErr
          ? `${refreshErr} và chưa lưu mật khẩu trong Vault để tự đăng nhập lại`
          : 'chưa lưu mật khẩu trong Vault để tự đăng nhập lại'
      }
    }

    emit(
      refreshErr
        ? `OAuth Refresh Seat ${vaultAcc.email} thất bại (${refreshErr}) → tự mở trình duyệt đăng nhập lại...`
        : `Token Seat ${vaultAcc.email} hết hạn (${reason}) → tự mở trình duyệt đăng nhập lại...`,
      'info',
      vaultAcc.email
    )

    let loginSession: any
    let loginError = ''
    try {
      await callbackServer.start()
      loginSession = await BrowserPool.createSession({ headless: !options.headed, channel })
      const loginRes = await runLoginFlow(
        loginSession.page,
        vaultAcc.email,
        vaultAcc.credential.password,
        vaultAcc.credential.totpSecret,
        (step) => emit(`[Tự đăng nhập lại Seat] ${step}`, 'info', vaultAcc.email)
      )
      if (loginRes.success && loginRes.tokens) {
        if (loginRes.webOnly) {
          loginError = 'dính phone verify, chỉ lấy được session web'
        } else {
          const now = new Date().toISOString()
          const jwtInfo = decodeJwt(loginRes.tokens.access_token)
          vaultAcc.tokens = {
            accessToken: loginRes.tokens.access_token,
            refreshToken: loginRes.tokens.refresh_token,
            idToken: loginRes.tokens.id_token,
            expiresIn: loginRes.tokens.expires_in || 864000,
            expiresAt:
              typeof jwtInfo.exp === 'number' && Number.isFinite(jwtInfo.exp)
                ? new Date(jwtInfo.exp * 1000).toISOString()
                : undefined,
            lastRefresh: now
          }
          vaultAcc.chatgptAccountId = loginRes.accountId || workspaceId
          vaultAcc.planType = loginRes.planType || 'team'
          vaultAcc.status = 'ok'
          vaultAcc.lastError = undefined
          vaultAcc.updatedAt = now
          await vault.upsert(vaultAcc)
          seatReloginCooldowns.delete(emailLower)
          emit(`Đã tự đăng nhập lại và cập nhật token mới cho Seat ${vaultAcc.email}!`, 'success', vaultAcc.email)
          const freshQuota = await fetchAccountQuota(vaultAcc.tokens.accessToken, workspaceId)
          return { healed: true, quota: freshQuota }
        }
      } else {
        loginError = loginRes.error || 'đăng nhập không trả token'
      }
    } catch (err: any) {
      loginError = err?.message || String(err)
    } finally {
      if (loginSession) {
        await BrowserPool.safeClose(loginSession.browser, loginSession.context)
      }
    }

    seatReloginCooldowns.set(emailLower, Date.now() + SEAT_RELOGIN_COOLDOWN_MS)
    return { healed: false, error: loginError }
  }

  let checkedMembers = 0
  const exhaustedMembers: Array<{ id: string; email: string; reason: string; quota?: AccountQuota }> = []

  for (const member of nonOwnerMembers) {
    if (rotateCancelled) break
    const vaultAcc = vaultByEmail.get(member.email.toLowerCase())
    if (!vaultAcc) {
      await fail(`Không check được quota cho ${member.email}: chưa lưu tài khoản trong Vault`, member.email)
      continue
    }

    let tokenHealed = false
    let quota: Awaited<ReturnType<typeof fetchAccountQuota>> | undefined

    if (!vaultAcc.tokens?.accessToken || vaultAcc.tokens.webOnly) {
      if (vaultAcc.credential?.password) {
        const heal = await healSeatToken(vaultAcc, 'chưa có OAuth token hợp lệ')
        if (!heal.healed || !vaultAcc.tokens?.accessToken) {
          await fail(
            `Không check được quota cho ${member.email}: chưa lưu token trong Vault • Tự đăng nhập lại thất bại: ${heal.error || 'không rõ lý do'}`,
            member.email
          )
          continue
        }
        tokenHealed = true
        quota = heal.quota
      } else {
        await fail(`Không check được quota cho ${member.email}: chưa lưu token trong Vault`, member.email)
        continue
      }
    }

    checkedMembers++
    if (!quota) {
      emit(`Đang check quota thành viên ${member.email}...`, 'info', member.email)
      quota = await fetchAccountQuota(vaultAcc.tokens.accessToken, workspaceId)
    }

    if (quota.error && isAuthQuotaError(quota.error)) {
      const heal = await healSeatToken(vaultAcc, quota.error)
      if (heal.healed && heal.quota) {
        tokenHealed = true
        quota = heal.quota
      } else {
        vaultAcc.quota = quota
        vaultAcc.status = 'expired'
        vaultAcc.lastError = quota.error
        vaultAcc.updatedAt = new Date().toISOString()
        await vault.upsert(vaultAcc)
        await fail(
          `Không check được quota cho ${member.email}: ${quota.error} • Tự đăng nhập lại thất bại: ${heal.error || 'không rõ lý do'}`,
          member.email
        )
        continue
      }
    }

    vaultAcc.quota = quota
    if (quota.planType) vaultAcc.planType = quota.planType
    if (!quota.error) {
      vaultAcc.status = 'ok'
      vaultAcc.lastError = undefined
    }
    vaultAcc.updatedAt = new Date().toISOString()
    await vault.upsert(vaultAcc)

    if (quota.error) {
      await fail(`Không check được quota cho ${member.email}: ${quota.error}`, member.email)
      continue
    }

    if (tokenHealed && (autoSyncNineRouter || autoSyncCliProxyApi)) {
      const dummyRecord: WorkspaceSwapRecord = {
        kickedEmail: '',
        kickedReason: '',
        replacementEmail: vaultAcc.email,
        kicked: false,
        invited: false,
        joined: true,
        reloggedIn: true
      }
      await syncSwappedSeatToLocalProxies({
        replacement: vaultAcc,
        record: dummyRecord,
        detectedNineRouter,
        detectedCliProxy,
        autoSyncNineRouter,
        autoSyncCliProxyApi,
        removeKickedFromProxies: false,
        emit
      }).catch(() => {})
    }

    const maxUsed = getMaxQuotaUsedPercent(quota)
    const source = proxyReported.has(member.email.toLowerCase())
      ? autoSyncCliProxyApi
        ? 'CPA báo, đã xác nhận: '
        : 'Phát hiện sớm, đã xác nhận: '
      : ''
    if (isQuotaExhausted(quota, threshold)) {
      const reason = `${source}Hết quota (${maxUsed}% >= ngưỡng ${threshold}%)`
      emit(`Phát hiện ${member.email} ${reason}`, 'error', member.email)
      exhaustedMembers.push({ id: member.id, email: member.email, reason, quota })
    } else {
      const note = source
        ? `${autoSyncCliProxyApi ? 'CPA' : 'Codex'} báo hết quota nhưng quota thật chưa tới ngưỡng, không đổi`
        : 'vẫn còn quota'
      emit(`${member.email} ${note} (đã dùng ${maxUsed >= 0 ? maxUsed : 0}%)`, 'info', member.email)
      if (tokenHealed && seatReadyListener && vaultAcc.tokens?.accessToken && !vaultAcc.tokens.webOnly) {
        await Promise.resolve(
          seatReadyListener({
            email: vaultAcc.email,
            workspaceId,
            tokenHealed: true
          })
        ).catch((err) => {
          console.warn('[WorkspaceRotate] seatReadyListener error after token heal:', err?.message || err)
        })
      }
    }
  }

  // C. Đổi seat
  for (const ex of exhaustedMembers) {
    if (rotateCancelled) {
      emit('Đã dừng chu kỳ đổi Seat theo yêu cầu người dùng.', 'info')
      break
    }
    if (workspaceSeatBlocked) {
      emit(
        `Tạm hoãn kick ${ex.email} vì Workspace đang có seat bị OpenAI giữ (On hold) / hết chỗ trống.`,
        'error',
        ex.email
      )
      break
    }
    const record: WorkspaceSwapRecord = {
      kickedEmail: ex.email,
      kickedReason: ex.reason,
      kicked: false,
      invited: false,
      joined: false,
      reloggedIn: false
    }
    swaps.push(record)

    const picked = await chooseReplacement([])
    const replacement = picked.account
    if (!replacement) {
      record.error = picked.coolingDownHint
        ? `Không còn tài khoản dự phòng nào đủ điều kiện trong Pool/Vault để thay thế (${picked.coolingDownHint}).`
        : 'Không còn tài khoản dự phòng nào đủ điều kiện trong Pool/Vault để thay thế.'
      await fail(`${ex.email}: ${record.error}`, ex.email)
      continue
    }
    record.replacementEmail = replacement.email

    const vacancies = emptySeatClaims()
    const entry: PendingSwap = {
      workspaceId,
      kickedEmail: ex.email,
      kickedReason: ex.reason,
      replacementEmail: replacement.email,
      targetSeatCount: seatCount + vacancies,
      joined: false,
      attempts: 0,
      failedReplacements: [],
      createdAt: new Date().toISOString()
    }
    // Ghi trước khi kick: nếu process chết giữa chừng thì chu kỳ sau vẫn biết để làm tiếp
    pending.push(entry)
    persist()

    try {
      emit(`Đang Auto-Kick ${ex.email} khỏi Workspace...`, 'info', ex.email)
      await removeWorkspaceMember(ownerToken, workspaceId, ex.id)
    } catch (err: any) {
      // Hết giờ chờ không có nghĩa là chưa kick: OpenAI có thể đã xoá xong, phải đọc lại danh sách
      if (!(await seesMembership(ex.email, false).catch(() => false))) {
        // Giữ lượt đổi: bước A chu kỳ sau sẽ làm tiếp nếu acc đã rời, bỏ nếu vẫn còn
        record.error = `Kick thất bại: ${err?.message || String(err)}`
        await fail(`Lỗi kick ${ex.email}: ${record.error} • chu kỳ sau kiểm tra lại`, ex.email)
        continue
      }
    }
    record.kicked = true
    inWorkspaceEmails.delete(ex.email.toLowerCase())
    memberEmails.delete(ex.email.toLowerCase())
    usedReplacementEmails.add(ex.email.toLowerCase())
    seatCount--
    const kickedVaultAcc = vaultByEmail.get(ex.email.toLowerCase())
    if (kickedVaultAcc) {
      const nowIso = new Date().toISOString()
      kickedVaultAcc.planType = 'free'
      kickedVaultAcc.chatgptAccountId = undefined
      kickedVaultAcc.lastKickedAt = nowIso
      kickedVaultAcc.quotaCooldownUntil = computeQuotaCooldownUntil(
        ex.quota ?? kickedVaultAcc.quota,
        threshold
      )
      kickedVaultAcc.updatedAt = nowIso
      await vault.upsert(kickedVaultAcc)
    }
    emit(`Đã kick ${ex.email} khỏi Workspace thành công.`, 'success', ex.email)

    if (await completeSwap(entry, record)) drop(entry)
    else persist()
  }

  // D. Lấp seat đang trống mà không lượt nào giữ (kick tay, acc tự rời, lượt cũ bị bỏ)
  if (workspaceSeatBlocked) {
    // Workspace đang bị On hold / báo hết chỗ -> không mở thêm swap mới trong chu kỳ này
  } else if (overview.seatsEntitled === undefined) {
    await fail('Không đọc được số seat đã mua nên chưa kiểm tra được seat trống.')
  } else {
    let empty = overview.seatsEntitled - seatCount - emptySeatClaims()
    while (empty-- > 0 && !rotateCancelled) {
      const entry: PendingSwap = {
        workspaceId,
        kickedEmail: '',
        kickedReason: 'Seat đang trống',
        targetSeatCount: seatCount + emptySeatClaims() + 1,
        joined: false,
        attempts: 0,
        failedReplacements: [],
        createdAt: new Date().toISOString()
      }
      pending.push(entry)
      persist()
      const record: WorkspaceSwapRecord = {
        kickedEmail: '',
        kickedReason: entry.kickedReason,
        kicked: false,
        invited: false,
        joined: false,
        reloggedIn: false
      }
      swaps.push(record)
      if (await completeSwap(entry, record)) drop(entry)
      else persist()
    }
  }

  const unfinished = pending.length
  if (swaps.length === 0 && unfinished === 0) {
    emit(`Hoàn tất quét ${checkedMembers} thành viên: không có seat nào cần đổi.`, 'success')
  } else {
    emit(
      `Hoàn tất chu kỳ Auto-Rotate: ${exhaustedMembers.length} seat hết quota, ${unfinished} seat còn dang dở.`,
      unfinished > 0 ? 'error' : 'success'
    )
  }

  return {
    success: true,
    checkedMembers,
    exhaustedCount: exhaustedMembers.length,
    swaps,
    workspaceEmails: [...inWorkspaceEmails]
  }
}

interface PersistedWorkspaceMonitorState {
  running: boolean
  options?: WorkspaceRotateOptions & { intervalMinutes?: number }
  lastRunAt?: string
  lastSummary?: string
}

export class WorkspaceAutoRotateMonitor {
  private timer: NodeJS.Timeout | null = null
  private proxyTimer: NodeJS.Timeout | null = null
  private isExecuting = false
  private queuedTriggerEmails: Set<string> | null = null
  private activeOptions?: WorkspaceRotateOptions & { intervalMinutes?: number }
  private workspaceEmails?: Set<string>
  private proxyTriggeredAt = new Map<string, number>()
  private status: WorkspaceMonitorStatus & {
    options?: WorkspaceRotateOptions & { intervalMinutes?: number }
  } = {
    running: false,
    intervalMinutes: 15,
    quotaThresholdPercent: 95
  }

  constructor(
    private deps: {
      run?: typeof runWorkspaceAutoRotateOnce
      listProxyCredentials?: typeof listCliProxyRuntimeCredentials
    } = {}
  ) {}

  private getStateFilePath(): string {
    return path.join(getAppDataDir(), 'workspace-monitor.json')
  }

  private persistState(running: boolean): void {
    try {
      const filePath = this.getStateFilePath()
      const dir = path.dirname(filePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      const payload: PersistedWorkspaceMonitorState = {
        running,
        options: this.activeOptions,
        lastRunAt: this.status.lastRunAt,
        lastSummary: this.status.lastSummary
      }
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf-8')
    } catch (err) {
      console.warn('[WorkspaceMonitor] Failed to persist monitor state:', err)
    }
  }

  public restoreFromDisk(): WorkspaceMonitorStatus {
    try {
      const filePath = this.getStateFilePath()
      if (!fs.existsSync(filePath)) return this.getStatus()
      const raw = fs.readFileSync(filePath, 'utf-8')
      const parsed = JSON.parse(raw) as PersistedWorkspaceMonitorState
      if (parsed.options) {
        this.activeOptions = parsed.options
      }
      if (parsed.lastRunAt) this.status.lastRunAt = parsed.lastRunAt
      if (parsed.lastSummary) this.status.lastSummary = parsed.lastSummary
      if (parsed.running && parsed.options?.ownerAccountId) {
        console.log(
          `[WorkspaceMonitor] Khôi phục tiến trình Auto-Rotate Seat định kỳ mỗi ${parsed.options.intervalMinutes || 15} phút (Owner: ${parsed.options.ownerAccountId})`
        )
        return this.start(parsed.options, { skipImmediateTick: true })
      }
    } catch (err) {
      console.warn('[WorkspaceMonitor] Failed to restore monitor state:', err)
    }
    return this.getStatus()
  }

  public getOwnerAccountId(): string | undefined {
    return this.activeOptions?.ownerAccountId || this.status.ownerAccountId
  }

  public isRunning(): boolean {
    return this.status.running
  }

  public getStatus(): WorkspaceMonitorStatus & {
    options?: WorkspaceRotateOptions & { intervalMinutes?: number }
  } {
    return {
      ...this.status,
      options: this.activeOptions ? { ...this.activeOptions } : undefined
    }
  }

  public start(
    options: WorkspaceRotateOptions & { intervalMinutes?: number },
    control?: { skipImmediateTick?: boolean }
  ): WorkspaceMonitorStatus {
    this.stop({ persist: false })
    const intervalMinutes = Math.max(2, Math.min(240, options.intervalMinutes || 15))
    this.activeOptions = { ...options, intervalMinutes }
    this.workspaceEmails = undefined
    this.proxyTriggeredAt.clear()
    this.status = {
      running: true,
      intervalMinutes,
      ownerAccountId: options.ownerAccountId,
      workspaceAccountId: options.workspaceAccountId,
      quotaThresholdPercent: options.quotaThresholdPercent ?? 95,
      lastRunAt: this.status.lastRunAt,
      lastSummary: this.status.lastSummary
    }
    this.persistState(true)

    if (!control?.skipImmediateTick) {
      this.tick().catch(() => {})
    }
    this.timer = setInterval(() => {
      this.tick().catch(() => {})
    }, intervalMinutes * 60 * 1000)
    if (resolveProxySyncFlags(options).autoSyncCliProxyApi) {
      this.proxyTimer = setInterval(() => {
        this.pollProxyQuota().catch(() => {})
      }, PROXY_POLL_MS)
    }

    return this.getStatus()
  }

  public stop(control?: { persist?: boolean }): WorkspaceMonitorStatus {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.proxyTimer) {
      clearInterval(this.proxyTimer)
      this.proxyTimer = null
    }
    this.queuedTriggerEmails = null
    this.status.running = false
    if (control?.persist !== false) {
      this.persistState(false)
    }
    return this.getStatus()
  }

  /** Trả về false nếu chu kỳ không chạy được vì đang bận */
  private async tick(proxyQuotaEmails: string[] = []): Promise<boolean> {
    const options = this.activeOptions
    if (this.isExecuting || !this.status.running || !options) return false
    this.isExecuting = true
    try {
      const run = this.deps.run || runWorkspaceAutoRotateOnce
      const res = await run(proxyQuotaEmails.length > 0 ? { ...options, proxyQuotaEmails } : options)
      if (res.busy) return false
      if (res.workspaceEmails) this.workspaceEmails = new Set(res.workspaceEmails)
      this.status.lastRunAt = new Date().toISOString()
      this.status.lastSummary = res.success
        ? `Quét ${res.checkedMembers} TV • Hết quota: ${res.exhaustedCount} • Đã đổi: ${res.swaps.filter((s) => s.invited).length}`
        : `Lỗi: ${res.error}`
      this.persistState(this.status.running)
      return true
    } finally {
      this.isExecuting = false
      if (this.queuedTriggerEmails && this.status.running) {
        const queued = [...this.queuedTriggerEmails]
        this.queuedTriggerEmails = null
        setTimeout(() => {
          this.tick(queued).catch(() => {})
        }, 0)
      }
    }
  }

  /** CPA không tự đẩy sự kiện ra ngoài nên phải hỏi định kỳ xem seat nào đang bị chặn vì quota. */
  public async pollProxyQuota(now = Date.now()): Promise<void> {
    if (!this.status.running || this.isExecuting) return
    if (this.activeOptions && !resolveProxySyncFlags(this.activeOptions).autoSyncCliProxyApi) return
    const list = this.deps.listProxyCredentials || listCliProxyRuntimeCredentials
    const settings = await settingsManager.get()
    const { available, credentials, error } = await list(settings.cliProxyAuthDir)
    if (!available) {
      await sendSeatAlert(`Không đọc được trạng thái CLIProxyAPI nên trigger sớm không hoạt động: ${error}`)
      return
    }
    const emails = [
      ...new Set(credentials.filter((c) => c.quotaExceeded).map((c) => c.email.toLowerCase()))
    ].filter(
      (email) =>
        (!this.workspaceEmails || this.workspaceEmails.has(email)) &&
        now - (this.proxyTriggeredAt.get(email) ?? 0) >= PROXY_RETRIGGER_MS
    )
    if (emails.length === 0 || this.isExecuting) return
    for (const email of emails) this.proxyTriggeredAt.set(email, now)
    console.log(`[WorkspaceMonitor] CPA báo ${emails.length} acc hết quota, chạy chu kỳ đổi seat ngay`)
    // Bị bận (ví dụ đang chạy tay) thì bỏ đánh dấu để lần hỏi sau thử lại
    if (!(await this.tick(emails))) {
      for (const email of emails) this.proxyTriggeredAt.delete(email)
    }
  }

  public triggerNow(proxyQuotaEmails: string[] = []): void {
    // Acc ngoài Workspace hết quota thì không có seat nào để đổi.
    const members = proxyQuotaEmails.filter(
      (email) => !this.workspaceEmails || this.workspaceEmails.has(email.toLowerCase())
    )
    if (proxyQuotaEmails.length > 0 && members.length === 0) return
    if (!this.status.running || !this.activeOptions) return
    if (this.isExecuting) {
      if (!this.queuedTriggerEmails) this.queuedTriggerEmails = new Set<string>()
      for (const email of members) this.queuedTriggerEmails.add(email)
      return
    }
    this.tick(members).catch(() => {})
  }
}

export const workspaceAutoRotateMonitor = new WorkspaceAutoRotateMonitor()
