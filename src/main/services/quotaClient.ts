import crypto from 'crypto'
import { Account, AccountQuota, QuotaWindow, ResetCredits } from '../store/models'
import { vault } from '../store/vault'
import {
  getCurrentCodexEmail,
  restartRunningCodexAppServers,
  useAccountForCodex
} from '../codexSwitch'
import { settingsManager } from '../store/settings'
import { listNineRouterCodexConnections } from '../integrations/nineRouter'
import { listCliProxyCodexFiles, listCliProxyRuntimeCredentials } from '../integrations/cliProxyApi'

const WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const WHAM_RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
const WHAM_RESET_CREDITS_CONSUME_URL =
  'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume'
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export interface ResetCreditItem {
  id: string
  resetType?: string
  isSupportedByPlan: boolean
  status: string
  grantedAt?: string
  expiresAt?: string
  title?: string
  description?: string
}

function buildWhamHeaders(accessToken: string, chatgptAccountId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken.trim()}`,
    Accept: 'application/json',
    'User-Agent': DEFAULT_UA
  }
  if (chatgptAccountId?.trim()) {
    headers['ChatGPT-Account-Id'] = chatgptAccountId.trim()
  }
  return headers
}

function parseWindow(raw: any): QuotaWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const used = Number(raw.used_percent ?? raw.usedPercent)
  if (!Number.isFinite(used)) return undefined

  const limitWindowSeconds = Number(raw.limit_window_seconds ?? raw.limitWindowSeconds)
  const resetAfterSeconds = Number(raw.reset_after_seconds ?? raw.resetAfterSeconds)
  const resetAt = Number(raw.reset_at ?? raw.resetAt)

  return {
    usedPercent: Math.max(0, Math.min(100, Math.round(used * 10) / 10)),
    limitWindowSeconds: Number.isFinite(limitWindowSeconds) ? limitWindowSeconds : undefined,
    resetAfterSeconds: Number.isFinite(resetAfterSeconds) ? resetAfterSeconds : undefined,
    resetAt: Number.isFinite(resetAt) ? resetAt : undefined
  }
}

export function parseWhamUsageResponse(data: any, checkedAt = new Date().toISOString()): AccountQuota {
  const rateLimit = data?.rate_limit || data?.rateLimit || {}
  const primary =
    parseWindow(rateLimit.primary_window || rateLimit.primaryWindow || data?.primary_window || data?.primary)
  const secondary =
    parseWindow(
      rateLimit.secondary_window || rateLimit.secondaryWindow || data?.secondary_window || data?.secondary
    )

  const planType =
    typeof data?.plan_type === 'string'
      ? data.plan_type
      : typeof data?.planType === 'string'
      ? data.planType
      : undefined

  const limitReached =
    Boolean(rateLimit.limit_reached ?? rateLimit.limitReached ?? data?.limit_reached) ||
    (primary !== undefined && primary.usedPercent >= 100) ||
    (secondary !== undefined && secondary.usedPercent >= 100)

  const rawReset = data?.rate_limit_reset_credits || data?.rateLimitResetCredits
  let resetCredits: ResetCredits | undefined
  if (rawReset && typeof rawReset === 'object') {
    const avail = Number(rawReset.available_count ?? rawReset.availableCount ?? 0)
    const appAvail = Number(
      rawReset.applicable_available_count ?? rawReset.applicableAvailableCount ?? 0
    )
    resetCredits = {
      availableCount: Number.isFinite(avail) ? Math.max(0, Math.floor(avail)) : 0,
      applicableAvailableCount: Number.isFinite(appAvail) ? Math.max(0, Math.floor(appAvail)) : 0
    }
  }

  return {
    planType,
    limitReached,
    primary,
    secondary,
    resetCredits,
    checkedAt
  }
}

export async function fetchResetCreditsList(
  accessToken: string,
  chatgptAccountId?: string
): Promise<{ success: boolean; credits: ResetCreditItem[]; error?: string }> {
  if (!accessToken?.trim()) {
    return { success: false, credits: [], error: 'Thiếu access token' }
  }
  try {
    const res = await fetch(WHAM_RESET_CREDITS_URL, {
      method: 'GET',
      headers: buildWhamHeaders(accessToken, chatgptAccountId),
      signal: AbortSignal.timeout(12000)
    })
    if (!res.ok) {
      return { success: false, credits: [], error: `HTTP ${res.status}` }
    }
    const data = (await res.json()) as any
    const rawList: any[] = Array.isArray(data?.credits) ? data.credits : Array.isArray(data) ? data : []
    const credits: ResetCreditItem[] = rawList
      .filter((c) => c && typeof c.id === 'string')
      .map((c) => ({
        id: String(c.id),
        resetType: typeof c.reset_type === 'string' ? c.reset_type : undefined,
        isSupportedByPlan: c.is_supported_by_plan !== false,
        status: String(c.status || '').toLowerCase(),
        grantedAt: typeof c.granted_at === 'string' ? c.granted_at : undefined,
        expiresAt: typeof c.expires_at === 'string' ? c.expires_at : undefined,
        title: typeof c.title === 'string' ? c.title : undefined,
        description: typeof c.description === 'string' ? c.description : undefined
      }))

    return { success: true, credits }
  } catch (err: any) {
    return { success: false, credits: [], error: err?.message || String(err) }
  }
}

export function pickNextAvailableResetCredit(credits: ResetCreditItem[]): ResetCreditItem | null {
  const available = credits.filter(
    (c) => c.status === 'available' && c.isSupportedByPlan !== false
  )
  if (available.length === 0) return null
  return [...available].sort((a, b) => {
    const ta = a.expiresAt ? new Date(a.expiresAt).getTime() : Number.MAX_SAFE_INTEGER
    const tb = b.expiresAt ? new Date(b.expiresAt).getTime() : Number.MAX_SAFE_INTEGER
    return ta - tb
  })[0]
}

export async function fetchAccountQuota(
  accessToken: string,
  chatgptAccountId?: string
): Promise<AccountQuota> {
  const checkedAt = new Date().toISOString()
  if (!accessToken?.trim()) {
    return { limitReached: false, checkedAt, error: 'Thiếu access token' }
  }

  const headers = buildWhamHeaders(accessToken, chatgptAccountId)

  try {
    const res = await fetch(WHAM_USAGE_URL, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(12000)
    })

    if (res.status === 401 || res.status === 403) {
      return {
        limitReached: false,
        checkedAt,
        error: `Token hết hạn hoặc không hợp lệ (HTTP ${res.status})`
      }
    }

    if (!res.ok) {
      return {
        limitReached: false,
        checkedAt,
        error: `Lỗi kiểm tra quota (HTTP ${res.status})`
      }
    }

    const data = await res.json()
    const quota = parseWhamUsageResponse(data, checkedAt)

    // Nếu tài khoản có lượt reset khả dụng, lấy thêm hạn sử dụng sớm nhất & credit_id
    if (quota.resetCredits && quota.resetCredits.availableCount > 0) {
      const creditListRes = await fetchResetCreditsList(accessToken, chatgptAccountId)
      if (creditListRes.success) {
        const nextCredit = pickNextAvailableResetCredit(creditListRes.credits)
        if (nextCredit) {
          quota.resetCredits.nextCreditId = nextCredit.id
          quota.resetCredits.nextExpiresAt = nextCredit.expiresAt
          quota.resetCredits.title = nextCredit.title
        }
      }
    }

    return quota
  } catch (err: any) {
    return {
      limitReached: false,
      checkedAt,
      error: `Lỗi mạng khi check quota: ${err?.message || String(err)}`
    }
  }
}

export async function consumeResetCredit(
  accessToken: string,
  chatgptAccountId?: string,
  creditId?: string
): Promise<{ success: boolean; redeemedCreditId?: string; error?: string }> {
  if (!accessToken?.trim()) {
    return { success: false, error: 'Thiếu access token' }
  }

  let targetCreditId = creditId?.trim() || ''
  if (!targetCreditId) {
    const listRes = await fetchResetCreditsList(accessToken, chatgptAccountId)
    if (!listRes.success) {
      return {
        success: false,
        error: `Không lấy được danh sách lượt reset (${listRes.error || 'unknown'})`
      }
    }
    const next = pickNextAvailableResetCredit(listRes.credits)
    if (!next) {
      return {
        success: false,
        error: 'Tài khoản không còn lượt reset khả dụng nào.'
      }
    }
    targetCreditId = next.id
  }

  const headers: Record<string, string> = {
    ...buildWhamHeaders(accessToken, chatgptAccountId),
    'Content-Type': 'application/json'
  }

  try {
    const res = await fetch(WHAM_RESET_CREDITS_CONSUME_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        redeem_request_id: crypto.randomUUID(),
        credit_id: targetCreditId
      }),
      signal: AbortSignal.timeout(15000)
    })

    if (!res.ok) {
      let detail = `HTTP ${res.status}`
      try {
        const errBody = (await res.json()) as any
        detail =
          errBody?.detail ||
          errBody?.error?.message ||
          errBody?.message ||
          (typeof errBody?.error === 'string' ? errBody.error : detail)
      } catch {
        const txt = await res.text().catch(() => '')
        if (txt) detail = `${detail}: ${txt.slice(0, 180)}`
      }
      return { success: false, error: detail }
    }

    return { success: true, redeemedCreditId: targetCreditId }
  } catch (err: any) {
    return { success: false, error: `Lỗi mạng khi reset quota: ${err?.message || String(err)}` }
  }
}

export async function redeemAccountResetCredit(accountId: string): Promise<{
  success: boolean
  account?: Account
  redeemedCreditId?: string
  remainingCount?: number
  message?: string
  error?: string
}> {
  const acc = await vault.get(accountId)
  if (!acc) {
    return { success: false, error: 'Không tìm thấy tài khoản trong Vault' }
  }
  if (!acc.tokens?.accessToken) {
    return { success: false, error: `Tài khoản ${acc.email} chưa có OAuth Access Token` }
  }

  // Luôn lấy danh sách credit mới nhất từ OpenAI để chọn thẻ sắp hết hạn nhất còn available
  const consumeRes = await consumeResetCredit(acc.tokens.accessToken, acc.chatgptAccountId)
  if (!consumeRes.success) {
    return {
      success: false,
      error: consumeRes.error || 'Không thể dùng lượt reset cho tài khoản này'
    }
  }

  // Cập nhật lại quota mới nhất sau khi reset
  const freshQuota = await fetchAccountQuota(acc.tokens.accessToken, acc.chatgptAccountId)
  acc.quota = freshQuota
  if (freshQuota.planType) acc.planType = freshQuota.planType
  if (!freshQuota.error) acc.status = 'ok'
  acc.updatedAt = new Date().toISOString()
  await vault.upsert(acc)

  const remaining = freshQuota.resetCredits?.availableCount ?? 0
  return {
    success: true,
    account: acc,
    redeemedCreditId: consumeRes.redeemedCreditId,
    remainingCount: remaining,
    message: `Đã reset Quota thành công cho ${acc.email}! Còn lại ${remaining} lượt reset.`
  }
}

export function getMaxQuotaUsedPercent(quota?: AccountQuota): number {
  if (!quota) return -1
  if (quota.limitReached) return 100
  const p = quota.primary?.usedPercent ?? -1
  const s = quota.secondary?.usedPercent ?? -1
  return Math.max(p, s)
}

export function isQuotaExhausted(quota?: AccountQuota, thresholdPercent = 100): boolean {
  if (!quota || quota.error) return false
  if (quota.limitReached) return true
  const maxUsed = getMaxQuotaUsedPercent(quota)
  return maxUsed >= thresholdPercent
}

export function pickBestQuotaAccount(
  accounts: Account[],
  options: {
    excludeEmails?: Set<string>
    thresholdPercent?: number
    allowedPlans?: string[]
    deprioritizeEmails?: Set<string>
  } = {}
): Account | null {
  const threshold = options.thresholdPercent ?? 95
  const excluded = new Set([...(options.excludeEmails || [])].map((e) => e.toLowerCase()))
  const deprioritized = new Set([...(options.deprioritizeEmails || [])].map((e) => e.toLowerCase()))
  const allowedPlans =
    options.allowedPlans && options.allowedPlans.length > 0
      ? new Set(options.allowedPlans.map((p) => p.toLowerCase()))
      : null

  const eligible = accounts.filter((acc) => {
    if (!acc.tokens?.accessToken || acc.tokens.webOnly) return false
    if (acc.status === 'expired' || acc.status === 'locked') return false
    if (excluded.has(acc.email.toLowerCase())) return false
    if (allowedPlans && !allowedPlans.has((acc.planType || 'free').toLowerCase())) return false
    if (acc.quota?.error) return false
    if (isQuotaExhausted(acc.quota, threshold)) return false
    return true
  })

  if (eligible.length === 0) return null

  const sortByUsage = (list: Account[]) =>
    [...list].sort((a, b) => {
      const usedA = getMaxQuotaUsedPercent(a.quota)
      const usedB = getMaxQuotaUsedPercent(b.quota)
      // Ưu tiên tài khoản đã có dữ liệu quota và % đã dùng thấp nhất
      const scoreA = usedA < 0 ? 50 : usedA
      const scoreB = usedB < 0 ? 50 : usedB
      return scoreA - scoreB
    })

  if (deprioritized.size > 0) {
    const preferred = eligible.filter((acc) => !deprioritized.has(acc.email.toLowerCase()))
    if (preferred.length > 0) {
      return sortByUsage(preferred)[0]
    }
  }

  return sortByUsage(eligible)[0]
}

export async function checkAccountsQuotaBatch(
  accountIds?: string[],
  concurrency = 4
): Promise<{ checked: number; failed: number; accounts: Account[] }> {
  const all = await vault.list()
  let proxyEmails = new Set<string>()
  const skipLocalProxyProbe = Boolean(process.versions?.electron) && process.platform === 'win32'
  let filterByProxy = false

  if (!skipLocalProxyProbe) {
    const settings = await settingsManager.get()
    const [nineRouter, cpaRuntime] = await Promise.all([
      listNineRouterCodexConnections(settings.nineRouterPort).catch(() => ({ available: false, connections: [] })),
      listCliProxyRuntimeCredentials(settings.cliProxyAuthDir).catch(() => ({ available: false, credentials: [] }))
    ])
    for (const conn of nineRouter.connections) proxyEmails.add(conn.email.toLowerCase())
    for (const cred of cpaRuntime.credentials) proxyEmails.add(cred.email.toLowerCase())
    let proxyFilesAvailable = false
    if (!nineRouter.available && !cpaRuntime.available) {
      const files = listCliProxyCodexFiles(settings.cliProxyAuthDir)
      if (files.available && files.files.length > 0) {
        proxyFilesAvailable = true
        for (const file of files.files) proxyEmails.add(file.email.toLowerCase())
      }
    }

    // Chỉ lọc theo proxy khi máy thực sự có 9router hoặc CLIProxyAPI; nếu dùng trực tiếp Vault thì quét toàn bộ Vault.
    filterByProxy = nineRouter.available || cpaRuntime.available || proxyFilesAvailable
  }
  const targets = accountIds?.length
    ? all.filter(
        (a) =>
          accountIds.includes(a.id) &&
          Boolean(a.tokens?.accessToken) &&
          !a.tokens?.webOnly &&
          (!filterByProxy || proxyEmails.has(a.email.toLowerCase()))
      )
    : all.filter(
        (a) =>
          Boolean(a.tokens?.accessToken) &&
          !a.tokens?.webOnly &&
          (!filterByProxy || proxyEmails.has(a.email.toLowerCase()))
      )

  let checked = 0
  let failed = 0
  let idx = 0

  const worker = async () => {
    while (idx < targets.length) {
      const acc = targets[idx++]
      if (!acc.tokens?.accessToken) continue
      const quota = await fetchAccountQuota(acc.tokens.accessToken, acc.chatgptAccountId)
      // Đọc lại trước khi lưu: token có thể đã được refresh trong lúc đang check.
      const current = await vault.get(acc.id)
      if (!current) continue
      if (quota.error && current.quota && (current.quota.primary || current.quota.secondary)) {
        current.quota = {
          ...current.quota,
          checkedAt: quota.checkedAt,
          error: quota.error
        }
      } else {
        current.quota = quota
      }
      if (quota.planType) {
        current.planType = quota.planType
      }
      if (quota.error) {
        failed++
        if (quota.error.includes('401') || quota.error.includes('403')) {
          current.status = 'expired'
          current.lastError = quota.error
        }
      } else {
        checked++
        current.status = 'ok'
      }
      current.updatedAt = new Date().toISOString()
      await vault.upsert(current)
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () =>
    worker()
  )
  await Promise.all(workers)

  return { checked, failed, accounts: await vault.list() }
}

export async function autoSwitchCodexBestQuota(
  thresholdPercent = 95,
  options: {
    onlyTeamPlan?: boolean
    restartCodex?: boolean
    resumePaseo?: boolean
    deprioritizeEmails?: Set<string>
    preferNonDeprioritized?: boolean
  } = {}
): Promise<{
  success: boolean
  switched: boolean
  fromEmail?: string | null
  toEmail?: string
  fromExhausted?: boolean
  usingFallbackOwner?: boolean
  restartedCount?: number
  resumedCount?: number
  message: string
}> {
  const onlyTeamPlan = Boolean(options.onlyTeamPlan)
  const deprioritized = new Set(
    [...(options.deprioritizeEmails || [])].map((e) => e.toLowerCase())
  )
  const currentEmail = getCurrentCodexEmail()
  const { accounts } = await checkAccountsQuotaBatch(undefined, 4)

  const currentAcc = currentEmail
    ? accounts.find((a) => a.email.toLowerCase() === currentEmail.toLowerCase())
    : undefined

  const currentWrongPlan =
    onlyTeamPlan && (!currentAcc || (currentAcc.planType || 'free').toLowerCase() !== 'team')

  const currentIsDeprioritized = Boolean(
    currentAcc && deprioritized.has(currentAcc.email.toLowerCase())
  )

  const currentExhausted =
    !currentAcc ||
    !currentAcc.tokens?.accessToken ||
    currentWrongPlan ||
    Boolean(currentAcc.quota?.error) ||
    isQuotaExhausted(currentAcc.quota, thresholdPercent)

  const exclude = new Set<string>()
  if (currentEmail) exclude.add(currentEmail.toLowerCase())

  if (!currentExhausted && currentAcc) {
    // Nếu đang dùng tạm Owner và có yêu cầu ưu tiên Seat thì chuyển về Seat ngay khi có Seat khoẻ
    if (options.preferNonDeprioritized && currentIsDeprioritized) {
      const bestSeat = pickBestQuotaAccount(accounts, {
        excludeEmails: new Set([...exclude, ...deprioritized]),
        thresholdPercent,
        allowedPlans: onlyTeamPlan ? ['team'] : undefined
      })
      if (bestSeat) {
        const switchRes = await useAccountForCodex(bestSeat)
        if (!switchRes.success) {
          return {
            success: false,
            switched: false,
            fromEmail: currentEmail,
            message: switchRes.error || 'Không thể ghi file ~/.codex/auth.json'
          }
        }
        let restartedCount = 0
        let resumedCount = 0
        let resumeError: string | undefined
        if (options.restartCodex) {
          const r = await restartRunningCodexAppServers({
            resumePaseo: Boolean(options.resumePaseo)
          }).catch((err: any) => ({ restarted: 0, resumed: 0, resumeError: err?.message || String(err) }))
          restartedCount = r.restarted || 0
          resumedCount = r.resumed || 0
          resumeError = r.resumeError
        }
        const bestUsed = getMaxQuotaUsedPercent(bestSeat.quota)
        const restartNote =
          restartedCount > 0 ? ` • Đã restart ${restartedCount} codex app-server` : ''
        const resumeNote =
          resumedCount > 0
            ? ` • Đã gọi dậy ${resumedCount} phiên Codex (Paseo) làm tiếp`
            : resumeError
            ? ` • Lỗi gọi dậy Paseo: ${resumeError}`
            : ''
        return {
          success: true,
          switched: true,
          fromEmail: currentEmail,
          toEmail: bestSeat.email,
          fromExhausted: false,
          usingFallbackOwner: false,
          restartedCount,
          resumedCount,
          message: `Seat ${bestSeat.email} khả dụng → đã chuyển Codex CLI từ Owner (${currentAcc.email}) sang Seat (${bestUsed >= 0 ? `đã dùng ${bestUsed}%` : 'còn trống'})${restartNote}${resumeNote}.`
        }
      }
      const used = getMaxQuotaUsedPercent(currentAcc.quota)
      return {
        success: true,
        switched: false,
        fromEmail: currentEmail,
        toEmail: currentAcc.email,
        fromExhausted: false,
        usingFallbackOwner: true,
        message: `Đang dùng tạm Owner (${currentAcc.email}, đã dùng ${used >= 0 ? used : 0}%) chờ Seat mới sẵn sàng.`
      }
    }

    const used = getMaxQuotaUsedPercent(currentAcc.quota)
    return {
      success: true,
      switched: false,
      fromEmail: currentEmail,
      toEmail: currentAcc.email,
      fromExhausted: false,
      message: `Tài khoản hiện tại (${currentAcc.email}) vẫn còn quota (${used >= 0 ? `đã dùng ${used}%` : 'khả dụng'}), chưa cần chuyển.`
    }
  }

  const best = pickBestQuotaAccount(accounts, {
    excludeEmails: exclude,
    thresholdPercent,
    allowedPlans: onlyTeamPlan ? ['team'] : undefined,
    deprioritizeEmails: deprioritized
  })

  if (!best) {
    return {
      success: false,
      switched: false,
      fromEmail: currentEmail,
      fromExhausted: true,
      message: onlyTeamPlan
        ? 'Không tìm thấy tài khoản gói Team nào khác còn đủ quota để chuyển sang Codex CLI.'
        : 'Không tìm thấy tài khoản nào khác còn đủ quota để chuyển sang Codex CLI.'
    }
  }

  const switchRes = await useAccountForCodex(best)
  if (!switchRes.success) {
    return {
      success: false,
      switched: false,
      fromEmail: currentEmail,
      fromExhausted: true,
      message: switchRes.error || 'Không thể ghi file ~/.codex/auth.json'
    }
  }

  let restartedCount = 0
  let resumedCount = 0
  let resumeError: string | undefined
  if (options.restartCodex) {
    const r = await restartRunningCodexAppServers({
      resumePaseo: Boolean(options.resumePaseo)
    }).catch((err: any) => ({ restarted: 0, resumed: 0, resumeError: err?.message || String(err) }))
    restartedCount = r.restarted || 0
    resumedCount = r.resumed || 0
    resumeError = r.resumeError
  }

  const usingFallbackOwner = deprioritized.has(best.email.toLowerCase())
  const bestUsed = getMaxQuotaUsedPercent(best.quota)
  const usedLabel = bestUsed >= 0 ? `đã dùng ${bestUsed}%` : 'còn trống'
  const restartNote = restartedCount > 0 ? ` • Đã restart ${restartedCount} codex app-server` : ''
  const resumeNote =
    resumedCount > 0
      ? ` • Đã gọi dậy ${resumedCount} phiên Codex (Paseo) làm tiếp`
      : resumeError
      ? ` • Lỗi gọi dậy Paseo: ${resumeError}`
      : ''
  return {
    success: true,
    switched: true,
    fromEmail: currentEmail,
    toEmail: best.email,
    fromExhausted: true,
    usingFallbackOwner,
    restartedCount,
    resumedCount,
    message: usingFallbackOwner
      ? `Chưa có Seat rảnh → đã chuyển tạm Codex CLI sang Owner ${best.email} (${usedLabel}) trong lúc chờ đổi Seat${restartNote}${resumeNote}.`
      : `Đã tự động chuyển Codex CLI sang ${best.email} (${usedLabel})${restartNote}${resumeNote}.`
  }
}
