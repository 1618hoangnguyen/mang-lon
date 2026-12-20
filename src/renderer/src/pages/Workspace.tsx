import React, { useState, useEffect, useMemo, useRef } from 'react'
import {
  Building2,
  Users,
  UserPlus,
  UserMinus,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Play,
  Square,
  RotateCw,
  LogIn,
  XCircle,
  Shield
} from 'lucide-react'
import { Account } from '../../../main/store/models'
import { showToast } from '../components/Toast'

interface WorkspaceMember {
  id: string
  email: string
  name?: string
  role: string
  seatType?: string
  createdAt?: string
}

interface WorkspaceInvite {
  id?: string
  emailAddress: string
  role: string
  seatType?: string
  createdTime?: string
}

interface WorkspaceOverview {
  accountId: string
  planType?: string
  seatsEntitled?: number
  seatsInUse: number
  seatsAvailable?: number
  members: WorkspaceMember[]
  invites: WorkspaceInvite[]
}

interface WorkspaceLogItem {
  id: string
  time: string
  message: string
  level: 'info' | 'success' | 'error'
  email?: string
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

export default function WorkspacePage({
  isActive = true,
  onAccountsUpdated
}: {
  isActive?: boolean
  onAccountsUpdated?: () => void
}): JSX.Element {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [ownerAccountId, setOwnerAccountId] = useState<string>('')
  const [workspaces, setWorkspaces] = useState<
    Array<{ accountId: string; name?: string; planType?: string; role?: string }>
  >([])
  const [workspaceAccountId, setWorkspaceAccountId] = useState<string>('')
  const [overview, setOverview] = useState<WorkspaceOverview | null>(null)
  const [loadingOverview, setLoadingOverview] = useState<boolean>(false)

  // Invite form
  const [inviteEmailsText, setInviteEmailsText] = useState<string>('')
  const [inviteRole, setInviteRole] = useState<string>('standard-user')
  const [inviting, setInviting] = useState<boolean>(false)

  // Auto-Rotate Seat config
  const [quotaThreshold, setQuotaThreshold] = useState<number>(95)
  const [intervalMinutes, setIntervalMinutes] = useState<number>(15)
  const [autoJoin, setAutoJoin] = useState<boolean>(true)
  const [reloginAfterJoin, setReloginAfterJoin] = useState<boolean>(true)
  const isWebMode = typeof window !== 'undefined' && !(window as any).__electronPreload
  const [proxySyncTarget, setProxySyncTarget] = useState<'none' | 'nineRouter' | 'cliProxyApi' | 'both'>(() => {
    try {
      const saved = localStorage.getItem('codex_ws_proxy_sync_target')
      if (saved === 'none' || saved === 'nineRouter' || saved === 'cliProxyApi' || saved === 'both') {
        return saved
      }
    } catch {}
    return 'none'
  })
  const [removeKickedFromProxies, setRemoveKickedFromProxies] = useState<boolean>(true)
  const [headed, setHeaded] = useState<boolean>(false)
  const [localProxies, setLocalProxies] = useState<{
    nineRouter: { available: boolean; port?: number; hasCliAuth: boolean }
    cliProxyApi: { available: boolean; authDir: string; fileCount: number }
  } | null>(null)
  const [selectedPoolIds, setSelectedPoolIds] = useState<Set<string>>(new Set())

  const updateProxySyncTarget = (target: 'none' | 'nineRouter' | 'cliProxyApi' | 'both') => {
    setProxySyncTarget(target)
    try {
      localStorage.setItem('codex_ws_proxy_sync_target', target)
    } catch {}
  }
  const [rotatingOnce, setRotatingOnce] = useState<boolean>(false)
  const [monitorStatus, setMonitorStatus] = useState<{
    running: boolean
    intervalMinutes: number
    lastRunAt?: string
    lastSummary?: string
  }>({ running: false, intervalMinutes: 15 })

  const [joiningEmail, setJoiningEmail] = useState<string | null>(null)
  const [logs, setLogs] = useState<WorkspaceLogItem[]>([])
  const workspaceLogContainerRef = useRef<HTMLDivElement | null>(null)
  const workspaceLogStickToLatestRef = useRef(true)

  const notify = (type: 'success' | 'error', message: string) => {
    showToast(type, message, 4500)
  }

  const loadAccountsAndMonitor = async () => {
    try {
      const list = (await window.api?.accounts.list()) || []
      setAccounts(list)
      if (!ownerAccountId && list.length > 0) {
        const teamAcc =
          list.find((a) => a.tokens?.accessToken && /team|business/i.test(a.planType || '')) ||
          list.find((a) => Boolean(a.tokens?.accessToken))
        if (teamAcc) setOwnerAccountId(teamAcc.id)
      }
      const st = await window.api?.workspace.monitorStatus()
      if (st) {
        setMonitorStatus(st)
        const opt = st.options
        if (opt) {
          if (opt.ownerAccountId && !ownerAccountId) setOwnerAccountId(opt.ownerAccountId)
          if (opt.workspaceAccountId && !workspaceAccountId) setWorkspaceAccountId(opt.workspaceAccountId)
          if (typeof opt.quotaThresholdPercent === 'number') setQuotaThreshold(opt.quotaThresholdPercent)
          if (typeof opt.intervalMinutes === 'number') setIntervalMinutes(opt.intervalMinutes)
          if (opt.proxySyncTarget) setProxySyncTarget(opt.proxySyncTarget)
          if (typeof opt.autoJoin === 'boolean') setAutoJoin(opt.autoJoin)
          if (typeof opt.reloginAfterJoin === 'boolean') setReloginAfterJoin(opt.reloginAfterJoin)
          if (typeof opt.removeKickedFromProxies === 'boolean')
            setRemoveKickedFromProxies(opt.removeKickedFromProxies)
          if (Array.isArray(opt.replacementAccountIds) && opt.replacementAccountIds.length > 0 && selectedPoolIds.size === 0) {
            setSelectedPoolIds(new Set(opt.replacementAccountIds))
          }
        }
      }
      const jobSt = await window.api?.jobs?.status?.()
      if (jobSt?.workspaceRotating) setRotatingOnce(true)
      if (isWebMode) {
        const detected = await window.api?.integrations?.detectLocal?.()
        if (detected) setLocalProxies(detected)
      }
      const persistedWsLogs = await window.api?.logs?.list?.({ limit: 150, category: 'workspace' })
      if (Array.isArray(persistedWsLogs) && persistedWsLogs.length > 0) {
        setLogs(
          persistedWsLogs.map((item: any) => ({
            time: item.timestamp,
            message: item.message,
            level: item.level || 'info',
            email: item.email
          }))
        )
      }
    } catch {}
  }

  useEffect(() => {
    if (isActive) {
      loadAccountsAndMonitor()
    }
  }, [isActive])

  useEffect(() => {
    const onProgress = (_: any, ev: { time?: string; message: string; level?: 'info' | 'success' | 'error'; email?: string }) => {
      if (!ev?.message) return
      setLogs((prev) => [
        ...prev.slice(-149),
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          time: ev.time || new Date().toISOString(),
          message: ev.message,
          level: ev.level || 'info',
          email: ev.email
        }
      ])
    }
    const onRotateDone = async (_: any, res?: any) => {
      setRotatingOnce(false)
      if (res?.success) {
        const swapped = Array.isArray(res.swaps) ? res.swaps.filter((s: any) => s.invited).length : 0
        notify(
          'success',
          `Quét ${res.checkedMembers ?? 0} TV: phát hiện ${res.exhaustedCount ?? 0} hết quota, đã đổi ${swapped} seat.`
        )
        await loadAccountsAndMonitor()
        onAccountsUpdated?.()
      } else if (res?.error) {
        notify('error', res.error)
      }
    }
    const unsub = window.api?.on('workspace:progress', onProgress)
    const unsubDone = window.api?.on('workspace:rotateDone', onRotateDone)
    return () => {
      if (typeof unsub === 'function') unsub()
      if (typeof unsubDone === 'function') unsubDone()
    }
  }, [])

