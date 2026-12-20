import React, { useState, useEffect, useMemo, useRef } from 'react'
import {
  Activity,
  Zap,
  RefreshCw,
  Clock,
  Save,
  Play,
  Square,
  Sparkles,
  Terminal,
  ShieldCheck,
  ArrowUpDown,
  X,
  RotateCcw
} from 'lucide-react'
import { Account } from '../../../main/store/models'
import { showToast } from '../components/Toast'

type ProxySyncTarget = 'none' | 'nineRouter' | 'cliProxyApi' | 'both'

interface AutoHealStatus {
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
  lastSummary?: {
    scanned: number
    candidates: number
    refreshed: number
    reloggedIn: number
    syncedNineRouter: number
    syncedCliProxyApi: number
    failed: number
    skippedCooldown: number
    cancelled: boolean
    message: string
  }
  recentLogs: Array<{
    time: string
    level: 'info' | 'success' | 'error'
    email?: string
    message: string
  }>
}

interface QuotaAutoHealProps {
  isActive?: boolean
  onAccountsUpdated?: () => void
}

function getQuotaBucket(usedPercent?: number, hasError?: boolean): string {
  if (hasError) return 'error'
  if (typeof usedPercent !== 'number') return 'unchecked'
  if (usedPercent >= 95) return 'exhausted'
  if (usedPercent >= 70) return 'high'
  return 'healthy'
}

function getRemainingHours(acc: Account): number | null {
  if (!acc.tokens?.accessToken) return null
  let expMs: number | null = null
  if (acc.tokens.expiresAt) {
    const t = new Date(acc.tokens.expiresAt).getTime()
    if (Number.isFinite(t)) expMs = t
  } else if (acc.tokens.lastRefresh) {
    const t = new Date(acc.tokens.lastRefresh).getTime()
    if (Number.isFinite(t)) expMs = t + (acc.tokens.expiresIn || 864000) * 1000
  }
  if (expMs === null) return null
  return Math.round((expMs - Date.now()) / (60 * 60 * 1000))
}

function formatLogTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(d)
}

