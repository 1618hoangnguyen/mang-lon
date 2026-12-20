import React, { useState, useEffect, useRef, useMemo } from 'react'
import { Trash2, Copy, Check, RefreshCw, Search } from 'lucide-react'
import { JobProgress } from '../../../main/queue/jobQueue'
import { showToast } from '../components/Toast'

type LogCategory =
  | 'system'
  | 'autologin'
  | 'twofactor'
  | 'emailchange'
  | 'workspace'
  | 'autoheal'
  | 'codex'

interface LogEntry {
  id: string
  timestamp: string
  category: LogCategory
  email?: string
  message: string
  level: 'info' | 'success' | 'error'
}

function formatLogTime(iso: string): string {
  try {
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
  } catch {
    return iso
  }
}

export default function LogsPage({ isActive = true }: { isActive?: boolean }): JSX.Element {
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [loading, setLoading] = useState<boolean>(false)
  const [filter, setFilter] = useState<
    'all' | 'autoheal' | 'workspace' | 'autologin' | 'emailchange' | 'twofactor' | 'system'
  >('all')
  const [searchText, setSearchText] = useState<string>('')
  const [copied, setCopied] = useState<boolean>(false)
  const logContainerRef = useRef<HTMLDivElement | null>(null)
  const stickToLatestRef = useRef(true)

  const appendLog = (entry: Omit<LogEntry, 'id' | 'timestamp'> & { timestamp?: string }) => {
    const msg = String(entry.message || '').trim()
    if (!msg) return
    setLogs((prev) => [
      ...prev.slice(-999),
      {
        ...entry,
        message: msg,
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: entry.timestamp || new Date().toISOString()
      }
    ])
  }

  const loadPersistedLogs = async () => {
    setLoading(true)
    try {
      const list = await window.api?.logs?.list({ limit: 800 })
      if (Array.isArray(list)) {
        setLogs(list as LogEntry[])
      }
    } catch (err) {
      console.error('Failed to load persisted logs:', err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    const onAutoLogin = (_: any, p: JobProgress) => {
      appendLog({
        category: 'autologin',
        email: p.email,
        message: p.step,
        level: p.status === 'ok' ? 'success' : p.status === 'failed' ? 'error' : 'info'
      })
    }

    const onTwoFactor = (_: any, p: JobProgress) => {
      appendLog({
        category: 'twofactor',
        email: p.email,
        message: p.step,
        level: p.status === 'ok' ? 'success' : p.status === 'failed' ? 'error' : 'info'
      })
    }

    const onRelogin = (_: any, p: { id: string; email: string; step: string }) => {
      appendLog({
        category: 'autologin',
        email: p.email,
        message: p.step,
        level: 'info'
      })
    }

    const onCodexSwitched = (_: any, data: { email?: string; message?: string; time?: string }) => {
      if (data?.email) {
        appendLog({
          category: 'codex',
          email: data.email,
          message: data.message || `Đã chuyển tài khoản Codex CLI sang ${data.email}`,
          level: 'success',
          timestamp: data.time
        })
      }
    }

    const onCodexLog = (
      _: any,
      ev: { time?: string; email?: string; message: string; level?: 'info' | 'success' | 'error' }
    ) => {
      if (!ev?.message) return
      appendLog({
        category: 'codex',
        email: ev.email,
        message: ev.message,
        level: ev.level || 'info',
        timestamp: ev.time
      })
    }

    const onEmailChange = (_: any, p: JobProgress) => {
      appendLog({
        category: 'emailchange',
        email: p.email,
        message: p.step,
        level: p.status === 'ok' ? 'success' : p.status === 'failed' ? 'error' : 'info'
      })
    }

    const onWorkspace = (
      _: any,
      ev: { time?: string; email?: string; message: string; level?: 'info' | 'success' | 'error' }
    ) => {
      if (!ev?.message) return
      appendLog({
        category: 'workspace',
        email: ev.email,
        message: ev.message,
        level: ev.level || 'info',
        timestamp: ev.time
      })
    }

    const onAutoHeal = (
      _: any,
      ev: { time?: string; email?: string; message: string; level?: 'info' | 'success' | 'error' }
    ) => {
      if (!ev?.message) return
      appendLog({
        category: 'autoheal',
        email: ev.email,
        message: ev.message,
        level: ev.level || 'info',
        timestamp: ev.time
      })
    }

    const u1 = window.api?.on('autologin:progress', onAutoLogin)
    const u2 = window.api?.on('twofactor:progress', onTwoFactor)
    const u3 = window.api?.on('accounts:reloginProgress', onRelogin)
    const u4 = window.api?.on('codex:switched', onCodexSwitched)
    const u4b = window.api?.on('codex:log', onCodexLog)
    const u5 = window.api?.on('emailchange:progress', onEmailChange)
    const u6 = window.api?.on('workspace:progress', onWorkspace)
    const u7 = window.api?.on('tokenRefresher:log', onAutoHeal)

    return () => {
      if (typeof u1 === 'function') u1()
      if (typeof u2 === 'function') u2()
      if (typeof u3 === 'function') u3()
      if (typeof u4 === 'function') u4()
      if (typeof u4b === 'function') u4b()
      if (typeof u5 === 'function') u5()
      if (typeof u6 === 'function') u6()
      if (typeof u7 === 'function') u7()
    }
  }, [])

  useEffect(() => {
    if (isActive) loadPersistedLogs()
  }, [isActive])

  useEffect(() => {
    if (!isActive) return
    const container = logContainerRef.current
    if (!container || !stickToLatestRef.current) return
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight
    })
  }, [isActive, logs.length, filter, searchText])

  const handleLogScroll = () => {
    const container = logContainerRef.current
    if (!container) return
    stickToLatestRef.current =
      container.scrollHeight - container.scrollTop - container.clientHeight < 48
  }

  const filteredLogs = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    return logs.filter((l) => {
      if (filter !== 'all') {
        if (filter === 'system') {
          if (l.category !== 'system' && l.category !== 'codex') return false
        } else if (l.category !== filter) {
          return false
        }
      }
      if (q) {
        const hay = `${l.email || ''} ${l.message} ${l.category}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [logs, filter, searchText])

  const handleCopyLogs = () => {
    const text = filteredLogs
      .map(
        (l) =>
          `[${formatLogTime(l.timestamp)}] [${l.category.toUpperCase()}]${
            l.email ? ` [${l.email}]` : ''
          } ${l.message}`
      )
      .join('\n')
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleClearLogs = async () => {
    try {
      await window.api?.logs?.clear()
      setLogs([])
      showToast('success', 'Đã xoá toàn bộ nhật ký hoạt động đã lưu.')
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể xoá nhật ký')
    }
  }

  const categoryColor = (cat: LogCategory): string => {
    switch (cat) {
      case 'autoheal':
        return 'text-emerald-400'
      case 'workspace':
        return 'text-amber-400'
      case 'autologin':
        return 'text-sky-400'
      case 'emailchange':
        return 'text-cyan-400'
      case 'twofactor':
        return 'text-indigo-400'
      default:
        return 'text-slate-400'
    }
  }

  return (
    <div className="flex flex-col md:h-full min-h-0 space-y-3.5">
      <div className="flex items-center justify-between gap-3 flex-wrap shrink-0">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-100">
            Nhật ký hoạt động (Lưu bền vững trên đĩa)
          </h2>
          <p className="text-xs text-slate-400">
            Tự động lưu lịch sử Auto-Heal, Đổi Seat Workspace, Auto Login, Đổi Email & 2FA xuyên F5 và restart VPS
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={loadPersistedLogs}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Làm mới</span>
          </button>

          <button
            type="button"
            onClick={handleCopyLogs}
            disabled={filteredLogs.length === 0}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 text-xs font-medium transition"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>{copied ? 'Đã sao chép' : 'Copy log'}</span>
          </button>

          <button
            type="button"
            onClick={handleClearLogs}
            disabled={logs.length === 0}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-rose-900/60 hover:text-rose-200 disabled:opacity-50 text-slate-300 text-xs font-medium transition"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>Xoá log</span>
          </button>
        </div>
      </div>

      {/* Filter tabs + search */}
      <div className="flex items-center justify-between gap-2 flex-wrap shrink-0">
        <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-900 border border-slate-800 text-xs overflow-x-auto">
          {(
            [
              { id: 'all', label: `Tất cả (${logs.length})` },
              { id: 'autoheal', label: 'Auto-Heal' },
              { id: 'workspace', label: 'Workspace' },
              { id: 'autologin', label: 'Auto Login' },
              { id: 'emailchange', label: 'Đổi Email' },
              { id: 'twofactor', label: 'Đổi 2FA' },
              { id: 'system', label: 'Hệ thống' }
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`px-2.5 py-1 rounded-md transition font-medium whitespace-nowrap ${
                filter === tab.id
                  ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-64">
          <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Lọc theo email, lỗi, từ khoá..."
            className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
          />
        </div>
      </div>

      <div
        ref={logContainerRef}
        onScroll={handleLogScroll}
        className="flex-1 min-h-0 rounded-xl border border-slate-800 bg-slate-950 p-4 font-mono text-xs overflow-y-auto space-y-1.5 max-h-[70dvh] md:max-h-none"
      >
        {filteredLogs.length === 0 ? (
          <div className="text-slate-500 text-center py-12 font-sans">
            Chưa có bản ghi nhật ký nào phù hợp bộ lọc.
          </div>
        ) : (
          filteredLogs.map((log) => (
            <div key={log.id} className="log-row leading-relaxed flex items-start gap-2 break-words">
              <span className="text-slate-500 shrink-0">[{formatLogTime(log.timestamp)}]</span>
              <span className={`shrink-0 font-semibold ${categoryColor(log.category)}`}>
                [{log.category.toUpperCase()}]
              </span>
              {log.email && <span className="text-slate-300 shrink-0">[{log.email}]</span>}
              <span
                className={
                  log.level === 'error'
                    ? 'text-rose-400'
                    : log.level === 'success'
                    ? 'text-emerald-300'
                    : 'text-slate-300'
                }
              >
                {log.message}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