  useEffect(() => {
    if (!isActive || !workspaceLogStickToLatestRef.current) return
    const container = workspaceLogContainerRef.current
    if (!container) return
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight
    })
  }, [isActive, logs.length])

  const handleWorkspaceLogScroll = () => {
    const container = workspaceLogContainerRef.current
    if (!container) return
    workspaceLogStickToLatestRef.current =
      container.scrollHeight - container.scrollTop - container.clientHeight < 48
  }

  const accountsWithToken = useMemo(
    () => accounts.filter((a) => Boolean(a.tokens?.accessToken)),
    [accounts]
  )

  const vaultByEmail = useMemo(() => {
    const map = new Map<string, Account>()
    for (const a of accounts) map.set(a.email.toLowerCase(), a)
    return map
  }, [accounts])

  const replacementCandidates = useMemo(() => {
    const inWs = new Set<string>()
    if (overview) {
      for (const m of overview.members) inWs.add(m.email.toLowerCase())
      for (const i of overview.invites) inWs.add(i.emailAddress.toLowerCase())
    }
    return accounts.filter((a) => a.id !== ownerAccountId && !inWs.has(a.email.toLowerCase()))
  }, [accounts, ownerAccountId, overview])

  const handleLoadWorkspace = async (overrideOwnerId?: string, overrideWsId?: string) => {
    const oid = overrideOwnerId ?? ownerAccountId
    if (!oid) {
      notify('error', 'Vui lòng chọn tài khoản Owner có token trong Vault.')
      return
    }
    setLoadingOverview(true)
    try {
      let targetWsId = overrideWsId ?? workspaceAccountId
      if (!overrideWsId) {
        const disc = await window.api?.workspace.discover(oid)
        if (disc?.success && disc.workspaces.length > 0) {
          setWorkspaces(disc.workspaces)
          const preferred =
            disc.workspaces.find((w) => /owner|admin/i.test(w.role || '')) || disc.workspaces[0]
          targetWsId = preferred.accountId
          setWorkspaceAccountId(targetWsId)
        }
      }

      const res = await window.api?.workspace.overview({
        ownerAccountId: oid,
        workspaceAccountId: targetWsId || undefined
      })
      if (res?.success && res.overview) {
        setOverview(res.overview)
        if (!targetWsId && res.overview.accountId) {
          setWorkspaceAccountId(res.overview.accountId)
        }
        notify('success', `Đã tải Workspace (${res.overview.members.length} thành viên, ${res.overview.invites.length} lời mời).`)
      } else {
        notify('error', res?.error || 'Không thể tải thông tin Workspace')
      }
    } catch (err: any) {
      notify('error', `Lỗi tải Workspace: ${err?.message || String(err)}`)
    } finally {
      setLoadingOverview(false)
    }
  }

  const handleInviteBatch = async () => {
    if (!ownerAccountId || !overview?.accountId) {
      notify('error', 'Vui lòng tải Workspace trước khi gửi lời mời.')
      return
    }
    const emails = inviteEmailsText
      .split(/[\r\n,;]+/)
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.includes('@'))
    if (emails.length === 0) {
      notify('error', 'Vui lòng nhập ít nhất 1 email hợp lệ.')
      return
    }

    setInviting(true)
    try {
      const res = await window.api?.workspace.invite({
        ownerAccountId,
        workspaceAccountId: overview.accountId,
        emails,
        role: inviteRole
      })
      if (res?.success) {
        setInviteEmailsText('')
        notify('success', `Đã gửi lời mời tới ${emails.length} email!`)
        await handleLoadWorkspace(ownerAccountId, overview.accountId)
      } else {
        notify('error', res?.error || 'Gửi lời mời thất bại')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setInviting(false)
    }
  }

  const handleRemoveMember = async (member: WorkspaceMember) => {
    if (!ownerAccountId || !overview?.accountId) return
    try {
      const res = await window.api?.workspace.removeMember({
        ownerAccountId,
        workspaceAccountId: overview.accountId,
        userId: member.id
      })
      if (res?.success) {
        notify('success', `Đã kick ${member.email} khỏi Workspace!`)
        await handleLoadWorkspace(ownerAccountId, overview.accountId)
      } else {
        notify('error', res?.error || 'Không thể kick thành viên')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    }
  }

  const handleRevokeInvite = async (emailAddress: string) => {
    if (!ownerAccountId || !overview?.accountId) return
    try {
      const res = await window.api?.workspace.revokeInvite({
        ownerAccountId,
        workspaceAccountId: overview.accountId,
        emailAddress
      })
      if (res?.success) {
        notify('success', `Đã thu hồi lời mời của ${emailAddress}!`)
        await handleLoadWorkspace(ownerAccountId, overview.accountId)
      } else {
        notify('error', res?.error || 'Không thể thu hồi lời mời')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    }
  }

  const handleAutoJoinInvite = async (emailAddress: string) => {
    const acc = vaultByEmail.get(emailAddress.toLowerCase())
    if (!acc || !acc.credential?.password) {
      notify('error', `Tài khoản ${emailAddress} chưa lưu mật khẩu trong Vault để Auto-Join.`)
      return
    }
    setJoiningEmail(emailAddress)
    try {
      const res = await window.api?.workspace.autoJoin({
        accountId: acc.id,
        headed
      })
      if (res?.success) {
        notify('success', `${emailAddress} đã Auto-Join Workspace thành công!`)
        await handleLoadWorkspace(ownerAccountId, overview?.accountId)
      } else {
        notify('error', res?.error || 'Auto-Join thất bại')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setJoiningEmail(null)
    }
  }

  const handleAutoRotateOnce = async () => {
    if (!ownerAccountId) {
      notify('error', 'Vui lòng chọn tài khoản Owner trước.')
      return
    }
    setRotatingOnce(true)
    let isAsync = false
    try {
      const res = await window.api?.workspace.autoRotateOnce({
        ownerAccountId,
        workspaceAccountId: workspaceAccountId || overview?.accountId || undefined,
        quotaThresholdPercent: quotaThreshold,
        replacementAccountIds: selectedPoolIds.size > 0 ? Array.from(selectedPoolIds) : undefined,
        autoJoin,
        reloginAfterJoin,
        proxySyncTarget: isWebMode ? proxySyncTarget : 'none',
        removeKickedFromProxies: isWebMode ? removeKickedFromProxies : false,
        headed
      })
      if (res?.success && res.async) {
        isAsync = true
      } else if (res?.success) {
        notify(
          'success',
          `Quét ${res.checkedMembers ?? 0} TV: phát hiện ${res.exhaustedCount ?? 0} hết quota, đã đổi ${(res.swaps || []).filter((s) => s.invited).length} seat.`
        )
        await handleLoadWorkspace(ownerAccountId, workspaceAccountId || overview?.accountId)
        await loadAccountsAndMonitor()
        onAccountsUpdated?.()
      } else {
        notify('error', res?.error || 'Auto-Rotate thất bại')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      if (!isAsync) {
        setRotatingOnce(false)
      }
    }
  }

  const handleCancelRotateOnce = async () => {
    await window.api?.workspace.cancelRotate?.()
    notify('success', 'Đã gửi lệnh dừng quét/đổi Seat, đang kết thúc bước hiện tại...')
  }

  const handleToggleMonitor = async () => {
    if (monitorStatus.running) {
      const st = await window.api?.workspace.monitorStop()
      if (st) setMonitorStatus(st)
      notify('success', 'Đã dừng chế độ tự động đổi Seat định kỳ.')
      return
    }
    if (!ownerAccountId) {
      notify('error', 'Vui lòng chọn tài khoản Owner trước khi bật Auto-Rotate định kỳ.')
      return
    }
    const st = await window.api?.workspace.monitorStart({
      ownerAccountId,
      workspaceAccountId: workspaceAccountId || overview?.accountId || undefined,
      quotaThresholdPercent: quotaThreshold,
      replacementAccountIds: selectedPoolIds.size > 0 ? Array.from(selectedPoolIds) : undefined,
      autoJoin,
      reloginAfterJoin,
      proxySyncTarget,
      removeKickedFromProxies,
      headed,
      intervalMinutes
    })
    if (st) setMonitorStatus(st)
    notify('success', `Đã bật Auto-Rotate Seat định kỳ mỗi ${intervalMinutes} phút!`)
  }

  const togglePoolId = (id: string) => {
    setSelectedPoolIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="flex flex-col lg:h-full min-h-0 lg:overflow-hidden space-y-3.5">
      {/* Header + Owner Selector */}
      <div className="flex items-center justify-between gap-3 flex-wrap shrink-0">
        <div className="min-w-0">
          <h2 className="text-lg font-bold tracking-tight text-slate-100 flex items-center gap-2">
            <Building2 className="h-5 w-5 text-emerald-400 shrink-0" />
            <span>Quản lý Workspace / Team Seat & Auto-Rotate</span>
          </h2>
          <p className="text-xs text-slate-400">
            Quản lý thành viên, gửi/thu hồi lời mời, tự động Kick + Join user mới khi thành viên hết quota. Auto-Rotate cũng tự lấp seat đã mua còn trống.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={ownerAccountId}
            onChange={(e) => {
              setOwnerAccountId(e.target.value)
              setWorkspaces([])
              setWorkspaceAccountId('')
              setOverview(null)
            }}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 max-w-[240px]"
          >
            <option value="">-- Chọn tài khoản Owner --</option>
            {accountsWithToken.map((a) => (
              <option key={a.id} value={a.id}>
                {a.email} ({(a.planType || 'free').toUpperCase()})
              </option>
            ))}
          </select>

          {workspaces.length > 1 && (
            <select
              value={workspaceAccountId}
              onChange={(e) => {
                setWorkspaceAccountId(e.target.value)
                handleLoadWorkspace(ownerAccountId, e.target.value)
              }}
              className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 max-w-[200px]"
            >
              {workspaces.map((w) => (
                <option key={w.accountId} value={w.accountId}>
                  {w.name || w.accountId} ({w.role})
                </option>
              ))}
            </select>
          )}

          <button
            onClick={() => handleLoadWorkspace()}
            disabled={loadingOverview || !ownerAccountId}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold transition"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingOverview ? 'animate-spin' : ''}`} />
            <span>{loadingOverview ? 'Đang tải...' : 'Tải Workspace'}</span>
          </button>
        </div>
      </div>

      {/* KPI Row */}
      {overview && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 shrink-0 text-xs">
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="text-slate-400 text-[11px]">Thành viên hiện tại</div>
            <div className="text-lg font-bold text-slate-100 mt-0.5">{overview.members.length}</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="text-slate-400 text-[11px]">Lời mời đang chờ (Pending)</div>
            <div className="text-lg font-bold text-amber-400 mt-0.5">{overview.invites.length}</div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="text-slate-400 text-[11px]">Seat đang sử dụng</div>
            <div className="text-lg font-bold text-sky-400 mt-0.5">
              {overview.seatsInUse}
              {overview.seatsEntitled ? ` / ${overview.seatsEntitled}` : ''}
            </div>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="text-slate-400 text-[11px]">Seat trống / Dự phòng Vault</div>
            <div className="text-lg font-bold text-emerald-400 mt-0.5">
              {overview.seatsAvailable !== undefined ? overview.seatsAvailable : '—'}{' '}
              <span className="text-xs font-normal text-slate-400">
                (Pool: {selectedPoolIds.size > 0 ? selectedPoolIds.size : replacementCandidates.length})
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 flex-1 min-h-0 lg:overflow-hidden">
        {/* Left Column: Auto-Rotate Seat + Batch Invite */}
        <div className="lg:col-span-5 flex flex-col gap-3 min-h-0 lg:overflow-y-auto pr-1">
          {/* Card: Auto-Rotate Seat */}
          <div className="rounded-xl border border-emerald-500/25 bg-slate-900/70 p-3.5 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <div className="flex items-center gap-1.5 font-semibold text-slate-100">
                <RotateCw className={`h-4 w-4 text-emerald-400 ${monitorStatus.running ? 'animate-spin' : ''}`} />
                <span>Tự động đổi Seat khi hết Quota</span>
              </div>
              {monitorStatus.running && (
                <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[10px] font-semibold">
                  Đang chạy ({monitorStatus.intervalMinutes}p)
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Ngưỡng hết quota (%)
                </label>
                <input
                  type="number"
                  min={50}
                  max={100}
                  value={quotaThreshold}
                  onChange={(e) => setQuotaThreshold(Math.max(50, Math.min(100, Number(e.target.value) || 95)))}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Chu kỳ tự quét (phút)
                </label>
                <input
                  type="number"
                  min={2}
                  max={240}
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(Math.max(2, Number(e.target.value) || 15))}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
              </div>
            </div>

            <div className="space-y-1.5 text-[11px] text-slate-300">
              <label className="flex items-center justify-between cursor-pointer">
                <span>Tự động Auto-Join Seat bằng Playwright</span>
                <input
                  type="checkbox"
                  checked={autoJoin}
                  onChange={(e) => setAutoJoin(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-800 text-emerald-500"
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span>Tự lấy lại OAuth Token Team sau khi Join</span>
                <input
                  type="checkbox"
                  checked={reloginAfterJoin}
                  onChange={(e) => setReloginAfterJoin(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-800 text-emerald-500"
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span>Hiện trình duyệt khi Auto-Join (Headed)</span>
                <input
                  type="checkbox"
                  checked={headed}
                  onChange={(e) => setHeaded(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-800 text-emerald-500"
                />
              </label>
            </div>

            {/* Chọn đích tự động đẩy sau khi đổi Seat (chỉ hiện trên bản Web/VPS) */}
            {isWebMode && (
              <div className="space-y-1.5 pt-1 border-t border-slate-800/80">
                <div className="flex items-center justify-between text-[11px] text-slate-300">
                  <span className="font-medium">Đích đồng bộ sau khi đổi Seat</span>
                  <span className="text-[10px] text-slate-500">Không mặc định cả 2</span>
                </div>
                <div className="grid grid-cols-4 gap-1.5 text-[11px]">
                  {(
                    [
                      { id: 'none', label: 'Không đẩy' },
                      { id: 'nineRouter', label: '9router', ready: localProxies?.nineRouter.available },
                      { id: 'cliProxyApi', label: 'CLIProxyAPI', ready: localProxies?.cliProxyApi.available },
                      { id: 'both', label: 'Cả 2' }
                    ] as const
                  ).map((opt) => {
                    const active = proxySyncTarget === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => updateProxySyncTarget(opt.id)}
                        className={`flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg border font-medium transition ${
                          active
                            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50'
                            : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200 hover:border-slate-700'
                        }`}
                      >
                        {'ready' in opt && opt.ready !== undefined && (
                          <span
                            className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                              opt.ready ? 'bg-emerald-400' : 'bg-slate-600'
                            }`}
                          />
                        )}
                        <span className="truncate">{opt.label}</span>
                      </button>
                    )
                  })}
                </div>

                {proxySyncTarget !== 'none' && (
                  <label className="flex items-center justify-between cursor-pointer text-[11px] text-slate-300 pt-0.5">
                    <span>Tự gỡ nick bị kick khỏi đích đã chọn</span>
                    <input
                      type="checkbox"
                      checked={removeKickedFromProxies}
                      onChange={(e) => setRemoveKickedFromProxies(e.target.checked)}
                      className="rounded border-slate-700 bg-slate-800 text-emerald-500"
                    />
                  </label>
                )}

                {localProxies && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span
                      className={`px-2 py-0.5 rounded-full border font-medium ${
                        localProxies.nineRouter.available
                          ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                          : 'bg-slate-800/80 text-slate-400 border-slate-700'
                      }`}
                    >
                      9router:{' '}
                      {localProxies.nineRouter.available
                        ? `Đang chạy (:${localProxies.nineRouter.port})`
                        : 'Không phát hiện'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full border font-medium truncate max-w-full ${
                        localProxies.cliProxyApi.available
                          ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                          : 'bg-slate-800/80 text-slate-400 border-slate-700'
                      }`}
                      title={localProxies.cliProxyApi.authDir}
                    >
                      CLIProxyAPI:{' '}
                      {localProxies.cliProxyApi.available
                        ? `Sẵn sàng (${localProxies.cliProxyApi.fileCount} file)`
                        : 'Không phát hiện'}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Replacement Pool Picker */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  Pool tài khoản dự phòng ({selectedPoolIds.size > 0 ? `đã chọn ${selectedPoolIds.size}` : `tự động tất cả ${replacementCandidates.length} nick`})
                </span>
                {selectedPoolIds.size > 0 && (
                  <button
                    type="button"
                    onClick={() => setSelectedPoolIds(new Set())}
                    className="text-emerald-400 hover:underline"
                  >
                    Dùng tất cả
                  </button>
                )}
              </div>
              <div className="max-h-28 overflow-y-auto rounded-lg bg-slate-950 border border-slate-800 p-1.5 space-y-1">
                {replacementCandidates.length === 0 ? (
                  <div className="text-[11px] text-slate-500 text-center py-2">
                    Chưa có nick dự phòng nào ngoài Workspace trong Vault.
                  </div>
                ) : (
                  replacementCandidates.map((acc) => (
                    <label
                      key={acc.id}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded hover:bg-slate-900 cursor-pointer text-[11px]"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={selectedPoolIds.has(acc.id)}
                          onChange={() => togglePoolId(acc.id)}
                          className="rounded border-slate-700 bg-slate-800 text-emerald-500"
                        />
                        <span className="truncate text-slate-200">{acc.email}</span>
                      </div>
                      <span className="text-[10px] text-slate-500 shrink-0">
                        {acc.credential?.password ? 'Có Pass' : 'No Pass'}
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>

            {monitorStatus.lastSummary && (
              <div className="text-[11px] text-slate-400 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5">
                Lần quét gần nhất: {monitorStatus.lastSummary}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 pt-1">
              {rotatingOnce ? (
                <button
                  type="button"
                  onClick={handleCancelRotateOnce}
                  className="flex items-center justify-center gap-1.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold transition"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  <span>Dừng quét/đổi</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleAutoRotateOnce}
                  disabled={!ownerAccountId}
                  className="flex items-center justify-center gap-1.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold transition"
                >
                  <Play className="h-3.5 w-3.5" />
                  <span>Quét & Đổi ngay</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleToggleMonitor}
                disabled={!ownerAccountId && !monitorStatus.running}
                className={`flex items-center justify-center gap-1.5 py-2 rounded-lg font-semibold transition border ${
                  monitorStatus.running
                    ? 'bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border-rose-500/40'
                    : 'bg-sky-600/20 hover:bg-sky-600/30 text-sky-300 border-sky-500/40'
                }`}
              >
                {monitorStatus.running ? (
                  <>
                    <Square className="h-3.5 w-3.5" />
                    <span>Dừng định kỳ</span>
                  </>
                ) : (
                  <>
                    <RotateCw className="h-3.5 w-3.5" />
                    <span>Bật Auto định kỳ</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Card: Batch Invite */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-200 flex items-center gap-1.5">
                <UserPlus className="h-4 w-4 text-emerald-400" />
                <span>Mời thành viên vào Seat (Batch Invite)</span>
              </span>
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value)}
                className="px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] text-slate-300"
              >
                <option value="standard-user">Member</option>
                <option value="account-admin">Admin</option>
              </select>
            </div>

            <textarea
              value={inviteEmailsText}
              onChange={(e) => setInviteEmailsText(e.target.value)}
              rows={3}
              placeholder="Nhập danh sách email (mỗi dòng 1 email hoặc cách nhau bằng dấu phẩy)..."
              className="w-full p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-600 font-mono resize-none focus:outline-none focus:border-emerald-500"
            />

            <button
              type="button"
              onClick={handleInviteBatch}
              disabled={inviting || !overview}
              className="w-full flex items-center justify-center gap-1.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-semibold transition"
            >
              {inviting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UserPlus className="h-3.5 w-3.5" />}
              <span>{inviting ? 'Đang gửi lời mời...' : 'Gửi lời mời Workspace'}</span>
            </button>
          </div>
        </div>

        {/* Right Column: Members + Pending Invites + Live Log */}
        <div className="lg:col-span-7 flex flex-col gap-3 min-h-0 lg:overflow-hidden">
          <div className="flex-1 min-h-0 rounded-xl border border-slate-800 bg-slate-900/60 overflow-hidden flex flex-col">
            <div className="px-3.5 py-2.5 border-b border-slate-800 flex items-center justify-between text-xs font-semibold text-slate-200">
              <span className="flex items-center gap-1.5">
                <Users className="h-4 w-4 text-emerald-400" />
                <span>Danh sách Thành viên & Lời mời đang chờ</span>
              </span>
              {overview && (
                <span className="hidden md:inline text-[11px] font-mono text-slate-500">ID: {overview.accountId}</span>
              )}
            </div>

            {!overview ? (
              <div className="flex-1 flex items-center justify-center text-xs text-slate-500 p-6 text-center">
                Chọn tài khoản Owner (gói Team/Business) ở góc trên và bấm "Tải Workspace" để xem danh sách seat.
              </div>
            ) : (
              <div className="flex-1 overflow-auto divide-y divide-slate-800/70 text-xs">
                {/* Members */}
                {overview.members.map((m) => {
                  const vaultAcc = vaultByEmail.get(m.email.toLowerCase())
                  const pUsed = vaultAcc?.quota?.primary?.usedPercent
                  const sUsed = vaultAcc?.quota?.secondary?.usedPercent
                  const isOwnerRole = m.role.toLowerCase().includes('owner')
                  return (
                    <div
                      key={m.id || m.email}
                      className="px-3.5 py-2 flex items-center justify-between gap-2 hover:bg-slate-800/30"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-slate-200 truncate">{m.email}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase ${
                              isOwnerRole
                                ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            {m.role}
                          </span>
                          {m.seatType && (
                            <span className="text-[10px] text-slate-500">({m.seatType})</span>
                          )}
                        </div>
                        {vaultAcc && (pUsed !== undefined || sUsed !== undefined) && (
                          <div className="text-[10px] text-slate-400 mt-0.5 font-mono">
                            Quota: {pUsed !== undefined ? `5h=${Math.round(pUsed)}%` : ''}{' '}
                            {sUsed !== undefined ? `7d=${Math.round(sUsed)}%` : ''}
                          </div>
                        )}
                      </div>

                      {!isOwnerRole && (
                        <button
                          onClick={() => handleRemoveMember(m)}
                          className="flex items-center gap-1 px-2.5 py-1 rounded bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 text-[11px] font-medium transition shrink-0"
                          title="Kick thành viên này khỏi Workspace để giải phóng seat"
                        >
                          <UserMinus className="h-3 w-3" />
                          <span>Kick</span>
                        </button>
                      )}
                    </div>
                  )
                })}

                {/* Pending Invites */}
                {overview.invites.map((inv) => {
                  const vaultAcc = vaultByEmail.get(inv.emailAddress.toLowerCase())
                  return (
                    <div
                      key={`inv-${inv.emailAddress}`}
                      className="px-3.5 py-2 flex items-center justify-between gap-2 bg-amber-950/15 hover:bg-amber-950/25"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-amber-200 truncate">{inv.emailAddress}</span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                            PENDING INVITE
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {vaultAcc?.credential?.password && (
                          <button
                            onClick={() => handleAutoJoinInvite(inv.emailAddress)}
                            disabled={joiningEmail === inv.emailAddress}
                            className="flex items-center gap-1 px-2 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 text-[11px] font-medium transition disabled:opacity-50"
                            title="Mở Playwright tự đăng nhập và chấp nhận lời mời vào Workspace"
                          >
                            {joiningEmail === inv.emailAddress ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <LogIn className="h-3 w-3" />
                            )}
                            <span>Auto-Join</span>
                          </button>
                        )}
                        <button
                          onClick={() => handleRevokeInvite(inv.emailAddress)}
                          className="flex items-center gap-1 px-2 py-1 rounded bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 text-[11px] font-medium transition"
                          title="Thu hồi lời mời để trả lại seat"
                        >
                          <XCircle className="h-3 w-3" />
                          <span>Thu hồi</span>
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Live Workspace Activity Log */}
          <div className="h-40 rounded-xl border border-slate-800 bg-slate-950 p-3 flex flex-col shrink-0">
            <div className="flex items-center justify-between text-[11px] text-slate-400 pb-1.5 border-b border-slate-800/80">
              <span className="flex items-center gap-1.5 font-semibold text-slate-300">
                <Shield className="h-3.5 w-3.5 text-emerald-400" />
                <span>Nhật ký Auto-Rotate & Auto-Join</span>
              </span>
              {logs.length > 0 && (
                <button onClick={() => setLogs([])} className="text-slate-500 hover:text-slate-300">
                  Xoá
                </button>
              )}
            </div>
            <div
              ref={workspaceLogContainerRef}
              onScroll={handleWorkspaceLogScroll}
              className="flex-1 overflow-y-auto pt-1.5 font-mono text-[11px] space-y-1"
            >
              {logs.length === 0 ? (
                <div className="text-slate-600 text-center py-4 font-sans">
                  Chưa có hoạt động Auto-Rotate nào.
                </div>
              ) : (
                logs.map((l) => (
                  <div key={l.id} className="log-row flex items-start gap-1.5 break-words">
                    <span className="text-slate-600 shrink-0">[{formatLogTime(l.time)}]</span>
                    {l.email && <span className="text-sky-400 shrink-0">[{l.email}]</span>}
                    <span
                      className={
                        l.level === 'error'
                          ? 'text-rose-400'
                          : l.level === 'success'
                          ? 'text-emerald-300'
                          : 'text-slate-300'
                      }
                    >
                      {l.message}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