export default function QuotaAutoHealPage({
  isActive = true,
  onAccountsUpdated
}: QuotaAutoHealProps): JSX.Element {
  const isWebMode = typeof window !== 'undefined' && !(window as any).__electronPreload
  const [subTab, setSubTab] = useState<'quota' | 'autoheal'>('quota')

  // Quota state
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loadingAccounts, setLoadingAccounts] = useState<boolean>(false)
  const [isCheckingQuota, setIsCheckingQuota] = useState<boolean>(false)
  const [checkingSingleId, setCheckingSingleId] = useState<string | null>(null)
  const [refreshingSingleId, setRefreshingSingleId] = useState<string | null>(null)
  const [resettingSingleId, setResettingSingleId] = useState<string | null>(null)
  const [confirmResetAcc, setConfirmResetAcc] = useState<Account | null>(null)
  const [isAutoSwitching, setIsAutoSwitching] = useState<boolean>(false)
  const [currentCodexEmail, setCurrentCodexEmail] = useState<string | null>(null)
  const [autoSwitchEnabled, setAutoSwitchEnabled] = useState<boolean>(false)
  const [autoSwitchIntervalMinutes, setAutoSwitchIntervalMinutes] = useState<number>(5)
  const [autoSwitchThresholdPercent, setAutoSwitchThresholdPercent] = useState<number>(95)
  const [autoSwitchRestartCodex, setAutoSwitchRestartCodex] = useState<boolean>(true)
  const [autoSwitchResumePaseo, setAutoSwitchResumePaseo] = useState<boolean>(true)
  const [savingAutoSwitch, setSavingAutoSwitch] = useState<boolean>(false)
  const [autoSwitchStatus, setAutoSwitchStatus] = useState<{
    enabled: boolean
    running: boolean
    checking: boolean
    watchingSessions?: boolean
    intervalMinutes: number
    thresholdPercent: number
    lastRunAt?: string
    nextRunAt?: string
    lastMessage?: string
  } | null>(null)

  // Column filters & sort for Quota table
  const [colEmail, setColEmail] = useState<string>('')
  const [colPlan, setColPlan] = useState<string>('all')
  const [colQuota5h, setColQuota5h] = useState<string>('all')
  const [colQuota7d, setColQuota7d] = useState<string>('all')
  const [colReset, setColReset] = useState<string>('all')
  const [colStatus, setColStatus] = useState<string>('all')
  const [sortBy, setSortBy] = useState<'email' | 'plan' | 'q5h' | 'q7d' | 'resets' | 'expiry'>('q5h')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  // Auto-Heal state
  const [enableAutoRefresh, setEnableAutoRefresh] = useState<boolean>(false)
  const [autoRefreshHours, setAutoRefreshHours] = useState<number>(120)
  const [autoRefreshIntervalMinutes, setAutoRefreshIntervalMinutes] = useState<number>(1)
  const [autoRefreshProxySyncTarget, setAutoRefreshProxySyncTarget] =
    useState<ProxySyncTarget>('none')
  const [autoRefreshAutoRelogin, setAutoRefreshAutoRelogin] = useState<boolean>(true)
  const [autoRefreshCheckNineRouter401, setAutoRefreshCheckNineRouter401] = useState<boolean>(true)
  const [savingAutoHeal, setSavingAutoHeal] = useState<boolean>(false)
  const [autoHealStatus, setAutoHealStatus] = useState<AutoHealStatus | null>(null)
  const autoHealLogContainerRef = useRef<HTMLDivElement | null>(null)
  const autoHealLogStickToLatestRef = useRef(true)
  const [localProxies, setLocalProxies] = useState<{
    nineRouter: { available: boolean; port?: number }
    cliProxyApi: { available: boolean; fileCount: number }
  } | null>(null)

  const notify = (type: 'success' | 'error' | 'info', message: string) => {
    showToast(type, message, 4200)
  }

  useEffect(() => {
    const container = autoHealLogContainerRef.current
    if (!container || !autoHealLogStickToLatestRef.current) return
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight
    })
  }, [isActive, autoHealStatus?.recentLogs?.length])

  const handleAutoHealLogScroll = () => {
    const container = autoHealLogContainerRef.current
    if (!container) return
    autoHealLogStickToLatestRef.current =
      container.scrollHeight - container.scrollTop - container.clientHeight < 48
  }

  const fetchAll = async () => {
    setLoadingAccounts(true)
    try {
      const [list, curEmail, settings, det, st, asSt] = await Promise.all([
        window.api?.accounts?.list().catch(() => []),
        window.api?.codex?.getCurrentEmail().catch(() => null),
        window.api?.settings?.get().catch(() => null),
        isWebMode ? window.api?.integrations?.detectLocal?.().catch(() => null) : Promise.resolve(null),
        window.api?.tokenRefresher?.status?.().catch(() => null),
        window.api?.quota?.autoSwitchStatus?.().catch(() => null)
      ])
      if (Array.isArray(list)) setAccounts(list)
      setCurrentCodexEmail(curEmail || null)
      if (settings) {
        setEnableAutoRefresh(Boolean(settings.enableAutoRefresh))
        setAutoRefreshHours(settings.autoRefreshHours || 120)
        setAutoRefreshIntervalMinutes(settings.autoRefreshIntervalMinutes || 1)
        setAutoRefreshProxySyncTarget(settings.autoRefreshProxySyncTarget || 'none')
        setAutoRefreshAutoRelogin(settings.autoRefreshAutoRelogin !== false)
        setAutoRefreshCheckNineRouter401(settings.autoRefreshCheckNineRouter401 !== false)
        setAutoSwitchEnabled(Boolean(settings.autoSwitchCodexEnabled))
        setAutoSwitchIntervalMinutes(settings.autoSwitchCodexIntervalMinutes || 5)
        setAutoSwitchThresholdPercent(settings.autoSwitchCodexThresholdPercent || 95)
        setAutoSwitchRestartCodex(settings.autoSwitchCodexRestartOnSwitch !== false)
        setAutoSwitchResumePaseo(settings.autoSwitchCodexResumePaseo !== false)
      }
      if (det) setLocalProxies(det)
      if (st) setAutoHealStatus(st)
      if (asSt) setAutoSwitchStatus(asSt)
    } finally {
      setLoadingAccounts(false)
    }
  }

  useEffect(() => {
    if (isActive) {
      fetchAll()
    }
  }, [isActive])

  useEffect(() => {
    const unsubStatus = window.api?.on('tokenRefresher:status', (_: any, st: AutoHealStatus) => {
      if (st) {
        setAutoHealStatus(st)
        setEnableAutoRefresh(st.enabled)
      }
    })
    const unsubLog = window.api?.on('tokenRefresher:log', (_: any, entry: any) => {
      if (!entry?.message) return
      setAutoHealStatus((prev) =>
        prev
          ? {
              ...prev,
              recentLogs: [...(prev.recentLogs || []).slice(-39), entry]
            }
          : prev
      )
    })
    const unsubDone = window.api?.on('tokenRefresher:done', (_: any, info: any) => {
      if (info?.summary?.message) {
        notify(
          info.summary.failed > 0 && info.summary.refreshed + info.summary.reloggedIn === 0
            ? 'error'
            : 'success',
          `Auto-Heal xong: ${info.summary.message}`
        )
      }
      fetchAll()
      onAccountsUpdated?.()
    })
    const unsubSwitched = window.api?.on('codex:switched', (_: any, data: { email?: string }) => {
      if (data?.email) setCurrentCodexEmail(data.email)
    })
    const unsubAutoSwitch = window.api?.on('codexAutoSwitch:status', (_: any, st: any) => {
      if (st) {
        setAutoSwitchStatus(st)
        setAutoSwitchEnabled(Boolean(st.enabled))
      }
    })

    return () => {
      if (typeof unsubStatus === 'function') unsubStatus()
      if (typeof unsubLog === 'function') unsubLog()
      if (typeof unsubDone === 'function') unsubDone()
      if (typeof unsubSwitched === 'function') unsubSwitched()
      if (typeof unsubAutoSwitch === 'function') unsubAutoSwitch()
    }
  }, [])

  const handleCheckQuotaBatch = async (accountIds?: string[]) => {
    if (accountIds?.length === 1) {
      setCheckingSingleId(accountIds[0])
    } else {
      setIsCheckingQuota(true)
    }
    try {
      const res = await window.api?.quota?.checkBatch(accountIds)
      if (res?.success) {
        if (Array.isArray(res.accounts)) setAccounts(res.accounts)
        notify(
          'success',
          `Đã kiểm tra Quota cho ${res.checked} tài khoản${res.failed > 0 ? ` (${res.failed} lỗi)` : ''}.`
        )
        onAccountsUpdated?.()
      } else {
        notify('error', res?.error || 'Không thể kiểm tra Quota')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setIsCheckingQuota(false)
      setCheckingSingleId(null)
    }
  }

  const handleAutoSwitchCodex = async () => {
    setIsAutoSwitching(true)
    try {
      const res = await window.api?.quota?.autoSwitchCodex(
        Math.max(50, Math.min(100, Number(autoSwitchThresholdPercent) || 95))
      )
      if (res?.success) {
        notify('success', res.message)
        if (res.toEmail) setCurrentCodexEmail(res.toEmail)
        fetchAll()
      } else {
        notify('error', res?.message || 'Không thể tự động chuyển tài khoản Codex')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setIsAutoSwitching(false)
    }
  }

  const handleSaveAutoSwitch = async (
    nextEnabled?: boolean,
    nextRestart?: boolean,
    nextResumePaseo?: boolean
  ) => {
    const enabledVal = typeof nextEnabled === 'boolean' ? nextEnabled : autoSwitchEnabled
    const restartVal = typeof nextRestart === 'boolean' ? nextRestart : autoSwitchRestartCodex
    const resumeVal =
      typeof nextResumePaseo === 'boolean' ? nextResumePaseo : autoSwitchResumePaseo
    setSavingAutoSwitch(true)
    try {
      const res = await window.api?.settings.save({
        autoSwitchCodexEnabled: enabledVal,
        autoSwitchCodexIntervalMinutes: Math.max(
          1,
          Math.min(120, Number(autoSwitchIntervalMinutes) || 5)
        ),
        autoSwitchCodexThresholdPercent: Math.max(
          50,
          Math.min(100, Number(autoSwitchThresholdPercent) || 95)
        ),
        autoSwitchCodexRestartOnSwitch: restartVal,
        autoSwitchCodexResumePaseo: resumeVal
      })
      if (res?.success) {
        setAutoSwitchEnabled(enabledVal)
        setAutoSwitchRestartCodex(restartVal)
        setAutoSwitchResumePaseo(resumeVal)
        const st = await window.api?.quota?.autoSwitchStatus?.()
        if (st) setAutoSwitchStatus(st)
        notify(
          'success',
          enabledVal
            ? `Đã lưu Auto-Switch Codex (${Math.max(1, Number(autoSwitchIntervalMinutes) || 5)}p, ngưỡng ${Math.max(50, Math.min(100, Number(autoSwitchThresholdPercent) || 95))}%${restartVal ? `, tự restart codex app-server${resumeVal ? ' & gọi dậy Paseo' : ''}` : ''})`
            : 'Đã tắt Auto-Switch Codex chạy ngầm'
        )
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setSavingAutoSwitch(false)
    }
  }

  const handleUseForCodex = async (acc: Account) => {
    try {
      const res = await window.api?.accounts.useForCodex(acc.id)
      if (res?.success) {
        setCurrentCodexEmail(acc.email)
        notify('success', `Đã kích hoạt ${acc.email} cho Codex CLI!`)
      } else {
        notify('error', res?.error || 'Không thể kích hoạt cho Codex CLI')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    }
  }

  const handleRefreshSingle = async (acc: Account) => {
    setRefreshingSingleId(acc.id)
    try {
      const res = await window.api?.accounts.refreshToken(acc.id)
      if (res?.success) {
        notify('success', `Đã làm mới OAuth token cho ${acc.email}`)
        await fetchAll()
        onAccountsUpdated?.()
      } else {
        notify('error', res?.error || `Làm mới token thất bại cho ${acc.email}`)
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setRefreshingSingleId(null)
    }
  }

  const handleConfirmResetCredit = async () => {
    if (!confirmResetAcc) return
    const target = confirmResetAcc
    setConfirmResetAcc(null)
    setResettingSingleId(target.id)
    try {
      const res = await window.api?.quota?.resetCredit?.(target.id)
      if (res?.success) {
        notify('success', res.message || `Đã reset Quota thành công cho ${target.email}!`)
        if (res.account) {
          setAccounts((prev) => prev.map((a) => (a.id === res.account!.id ? res.account! : a)))
        } else {
          await fetchAll()
        }
        onAccountsUpdated?.()
      } else {
        notify('error', res?.error || `Không thể reset Quota cho ${target.email}`)
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setResettingSingleId(null)
    }
  }

  const handleSaveAutoHeal = async () => {
    setSavingAutoHeal(true)
    try {
      const res = await window.api?.settings.save({
        enableAutoRefresh: Boolean(enableAutoRefresh),
        autoRefreshHours: Math.max(1, Math.min(216, Number(autoRefreshHours) || 120)),
        autoRefreshIntervalMinutes: Math.max(
          1,
          Math.min(1440, Number(autoRefreshIntervalMinutes) || 1)
        ),
        autoRefreshProxySyncTarget: isWebMode ? autoRefreshProxySyncTarget : 'none',
        autoRefreshAutoRelogin,
        autoRefreshCheckNineRouter401: isWebMode ? autoRefreshCheckNineRouter401 : false
      })
      if (res?.success) {
        notify('success', 'Đã lưu cấu hình Auto-Heal (áp dụng ngay lập tức)!')
        const st = await window.api?.tokenRefresher?.status?.()
        if (st) setAutoHealStatus(st)
      } else {
        notify('error', 'Không thể lưu cấu hình Auto-Heal')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setSavingAutoHeal(false)
    }
  }

  const handleRunAutoHealNow = async () => {
    try {
      await window.api?.settings.save({
        enableAutoRefresh: Boolean(enableAutoRefresh),
        autoRefreshHours: Math.max(1, Math.min(216, Number(autoRefreshHours) || 120)),
        autoRefreshIntervalMinutes: Math.max(
          1,
          Math.min(1440, Number(autoRefreshIntervalMinutes) || 1)
        ),
        autoRefreshProxySyncTarget: isWebMode ? autoRefreshProxySyncTarget : 'none',
        autoRefreshAutoRelogin,
        autoRefreshCheckNineRouter401: isWebMode ? autoRefreshCheckNineRouter401 : false
      })
      const res = await window.api?.tokenRefresher?.runNow({ ignoreCooldown: true })
      if (res?.success) {
        notify('success', 'Đã bắt đầu quét & hồi sinh tài khoản 401 / sắp hết hạn...')
        const st = await window.api?.tokenRefresher?.status?.()
        if (st) setAutoHealStatus(st)
      } else {
        notify('error', res?.error || 'Không thể chạy Auto-Heal ngay lúc này')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    }
  }

  const handleCancelAutoHeal = async () => {
    try {
      await window.api?.tokenRefresher?.cancel?.()
      setEnableAutoRefresh(false)
      notify('info', 'Đã dừng phiên quét và tắt Auto-Heal chạy ngầm')
    } catch (err: any) {
      notify('error', err?.message || String(err))
    }
  }

  const planOptions = useMemo(() => {
    const set = new Set<string>()
    for (const a of accounts) set.add((a.planType || 'free').toLowerCase())
    return Array.from(set).sort()
  }, [accounts])

  const stats = useMemo(() => {
    let withToken = 0
    let healthy = 0
    let high = 0
    let exhausted = 0
    let uncheckedOrError = 0
    let totalResets = 0
    let accountsWithResets = 0

    for (const a of accounts) {
      if (a.tokens?.accessToken) withToken++
      const rc = a.quota?.resetCredits?.availableCount ?? 0
      if (rc > 0) {
        totalResets += rc
        accountsWithResets++
      }
      if (a.quota?.error || (!a.quota?.primary && !a.quota?.secondary)) {
        uncheckedOrError++
        continue
      }
      const maxPct = Math.max(a.quota?.primary?.usedPercent ?? 0, a.quota?.secondary?.usedPercent ?? 0)
      if (maxPct >= 95) exhausted++
      else if (maxPct >= 70) high++
      else healthy++
    }
    return {
      total: accounts.length,
      withToken,
      healthy,
      high,
      exhausted,
      uncheckedOrError,
      totalResets,
      accountsWithResets
    }
  }, [accounts])

  const hasColumnFilters =
    colEmail.trim() !== '' ||
    colPlan !== 'all' ||
    colQuota5h !== 'all' ||
    colQuota7d !== 'all' ||
    colReset !== 'all' ||
    colStatus !== 'all'

  const clearColumnFilters = () => {
    setColEmail('')
    setColPlan('all')
    setColQuota5h('all')
    setColQuota7d('all')
    setColReset('all')
    setColStatus('all')
  }

  const toggleSort = (col: typeof sortBy) => {
    if (sortBy === col) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortBy(col)
      setSortDir(col === 'email' || col === 'plan' ? 'asc' : 'desc')
    }
  }

  const filteredAccounts = useMemo(() => {
    const qEmail = colEmail.trim().toLowerCase()
    const list = accounts.filter((a) => {
      if (qEmail && !a.email.toLowerCase().includes(qEmail)) return false
      const plan = (a.planType || 'free').toLowerCase()
      if (colPlan !== 'all' && plan !== colPlan) return false
      if (colStatus !== 'all' && a.status !== colStatus) return false
      if (colQuota5h !== 'all') {
        const b5 = getQuotaBucket(a.quota?.primary?.usedPercent, Boolean(a.quota?.error))
        if (b5 !== colQuota5h) return false
      }
      if (colQuota7d !== 'all') {
        const b7 = getQuotaBucket(a.quota?.secondary?.usedPercent, Boolean(a.quota?.error))
        if (b7 !== colQuota7d) return false
      }
      if (colReset !== 'all') {
        const avail = a.quota?.resetCredits?.availableCount ?? 0
        const applicable = a.quota?.resetCredits?.applicableAvailableCount ?? 0
        if (colReset === 'has' && avail <= 0) return false
        if (colReset === 'ready' && applicable <= 0) return false
        if (colReset === 'none' && avail > 0) return false
      }
      return true
    })

    const dir = sortDir === 'asc' ? 1 : -1
    return [...list].sort((a, b) => {
      if (sortBy === 'email') return a.email.localeCompare(b.email) * dir
      if (sortBy === 'plan') return (a.planType || 'free').localeCompare(b.planType || 'free') * dir
      if (sortBy === 'q5h') {
        const va = a.quota?.primary?.usedPercent ?? -1
        const vb = b.quota?.primary?.usedPercent ?? -1
        return (va - vb) * dir
      }
      if (sortBy === 'q7d') {
        const va = a.quota?.secondary?.usedPercent ?? -1
        const vb = b.quota?.secondary?.usedPercent ?? -1
        return (va - vb) * dir
      }
      if (sortBy === 'resets') {
        const ra = a.quota?.resetCredits?.availableCount ?? -1
        const rb = b.quota?.resetCredits?.availableCount ?? -1
        return (ra - rb) * dir
      }
      const ea = getRemainingHours(a) ?? -99999
      const eb = getRemainingHours(b) ?? -99999
      return (ea - eb) * dir
    })
  }, [accounts, colEmail, colPlan, colQuota5h, colQuota7d, colReset, colStatus, sortBy, sortDir])

  return (
    <div className="flex flex-col md:h-full min-h-0 md:overflow-hidden space-y-4">
      {/* Header + Sub-tab Switcher */}
      <div className="flex items-center justify-between gap-3 flex-wrap shrink-0">
        <div className="min-w-0">
          <h2 className="text-lg font-bold tracking-tight text-slate-100 md:truncate">
            Quản lý Quota & Auto-Heal 401
          </h2>
          <p className="text-xs text-slate-400 md:truncate">
            {isWebMode
              ? 'Giám sát mức dùng Quota (5h / 7 ngày) và tự động làm mới / hồi sinh tài khoản 401 cho 9router & CLIProxyAPI'
              : 'Giám sát mức dùng Quota (5h / 7 ngày), Auto-Switch Codex CLI và tự làm mới token trong Vault'}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-900 border border-slate-800 text-xs">
            <button
              type="button"
              onClick={() => setSubTab('quota')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md font-semibold transition whitespace-nowrap ${
                subTab === 'quota'
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Activity className="h-3.5 w-3.5 shrink-0" />
              <span>Giám sát Quota ({accounts.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setSubTab('autoheal')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md font-semibold transition whitespace-nowrap ${
                subTab === 'autoheal'
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              <span>Auto-Heal 401</span>
              <span
                className={`h-2 w-2 rounded-full ${
                  autoHealStatus?.checking
                    ? 'bg-sky-400 animate-pulse'
                    : autoHealStatus?.running
                    ? 'bg-emerald-400'
                    : 'bg-slate-600'
                }`}
              />
            </button>
          </div>
        </div>
      </div>

      {subTab === 'quota' ? (
        <div className="flex flex-col flex-1 min-h-0 space-y-3">
          {/* Summary cards + Quota Action bar */}
          <div className="flex items-center justify-between gap-3 flex-wrap shrink-0">
            <div className="flex items-center gap-2 flex-wrap text-xs">
              <div className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800">
                <span className="text-slate-400">Có token: </span>
                <span className="font-bold text-slate-100">{stats.withToken}/{stats.total}</span>
              </div>
              <div className="px-3 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/25">
                <span className="text-emerald-300/80">Khoẻ (&lt;70%): </span>
                <span className="font-bold text-emerald-300">{stats.healthy}</span>
              </div>
              <div className="px-3 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/25">
                <span className="text-amber-300/80">Cao (70–94%): </span>
                <span className="font-bold text-amber-300">{stats.high}</span>
              </div>
              <div className="px-3 py-1.5 rounded-lg bg-rose-500/10 border border-rose-500/25">
                <span className="text-rose-300/80">Cạn (≥95%): </span>
                <span className="font-bold text-rose-300">{stats.exhausted}</span>
              </div>
              <div className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800">
                <span className="text-slate-400">Chưa check / Lỗi: </span>
                <span className="font-bold text-slate-300">{stats.uncheckedOrError}</span>
              </div>
              <div className="px-3 py-1.5 rounded-lg bg-violet-500/10 border border-violet-500/25">
                <span className="text-violet-300/80">Lượt Reset còn lại: </span>
                <span className="font-bold text-violet-300">
                  {stats.totalResets}
                  {stats.accountsWithResets > 0 ? ` (${stats.accountsWithResets} acc)` : ''}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap md:flex-nowrap md:shrink-0">
              <button
                type="button"
                onClick={() => handleCheckQuotaBatch()}
                disabled={isCheckingQuota}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/30 text-xs font-semibold transition disabled:opacity-50 whitespace-nowrap"
              >
                <Activity className={`h-3.5 w-3.5 shrink-0 ${isCheckingQuota ? 'animate-spin' : ''}`} />
                <span>{isCheckingQuota ? 'Đang check Quota...' : 'Check Quota tất cả'}</span>
              </button>
              <button
                type="button"
                onClick={handleAutoSwitchCodex}
                disabled={isAutoSwitching || isCheckingQuota}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 text-xs font-semibold transition disabled:opacity-50 whitespace-nowrap"
              >
                <Zap className={`h-3.5 w-3.5 shrink-0 ${isAutoSwitching ? 'animate-pulse' : ''}`} />
                <span>{isAutoSwitching ? 'Đang chuyển...' : 'Auto-Switch Codex'}</span>
              </button>
              <button
                type="button"
                onClick={fetchAll}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-xs font-medium transition whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${loadingAccounts ? 'animate-spin' : ''}`} />
                <span>Làm mới</span>
              </button>
            </div>
          </div>

          {/* Thanh cấu hình Auto-Switch Codex chạy ngầm (Desktop/Windows) */}
          {!isWebMode && (
            <div className="flex items-center justify-between gap-3 flex-wrap px-3.5 py-2.5 rounded-xl border border-slate-800 bg-slate-900/60 text-xs shrink-0">
              <div className="flex items-center gap-3 flex-wrap min-w-0">
                <label className="flex items-center gap-2 cursor-pointer text-slate-200 font-medium">
                  <input
                    type="checkbox"
                    checked={autoSwitchEnabled}
                    disabled={savingAutoSwitch}
                    onChange={(e) => handleSaveAutoSwitch(e.target.checked)}
                    className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-950"
                  />
                  <span>Auto-Switch Codex chạy ngầm (chỉ gói Team)</span>
                </label>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                    autoSwitchStatus?.running
                      ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                      : 'bg-slate-800 border-slate-700 text-slate-400'
                  }`}
                >
                  {autoSwitchStatus?.checking
                    ? 'Đang kiểm tra...'
                    : autoSwitchStatus?.running
                    ? autoSwitchStatus.watchingSessions
                      ? `Đang chạy (realtime + ${autoSwitchStatus.intervalMinutes}p)`
                      : `Đang chạy (${autoSwitchStatus.intervalMinutes}p/lần)`
                    : 'Đang tắt'}
                </span>
                {autoSwitchStatus?.lastMessage && (
                  <span
                    className="text-[11px] text-slate-400 truncate max-w-[360px]"
                    title={autoSwitchStatus.lastMessage}
                  >
                    {autoSwitchStatus.lastMessage}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap shrink-0">
                <label
                  className="flex items-center gap-1.5 cursor-pointer text-[11px] text-slate-300 pr-1"
                  title="Tự dừng các tiến trình codex app-server (Paseo/IDE) sau khi đổi auth.json để lượt chat kế tiếp nạp ngay tài khoản mới"
                >
                  <input
                    type="checkbox"
                    checked={autoSwitchRestartCodex}
                    disabled={savingAutoSwitch}
                    onChange={(e) => handleSaveAutoSwitch(undefined, e.target.checked)}
                    className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-950"
                  />
                  <span>Tự restart codex app-server</span>
                </label>
                <label
                  className={`flex items-center gap-1.5 text-[11px] pr-1 ${
                    autoSwitchRestartCodex
                      ? 'cursor-pointer text-slate-300'
                      : 'cursor-not-allowed text-slate-500'
                  }`}
                  title="Sau khi restart codex app-server, tự gửi tín hiệu qua Paseo CLI để gọi dậy các phiên Codex đang làm việc dở (không đánh thức phiên idle/closed)"
                >
                  <input
                    type="checkbox"
                    checked={autoSwitchResumePaseo}
                    disabled={savingAutoSwitch || !autoSwitchRestartCodex}
                    onChange={(e) => handleSaveAutoSwitch(undefined, undefined, e.target.checked)}
                    className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-950"
                  />
                  <span>Tự gọi dậy phiên Codex (Paseo)</span>
                </label>
                <label className="flex items-center gap-1 text-[11px] text-slate-400">
                  <span>Ngưỡng</span>
                  <input
                    type="number"
                    min={50}
                    max={100}
                    value={autoSwitchThresholdPercent}
                    onChange={(e) => setAutoSwitchThresholdPercent(Number(e.target.value))}
                    className="w-14 px-1.5 py-1 rounded bg-slate-950 border border-slate-800 text-slate-200 text-center font-mono focus:outline-none focus:border-emerald-500"
                  />
                  <span>%</span>
                </label>
                <label className="flex items-center gap-1 text-[11px] text-slate-400">
                  <span>Chu kỳ</span>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={autoSwitchIntervalMinutes}
                    onChange={(e) => setAutoSwitchIntervalMinutes(Number(e.target.value))}
                    className="w-14 px-1.5 py-1 rounded bg-slate-950 border border-slate-800 text-slate-200 text-center font-mono focus:outline-none focus:border-emerald-500"
                  />
                  <span>phút</span>
                </label>
                <button
                  type="button"
                  disabled={savingAutoSwitch}
                  onClick={() => handleSaveAutoSwitch()}
                  className="px-2.5 py-1 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 text-[11px] font-semibold transition disabled:opacity-50"
                >
                  Lưu
                </button>
              </div>
            </div>
          )}

          {/* Quota Table with Column Filters + Sorting */}
          <div className="flex-1 min-h-0 rounded-xl border border-slate-800 bg-slate-900/60 overflow-hidden flex flex-col">
            <div className="overflow-auto flex-1">
              <table className="w-full min-w-[1060px] table-fixed text-left border-collapse text-xs">
                <colgroup>
                  <col className="w-[23%]" />
                  <col className="w-[74px]" />
                  <col className="w-[144px]" />
                  <col className="w-[144px]" />
                  <col className="w-[118px]" />
                  <col className="w-[88px]" />
                  <col className="w-[82px]" />
                  <col className="w-[218px]" />
                </colgroup>
                <thead className="sticky top-0 z-10 bg-slate-900 shadow-[0_1px_0_0_rgba(30,41,59,1)]">
                  <tr className="bg-slate-900 text-slate-400 font-medium whitespace-nowrap">
                    <th className="p-2.5">
                      <button
                        type="button"
                        onClick={() => toggleSort('email')}
                        className="inline-flex items-center gap-1 hover:text-slate-200"
                      >
                        <span>Email</span>
                        <ArrowUpDown className="h-3 w-3 opacity-60" />
                      </button>
                    </th>
                    <th className="p-2.5">
                      <button
                        type="button"
                        onClick={() => toggleSort('plan')}
                        className="inline-flex items-center gap-1 hover:text-slate-200"
                      >
                        <span>Gói</span>
                        <ArrowUpDown className="h-3 w-3 opacity-60" />
                      </button>
                    </th>
                    <th className="p-2.5">
                      <button
                        type="button"
                        onClick={() => toggleSort('q5h')}
                        className="inline-flex items-center gap-1 hover:text-slate-200"
                      >
                        <span>Quota 5h</span>
                        <ArrowUpDown className="h-3 w-3 opacity-60" />
                      </button>
                    </th>
                    <th className="p-2.5">
                      <button
                        type="button"
                        onClick={() => toggleSort('q7d')}
                        className="inline-flex items-center gap-1 hover:text-slate-200"
                      >
                        <span>Quota 7 ngày</span>
                        <ArrowUpDown className="h-3 w-3 opacity-60" />
                      </button>
                    </th>
                    <th className="p-2.5">
                      <button
                        type="button"
                        onClick={() => toggleSort('resets')}
                        className="inline-flex items-center gap-1 hover:text-slate-200"
                      >
                        <span>Lượt Reset</span>
                        <ArrowUpDown className="h-3 w-3 opacity-60" />
                      </button>
                    </th>
                    <th className="p-2.5">
                      <button
                        type="button"
                        onClick={() => toggleSort('expiry')}
                        className="inline-flex items-center gap-1 hover:text-slate-200"
                      >
                        <span>Hạn Token</span>
                        <ArrowUpDown className="h-3 w-3 opacity-60" />
                      </button>
                    </th>
                    <th className="p-2.5">Trạng thái</th>
                    <th className="p-2.5 text-right">
                      Thao tác ({filteredAccounts.length}/{accounts.length})
                    </th>
                  </tr>
                  {/* Column Filter Row */}
                  <tr className="bg-slate-950/95 border-t border-slate-800/80">
                    <th className="p-1.5">
                      <input
                        type="text"
                        value={colEmail}
                        onChange={(e) => setColEmail(e.target.value)}
                        placeholder="Lọc email..."
                        className="w-full px-2 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                      />
                    </th>
                    <th className="p-1.5">
                      <select
                        value={colPlan}
                        onChange={(e) => setColPlan(e.target.value)}
                        className="w-full px-1.5 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả</option>
                        {planOptions.map((p) => (
                          <option key={p} value={p}>
                            {p.toUpperCase()}
                          </option>
                        ))}
                      </select>
                    </th>
                    <th className="p-1.5">
                      <select
                        value={colQuota5h}
                        onChange={(e) => setColQuota5h(e.target.value)}
                        className="w-full px-1.5 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả mức</option>
                        <option value="healthy">Khoẻ (&lt;70%)</option>
                        <option value="high">Cao (70–94%)</option>
                        <option value="exhausted">Cạn (≥95%)</option>
                        <option value="error">Lỗi check</option>
                        <option value="unchecked">Chưa check</option>
                      </select>
                    </th>
                    <th className="p-1.5">
                      <select
                        value={colQuota7d}
                        onChange={(e) => setColQuota7d(e.target.value)}
                        className="w-full px-1.5 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả mức</option>
                        <option value="healthy">Khoẻ (&lt;70%)</option>
                        <option value="high">Cao (70–94%)</option>
                        <option value="exhausted">Cạn (≥95%)</option>
                        <option value="error">Lỗi check</option>
                        <option value="unchecked">Chưa check</option>
                      </select>
                    </th>
                    <th className="p-1.5">
                      <select
                        value={colReset}
                        onChange={(e) => setColReset(e.target.value)}
                        className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả</option>
                        <option value="has">Có lượt (&gt;0)</option>
                        <option value="ready">Dùng ngay</option>
                        <option value="none">Hết lượt (0)</option>
                      </select>
                    </th>
                    <th className="p-1.5" />
                    <th className="p-1.5">
                      <select
                        value={colStatus}
                        onChange={(e) => setColStatus(e.target.value)}
                        className="w-full px-1.5 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả</option>
                        <option value="ok">ok</option>
                        <option value="expired">expired</option>
                        <option value="failed">failed</option>
                        <option value="new">new</option>
                      </select>
                    </th>
                    <th className="p-1.5 text-right">
                      {hasColumnFilters && (
                        <button
                          type="button"
                          onClick={clearColumnFilters}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-[10px] text-rose-300 font-medium transition"
                        >
                          <X className="h-3 w-3" />
                          <span>Xoá lọc</span>
                        </button>
                      )}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 text-slate-300">
                  {filteredAccounts.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="text-center py-12 text-slate-500">
                        Không có tài khoản nào khớp bộ lọc cột hiện tại.
                      </td>
                    </tr>
                  ) : (
                    filteredAccounts.map((acc) => {
                      const hasTokens = Boolean(acc.tokens?.accessToken)
                      const remainH = getRemainingHours(acc)
                      const q5 = acc.quota?.primary
                      const q7 = acc.quota?.secondary
                      const rc = acc.quota?.resetCredits
                      const resetAvail = rc?.availableCount ?? 0
                      const resetReady = rc?.applicableAvailableCount ?? 0
                      return (
                        <tr key={acc.id} className="hover:bg-slate-800/40 transition">
                          <td className="p-2.5 font-medium text-slate-200 overflow-hidden">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="truncate font-mono" title={acc.email}>
                                {acc.email}
                              </span>
                              {currentCodexEmail &&
                                acc.email.toLowerCase() === currentCodexEmail.toLowerCase() && (
                                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 whitespace-nowrap shrink-0">
                                    <Sparkles className="h-2.5 w-2.5" />
                                    <span>Active</span>
                                  </span>
                                )}
                            </div>
                          </td>
                          <td className="p-2.5 whitespace-nowrap">
                            <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-800 text-slate-300 border border-slate-700 uppercase">
                              {acc.planType || 'free'}
                            </span>
                          </td>
                          <td className="p-2.5 whitespace-nowrap">
                            {acc.quota?.error ? (
                              <span className="text-[11px] text-rose-400 truncate block" title={acc.quota.error}>
                                Lỗi check
                              </span>
                            ) : q5 ? (
                              <div className="space-y-0.5">
                                <div className="flex items-center gap-1.5 text-[11px]">
                                  <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                                    <div
                                      className={`h-full rounded-full ${
                                        q5.usedPercent >= 95
                                          ? 'bg-rose-500'
                                          : q5.usedPercent >= 70
                                          ? 'bg-amber-400'
                                          : 'bg-emerald-400'
                                      }`}
                                      style={{ width: `${Math.min(100, q5.usedPercent)}%` }}
                                    />
                                  </div>
                                  <span className="w-8 text-right font-mono font-semibold">
                                    {Math.round(q5.usedPercent)}%
                                  </span>
                                </div>
                                {q5.resetAt && (
                                  <div className="text-[10px] text-slate-500">
                                    Reset: {new Date(q5.resetAt * 1000).toLocaleTimeString()}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-600">—</span>
                            )}
                          </td>
                          <td className="p-2.5 whitespace-nowrap">
                            {acc.quota?.error ? (
                              <span className="text-slate-600">—</span>
                            ) : q7 ? (
                              <div className="space-y-0.5">
                                <div className="flex items-center gap-1.5 text-[11px]">
                                  <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                                    <div
                                      className={`h-full rounded-full ${
                                        q7.usedPercent >= 95
                                          ? 'bg-rose-500'
                                          : q7.usedPercent >= 70
                                          ? 'bg-amber-400'
                                          : 'bg-sky-400'
                                      }`}
                                      style={{ width: `${Math.min(100, q7.usedPercent)}%` }}
                                    />
                                  </div>
                                  <span className="w-8 text-right font-mono font-semibold">
                                    {Math.round(q7.usedPercent)}%
                                  </span>
                                </div>
                                {q7.resetAt && (
                                  <div className="text-[10px] text-slate-500">
                                    Reset: {new Date(q7.resetAt * 1000).toLocaleDateString()}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-600">—</span>
                            )}
                          </td>
                          <td className="p-2.5 whitespace-nowrap">
                            {!rc ? (
                              <span className="text-slate-600">—</span>
                            ) : resetAvail > 0 ? (
                              <div
                                className="space-y-0.5"
                                title={
                                  `${rc.title || 'Full reset (Weekly + 5 hr)'}` +
                                  (rc.nextExpiresAt
                                    ? ` | Hết hạn: ${new Date(rc.nextExpiresAt).toLocaleString()}`
                                    : '') +
                                  (resetReady > 0 ? ` | Sẵn sàng dùng: ${resetReady}` : '')
                                }
                              >
                                <span
                                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                                    resetReady > 0
                                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                                      : 'bg-violet-500/15 text-violet-300 border-violet-500/35'
                                  }`}
                                >
                                  <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                                  <span>{resetAvail} lượt</span>
                                </span>
                                {rc.nextExpiresAt ? (
                                  <div className="text-[10px] text-slate-500">
                                    HSD: {new Date(rc.nextExpiresAt).toLocaleDateString()}
                                  </div>
                                ) : resetReady > 0 ? (
                                  <div className="text-[10px] text-emerald-400/80">Dùng ngay</div>
                                ) : null}
                              </div>
                            ) : (
                              <span className="text-[11px] text-slate-500">0 lượt</span>
                            )}
                          </td>
                          <td className="p-2.5 whitespace-nowrap font-mono text-[11px]">
                            {remainH === null ? (
                              <span className="text-slate-600">—</span>
                            ) : remainH <= 0 ? (
                              <span className="text-rose-400 font-semibold">Hết hạn</span>
                            ) : remainH < 48 ? (
                              <span className="text-amber-400 font-semibold">{remainH}h</span>
                            ) : (
                              <span className="text-slate-300">
                                {Math.floor(remainH / 24)}d {remainH % 24}h
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                acc.status === 'ok'
                                  ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                                  : acc.status === 'expired'
                                  ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
                                  : 'bg-rose-500/10 text-rose-400 border border-rose-500/20'
                              }`}
                            >
                              {acc.status}
                            </span>
                          </td>
                          <td className="p-2.5 text-right whitespace-nowrap">
                            <div className="flex items-center justify-end gap-1">
                              {hasTokens && (
                                <>
                                  {resetAvail > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setConfirmResetAcc(acc)}
                                      disabled={resettingSingleId === acc.id || isCheckingQuota}
                                      title={`Dùng 1 lượt Reset Quota (còn ${resetAvail} lượt)`}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded bg-violet-500/15 hover:bg-violet-500/25 text-violet-300 border border-violet-500/35 text-[11px] font-semibold transition disabled:opacity-50"
                                    >
                                      <RotateCcw
                                        className={`h-3 w-3 shrink-0 ${
                                          resettingSingleId === acc.id ? 'animate-spin' : ''
                                        }`}
                                      />
                                      <span>{resettingSingleId === acc.id ? '...' : 'Reset'}</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => handleCheckQuotaBatch([acc.id])}
                                    disabled={checkingSingleId === acc.id || isCheckingQuota}
                                    title="Kiểm tra Quota & lượt Reset tài khoản này"
                                    className="px-2 py-1 rounded bg-sky-500/10 hover:bg-sky-500/20 text-sky-300 border border-sky-500/30 text-[11px] font-medium transition disabled:opacity-50"
                                  >
                                    {checkingSingleId === acc.id ? '...' : 'Check'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleUseForCodex(acc)}
                                    title="Dùng cho Codex CLI"
                                    className="p-1 rounded bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 transition"
                                  >
                                    <Terminal className="h-3.5 w-3.5" />
                                  </button>
                                  {acc.tokens?.refreshToken && (
                                    <button
                                      type="button"
                                      onClick={() => handleRefreshSingle(acc)}
                                      disabled={refreshingSingleId === acc.id}
                                      title="Làm mới OAuth Token ngay"
                                      className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition disabled:opacity-50"
                                    >
                                      <RefreshCw
                                        className={`h-3.5 w-3.5 ${
                                          refreshingSingleId === acc.id ? 'animate-spin' : ''
                                        }`}
                                      />
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Modal xác nhận dùng 1 lượt Reset Quota */}
          {confirmResetAcc && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
              <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-2xl space-y-4">
                <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                  <div className="flex items-center gap-2">
                    <RotateCcw className="h-4 w-4 text-violet-400" />
                    <h3 className="text-sm font-semibold text-slate-100">
                      Xác nhận Reset Quota tài khoản
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setConfirmResetAcc(null)}
                    className="text-slate-400 hover:text-slate-200 text-sm"
                  >
                    ✕
                  </button>
                </div>

                <div className="space-y-2.5 text-xs text-slate-300">
                  <p>
                    Sử dụng <strong className="text-violet-300">1 lượt Reset</strong> cho tài khoản:
                  </p>
                  <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 space-y-1.5 font-mono text-[11px]">
                    <div className="text-slate-100 font-semibold truncate">{confirmResetAcc.email}</div>
                    <div className="text-slate-400">
                      Quota hiện tại: 5h{' '}
                      <span className="text-slate-200">
                        {confirmResetAcc.quota?.primary
                          ? `${Math.round(confirmResetAcc.quota.primary.usedPercent)}%`
                          : '—'}
                      </span>
                      {' · '}7 ngày{' '}
                      <span className="text-slate-200">
                        {confirmResetAcc.quota?.secondary
                          ? `${Math.round(confirmResetAcc.quota.secondary.usedPercent)}%`
                          : '—'}
                      </span>
                    </div>
                    <div className="text-violet-300">
                      Còn lại: {confirmResetAcc.quota?.resetCredits?.availableCount ?? 0} lượt
                      {confirmResetAcc.quota?.resetCredits?.nextExpiresAt
                        ? ` (thẻ gần hết hạn nhất: ${new Date(
                            confirmResetAcc.quota.resetCredits.nextExpiresAt
                          ).toLocaleDateString()})`
                        : ''}
                    </div>
                  </div>
                  {(confirmResetAcc.quota?.resetCredits?.applicableAvailableCount ?? 0) === 0 && (
                    <p className="text-[11px] text-amber-400/90 leading-relaxed">
                      ⚠️ OpenAI báo <code>applicable_available_count = 0</code> (có thể mức dùng chưa chạm ngưỡng cho phép reset). Hệ thống vẫn sẽ gửi yêu cầu và báo lại kết quả cụ thể từ OpenAI nếu bị từ chối.
                    </p>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => setConfirmResetAcc(null)}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition"
                  >
                    Huỷ
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmResetCredit}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold transition"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>Xác nhận Reset ngay</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        /* Sub-tab 2: Auto-Heal 401 & Sync Proxy */
        <div className="flex-1 min-h-0 md:overflow-y-auto pr-1 space-y-4">
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
              <div className="flex items-center gap-2 text-slate-200 font-semibold">
                <Clock className="h-4 w-4 text-emerald-400 shrink-0" />
                <span>Tiến trình Auto-Heal 401 & Làm mới Token ngầm (2 lớp)</span>
              </div>
              <span
                className={`text-[11px] px-2.5 py-0.5 rounded-full border font-medium whitespace-nowrap ${
                  autoHealStatus?.checking
                    ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                    : autoHealStatus?.running
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                    : 'bg-slate-800 border-slate-700 text-slate-400'
                }`}
              >
                {autoHealStatus?.checking
                  ? 'Đang quét & hồi sinh...'
                  : autoHealStatus?.running
                  ? `Đang chạy ngầm (${autoHealStatus.intervalMinutes}p/lần)`
                  : 'Đang tắt'}
              </span>
            </div>

            <label className="flex items-center justify-between p-3.5 rounded-lg bg-slate-950/60 border border-slate-800 cursor-pointer">
              <div className="space-y-1 pr-4">
                <span className="text-slate-100 font-semibold">
                  Bật Auto-Heal 2 lớp (Chủ động Refresh sớm + Tự Auto-Login lại khi bị 401)
                </span>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Tự phát hiện tài khoản sắp hết hạn hoặc bị 401 trên 9router/Vault → thử OAuth Refresh nhanh (~1s) → nếu OpenAI đã thu hồi thì tự mở Playwright headless đăng nhập lại bằng <code className="text-slate-300">email|pass|2FA</code> và đẩy token mới sang proxy đã chọn.
                </p>
                <p className="text-[11px] text-amber-400/90 leading-relaxed">
                  ⚠️ Không nên chạy chung cùng 1 tài khoản ở 2 proxy độc lập để tránh xoay vòng refresh token đá nhau.
                </p>
              </div>
              <input
                type="checkbox"
                checked={enableAutoRefresh}
                onChange={(e) => setEnableAutoRefresh(e.target.checked)}
                className="w-4 h-4 rounded text-emerald-600 focus:ring-emerald-500 bg-slate-900 border-slate-700 cursor-pointer shrink-0"
              />
            </label>

            {/* Target Proxy Selector (chỉ hiện trên Web/VPS) */}
            {isWebMode && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label className="font-medium text-slate-300">
                    Đích đồng bộ token sau khi Refresh / Auto-Login lại
                  </label>
                  {localProxies && (
                    <div className="flex items-center gap-2 text-[10px]">
                      <span
                        className={`px-2 py-0.5 rounded border ${
                          localProxies.nineRouter.available
                            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                            : 'bg-slate-800 border-slate-700 text-slate-500'
                        }`}
                      >
                        9router {localProxies.nineRouter.available ? `:${localProxies.nineRouter.port}` : 'offline'}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded border ${
                          localProxies.cliProxyApi.available
                            ? 'bg-violet-500/10 border-violet-500/30 text-violet-300'
                            : 'bg-slate-800 border-slate-700 text-slate-500'
                        }`}
                      >
                        CLIProxyAPI {localProxies.cliProxyApi.available ? `(${localProxies.cliProxyApi.fileCount} file)` : 'không thấy'}
                      </span>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(
                    [
                      { id: 'none', label: 'Không đẩy (chỉ Vault)' },
                      { id: 'nineRouter', label: 'Chỉ 9router' },
                      { id: 'cliProxyApi', label: 'Chỉ CLIProxyAPI' },
                      { id: 'both', label: 'Cả hai (9r + CPA)' }
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setAutoRefreshProxySyncTarget(opt.id)}
                      className={`px-3 py-2 rounded-lg border text-xs font-medium transition whitespace-nowrap ${
                        autoRefreshProxySyncTarget === opt.id
                          ? 'bg-emerald-600/20 border-emerald-500/60 text-emerald-200 shadow-sm'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <label className="font-medium text-slate-300">
                    Làm mới sớm trước khi hết hạn (Giờ)
                  </label>
                  <div className="flex items-center gap-1 text-[10px]">
                    {[48, 96, 120].map((h) => (
                      <button
                        key={h}
                        type="button"
                        onClick={() => setAutoRefreshHours(h)}
                        className={`px-2 py-0.5 rounded border transition ${
                          autoRefreshHours === h
                            ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                            : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {h}h
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  type="number"
                  min={1}
                  max={216}
                  value={autoRefreshHours}
                  onChange={(e) => setAutoRefreshHours(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-emerald-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Token Codex có hạn 10 ngày (240h). Đặt <strong className="text-slate-300">120h</strong> (mỗi 5 ngày refresh 1 lần) để xoay trước mốc ~7 ngày hay bị OpenAI thu hồi.
                </p>
              </div>

              <div>
                <label className="block font-medium text-slate-300 mb-1.5">
                  Chu kỳ quét kiểm tra định kỳ (Phút)
                </label>
                <input
                  type="number"
                  min={1}
                  max={1440}
                  value={autoRefreshIntervalMinutes}
                  onChange={(e) => setAutoRefreshIntervalMinutes(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-emerald-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Mặc định 1 phút/lần. OAuth Refresh lỗi sẽ nghỉ 2 giờ, Auto-Login lỗi sẽ nghỉ 4 giờ trước khi thử lại.
                </p>
              </div>
            </div>

            <div className="space-y-2 pt-1">
              {isWebMode && (
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoRefreshCheckNineRouter401}
                    onChange={(e) => setAutoRefreshCheckNineRouter401(e.target.checked)}
                    className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900"
                  />
                  <span className="text-slate-300">
                    Chủ động quét 9router & CLIProxyAPI (v8) để phát hiện <code className="text-rose-300">401 / invalidated oauth token</code> và quota đã cạn (bỏ qua lỗi 400 không hỗ trợ model)
                  </span>
                </label>
              )}

              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoRefreshAutoRelogin}
                  onChange={(e) => setAutoRefreshAutoRelogin(e.target.checked)}
                  className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900"
                />
                <span className="text-slate-300">
                  Tự chạy Playwright Auto-Login lại (headless) bằng <code className="text-slate-200">email|pass|2FA</code> trong Vault nếu OAuth Refresh thất bại
                </span>
              </label>
            </div>

            <div className="flex items-center justify-between gap-3 flex-wrap pt-3 border-t border-slate-800">
              <div className="space-y-0.5 text-[11px] text-slate-400 min-w-0">
                {autoHealStatus?.lastRunAt ? (
                  <div>
                    Lần quét gần nhất:{' '}
                    <span className="text-slate-200 font-mono">
                      {new Date(autoHealStatus.lastRunAt).toLocaleString()}
                    </span>
                    {autoHealStatus.nextRunAt && autoHealStatus.running && (
                      <>
                        {' · '}Lượt kế:{' '}
                        <span className="text-emerald-300 font-mono">
                          {new Date(autoHealStatus.nextRunAt).toLocaleTimeString()}
                        </span>
                      </>
                    )}
                  </div>
                ) : (
                  <div>Chưa chạy lượt quét Auto-Heal nào từ lúc khởi động.</div>
                )}
                {autoHealStatus?.lastSummary?.message && (
                  <div className="text-slate-300 truncate" title={autoHealStatus.lastSummary.message}>
                    {autoHealStatus.lastSummary.message}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap md:flex-nowrap md:shrink-0">
                <button
                  type="button"
                  onClick={handleSaveAutoHeal}
                  disabled={savingAutoHeal}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold transition whitespace-nowrap"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{savingAutoHeal ? 'Đang lưu...' : 'Lưu cấu hình Auto-Heal'}</span>
                </button>

                {autoHealStatus?.checking ? (
                  <button
                    type="button"
                    onClick={handleCancelAutoHeal}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold transition whitespace-nowrap"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    <span>Dừng quét</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleRunAutoHealNow}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/40 text-sky-300 font-semibold transition whitespace-nowrap"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    <span>Quét & Sửa 401 ngay</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Live Logs Panel */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-300">
                Nhật ký Auto-Heal thời gian thực ({autoHealStatus?.recentLogs?.length || 0})
              </span>
              <button
                type="button"
                onClick={fetchAll}
                className="flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] transition"
              >
                <RefreshCw className={`h-3 w-3 ${autoHealStatus?.checking ? 'animate-spin text-sky-400' : ''}`} />
                <span>Làm mới</span>
              </button>
            </div>
            <div
              ref={autoHealLogContainerRef}
              onScroll={handleAutoHealLogScroll}
              className="rounded-lg bg-slate-950 border border-slate-800 p-3 min-h-[140px] max-h-72 overflow-y-auto font-mono text-[11px] space-y-1.5"
            >
              {!autoHealStatus?.recentLogs || autoHealStatus.recentLogs.length === 0 ? (
                <div className="text-slate-500 text-center py-8 font-sans">
                  Chưa có hoạt động Auto-Heal nào. Bấm "Quét & Sửa 401 ngay" hoặc bật chạy ngầm để theo dõi tại đây.
                </div>
              ) : (
                autoHealStatus.recentLogs.map((entry, idx) => (
                  <div key={idx} className="log-row flex items-start gap-2 leading-snug break-words">
                    <span className="text-slate-500 shrink-0">
                      [{formatLogTime(entry.time)}]
                    </span>
                    {entry.email && (
                      <span className="text-slate-300 shrink-0">[{entry.email}]</span>
                    )}
                    <span
                      className={
                        entry.level === 'error'
                          ? 'text-rose-400'
                          : entry.level === 'success'
                          ? 'text-emerald-300'
                          : 'text-slate-400'
                      }
                    >
                      {entry.message}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
