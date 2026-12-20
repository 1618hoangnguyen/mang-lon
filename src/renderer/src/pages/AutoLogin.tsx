import React, { useState, useEffect } from 'react'
import {
  Play,
  XCircle,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Trash2,
  Smartphone,
  Eye,
  EyeOff,
  PlugZap
} from 'lucide-react'
import { ParseResult } from '../../../main/parsers/inputParser'
import { JobProgress } from '../../../main/queue/jobQueue'
import { showToast } from '../components/Toast'

interface AutoLoginProps {
  isActive?: boolean
  onBatchFinished?: () => void
}

export default function AutoLoginPage({
  isActive = true,
  onBatchFinished
}: AutoLoginProps): JSX.Element {
  const [inputText, setInputText] = useState<string>('')
  const [parseResult, setParseResult] = useState<ParseResult | null>(null)
  const [headed, setHeaded] = useState<boolean>(false)
  const [concurrency, setConcurrency] = useState<number>(2)
  const isWebMode = typeof window !== 'undefined' && !(window as any).__electronPreload
  const [directNineRouter, setDirectNineRouter] = useState<boolean>(false)
  const [directCockpit, setDirectCockpit] = useState<boolean>(false)
  const [saveCredentials, setSaveCredentials] = useState<boolean>(false)
  const [nineRouterPort, setNineRouterPort] = useState<number>(9876)
  const [cockpitPort, setCockpitPort] = useState<number>(8080)
  const [viotpApiKey, setViotpApiKey] = useState<string>('')
  const [showViotpKey, setShowViotpKey] = useState<boolean>(false)
  const [testingViotp, setTestingViotp] = useState<boolean>(false)
  const [useViotp, setUseViotp] = useState<boolean>(false)

  const [isRunning, setIsRunning] = useState<boolean>(false)
  const [jobs, setJobs] = useState<Map<string, JobProgress>>(new Map())
  const [colEmail, setColEmail] = useState<string>('')
  const [colStep, setColStep] = useState<string>('')
  const [colStatus, setColStatus] = useState<string>('all')
  const [colPlan, setColPlan] = useState<string>('all')

  const notify = (type: 'success' | 'error', message: string) => {
    showToast(type, message, 4000)
  }

  // Nạp cấu hình mặc định từ Settings (tự động đồng bộ lại mỗi khi chuyển sang tab Auto Login)
  useEffect(() => {
    if (!isActive) return
    window.api?.settings
      ?.get()
      .then((s) => {
        if (s) {
          setSaveCredentials(Boolean(s.saveCredentialsDefault))
          if (s.nineRouterPort) setNineRouterPort(s.nineRouterPort)
          if (s.cockpitPort) setCockpitPort(s.cockpitPort)
          setViotpApiKey(s.viotpApiKey || '')
        }
      })
      .catch(() => {})
  }, [isActive])

  // Tự động phân tích khi người dùng dán hoặc sửa text
  useEffect(() => {
    const timer = setTimeout(async () => {
      if (!inputText.trim()) {
        setParseResult(null)
        return
      }
      try {
        const res = await window.api?.autologin.parse(inputText)
        setParseResult(res)
      } catch (err) {
        console.error('Parse failed:', err)
      }
    }, 300)

    return () => clearTimeout(timer)
  }, [inputText])

  // Lắng nghe sự kiện tiến độ realtime + đồng bộ trạng thái chạy ngầm trên VPS Web
  useEffect(() => {
    window.api?.jobs?.status?.().then((st) => {
      if (st?.activeTask === 'autologin') setIsRunning(true)
    }).catch(() => {})

    const handleProgress = (_: any, progress: JobProgress) => {
      if (progress.status === 'running' || progress.status === 'pending') {
        setIsRunning(true)
      }
      setJobs((prev) => {
        const next = new Map(prev)
        next.set(progress.id, progress)
        return next
      })
    }

    const handleDone = (_: any, info?: { success?: boolean; error?: string }) => {
      setIsRunning(false)
      if (info && info.success === false && info.error) {
        notify('error', `Batch Auto Login kết thúc có lỗi: ${info.error}`)
      }
      onBatchFinished?.()
    }

    const unsub = window.api?.on('autologin:progress', handleProgress)
    const unsubDone = window.api?.on('autologin:done', handleDone)
    return () => {
      if (typeof unsub === 'function') unsub()
      else window.api?.off('autologin:progress', handleProgress)
      if (typeof unsubDone === 'function') unsubDone()
      else window.api?.off('autologin:done', handleDone)
    }
  }, [])

  const saveViotpApiKey = async (key: string) => {
    try {
      await window.api?.settings?.save({ viotpApiKey: key.trim() })
    } catch {
      // ignore
    }
  }

  const handleTestViotp = async () => {
    const trimmed = viotpApiKey.trim()
    if (!trimmed) {
      notify('error', 'Chưa nhập ViOTP API Key')
      return
    }
    setTestingViotp(true)
    try {
      const res = await window.api?.viotp?.test(trimmed)
      if (res) {
        if (res.success) {
          await saveViotpApiKey(trimmed)
          notify('success', `${res.message} • Đã tự động lưu API Key`)
        } else {
          notify('error', res.message)
        }
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setTestingViotp(false)
    }
  }

  const handleStart = async () => {
    if (!parseResult || parseResult.valid.length === 0) {
      notify('error', 'Vui lòng nhập ít nhất một dòng tài khoản hợp lệ!')
      return
    }

    // Lưu ViOTP API Key trước khi chạy để loginFlow đọc được bản mới nhất
    await saveViotpApiKey(viotpApiKey)

    setIsRunning(true)
    setJobs(new Map())

    let isAsync = false
    try {
      const res: any = await window.api?.autologin.start({
        rawText: inputText,
        concurrency,
        headed,
        directNineRouter: isWebMode ? directNineRouter : false,
        directCockpit: isWebMode ? directCockpit : false,
        saveCredentials,
        useViotp
      })
      if (res?.success === false) {
        notify('error', res.error || 'Không thể khởi chạy Auto Login')
      } else if (res?.async) {
        isAsync = true
      } else {
        onBatchFinished?.()
      }
    } catch (err: any) {
      notify('error', `Lỗi khi khởi chạy: ${err?.message || String(err)}`)
    } finally {
      if (!isAsync) {
        setIsRunning(false)
      }
    }
  }

  const handleCancel = async () => {
    await window.api?.autologin.cancel()
    notify('success', 'Đã gửi lệnh dừng Auto Login, đang kết thúc phiên trình duyệt hiện tại...')
  }

  const jobsList = Array.from(jobs.values())
  const successCount = jobsList.filter((j) => j.status === 'ok').length
  const failedCount = jobsList.filter((j) => j.status === 'failed').length

  return (
    <div className="flex flex-col lg:h-full space-y-4">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-slate-100">Đăng nhập tự động (Auto Login)</h2>
        <p className="text-xs text-slate-400">
          Tự động hoá đăng nhập hàng loạt tài khoản ChatGPT qua OAuth PKCE, lấy token và lưu vào Vault
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 flex-1 min-h-0">
        {/* Left input & options column */}
        <div className="lg:col-span-1 rounded-xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-3">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-slate-300">
              Danh sách tài khoản (email|pass|2fa)
            </label>
            {parseResult && (
              <span className="text-[11px] text-emerald-400 font-medium">
                {parseResult.valid.length} hợp lệ
              </span>
            )}
          </div>

          <textarea
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            disabled={isRunning}
            placeholder="email@example.com|password|2fa_secret&#10;email2@example.com|password|2fa_secret"
            className="flex-1 w-full p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-600 font-mono resize-none focus:outline-none focus:border-emerald-500 disabled:opacity-50"
          />

          {/* Validation summary badge */}
          {parseResult && (parseResult.invalid.length > 0 || parseResult.duplicates.length > 0) && (
            <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-400 space-y-0.5">
              {parseResult.invalid.length > 0 && (
                <div className="text-rose-400">⚠️ {parseResult.invalid.length} dòng lỗi định dạng</div>
              )}
              {parseResult.duplicates.length > 0 && (
                <div className="text-amber-400">⚠️ {parseResult.duplicates.length} email bị trùng lặp</div>
              )}
            </div>
          )}

          {/* Options */}
          <div className="space-y-2 pt-2 border-t border-slate-800 text-xs text-slate-300">
            <label className="flex items-center justify-between cursor-pointer">
              <span>Mở trình duyệt (Headed mode)</span>
              <input
                type="checkbox"
                checked={headed}
                onChange={(e) => setHeaded(e.target.checked)}
                disabled={isRunning}
                className="rounded border-slate-700 bg-slate-800 text-emerald-500"
              />
            </label>

            {isWebMode && (
              <>
                <label className="flex items-center justify-between cursor-pointer">
                  <span>Đẩy trực tiếp vào 9router (cổng {nineRouterPort})</span>
                  <input
                    type="checkbox"
                    checked={directNineRouter}
                    onChange={(e) => setDirectNineRouter(e.target.checked)}
                    disabled={isRunning}
                    className="rounded border-slate-700 bg-slate-800 text-emerald-500"
                  />
                </label>

                <label className="flex items-center justify-between cursor-pointer">
                  <span>Đẩy trực tiếp vào Cockpit Tools (Deep-link / Cổng {cockpitPort})</span>
                  <input
                    type="checkbox"
                    checked={directCockpit}
                    onChange={(e) => setDirectCockpit(e.target.checked)}
                    disabled={isRunning}
                    className="rounded border-slate-700 bg-slate-800 text-emerald-500"
                  />
                </label>
              </>
            )}

            <label className="flex items-center justify-between cursor-pointer">
              <span>Lưu mật khẩu / 2FA vào Vault</span>
              <input
                type="checkbox"
                checked={saveCredentials}
                onChange={(e) => setSaveCredentials(e.target.checked)}
                disabled={isRunning}
                className="rounded border-slate-700 bg-slate-800 text-emerald-500"
              />
            </label>

            <div className="flex items-center justify-between">
              <span>Số luồng song song (Concurrency)</span>
              <input
                type="number"
                min={1}
                max={5}
                value={concurrency}
                onChange={(e) =>
                  setConcurrency(Math.max(1, Math.min(5, parseInt(e.target.value) || 1)))
                }
                disabled={isRunning}
                className="w-16 px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-center text-xs"
              />
            </div>

            {/* ViOTP API Key cho xác minh số điện thoại */}
            <div className="pt-2 border-t border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between gap-1">
                <span className="flex items-center gap-1 text-[11px] font-medium text-slate-300">
                  <Smartphone className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                  <span>ViOTP API Key (Ver SĐT)</span>
                </span>
                <span className="text-[10px] text-emerald-400/90">Vinaphone → Viettel</span>
              </div>
              <label className="flex items-center justify-between cursor-pointer">
                <span>Dùng ViOTP khi dính verify SĐT (tốn tiền)</span>
                <input
                  type="checkbox"
                  checked={useViotp}
                  onChange={(e) => setUseViotp(e.target.checked)}
                  disabled={isRunning}
                  className="rounded border-slate-700 bg-slate-800 text-emerald-500"
                />
              </label>
              <div className="flex items-center gap-1.5">
                <div className="relative flex-1">
                  <input
                    type={showViotpKey ? 'text' : 'password'}
                    value={viotpApiKey}
                    onChange={(e) => setViotpApiKey(e.target.value)}
                    onBlur={() => saveViotpApiKey(viotpApiKey)}
                    disabled={isRunning}
                    placeholder="Nhập ViOTP API Key..."
                    className="w-full px-2.5 py-1.5 pr-7 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-200 placeholder-slate-600 font-mono focus:outline-none focus:border-emerald-500 disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={() => setShowViotpKey((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
                    title={showViotpKey ? 'Ẩn API Key' : 'Hiện API Key'}
                  >
                    {showViotpKey ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={handleTestViotp}
                  disabled={isRunning || testingViotp}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 text-[11px] text-slate-200 font-medium transition shrink-0"
                  title="Kiểm tra kết nối và số dư ViOTP"
                >
                  {testingViotp ? (
                    <Loader2 className="h-3 w-3 animate-spin text-emerald-400" />
                  ) : (
                    <PlugZap className="h-3 w-3 text-emerald-400" />
                  )}
                  <span>Test</span>
                </button>
              </div>
            </div>
          </div>

          {/* Action button */}
          {isRunning ? (
            <button
              onClick={handleCancel}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold text-xs transition shadow-sm"
            >
              <XCircle className="h-4 w-4" />
              <span>Dừng lại (Cancel)</span>
            </button>
          ) : (
            <button
              onClick={handleStart}
              disabled={!parseResult || parseResult.valid.length === 0}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold text-xs transition shadow-sm"
            >
              <Play className="h-4 w-4 fill-white" />
              <span>Bắt đầu Auto Login ({parseResult?.valid.length || 0})</span>
            </button>
          )}
        </div>

        {/* Live Job Table & Status */}
        <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-3 min-h-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <h3 className="text-xs font-semibold text-slate-300">Tiến trình chạy thời gian thực</h3>
              {jobsList.length > 0 && (
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-emerald-400 font-semibold">Thành công: {successCount}</span>
                  <span className="text-slate-500">|</span>
                  <span className="text-rose-400 font-semibold">Thất bại: {failedCount}</span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2">
              {isRunning ? (
                <span className="flex items-center gap-1.5 text-xs text-emerald-400 animate-pulse font-medium">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Đang xử lý...</span>
                </span>
              ) : (
                jobsList.length > 0 && (
                  <button
                    onClick={() => setJobs(new Map())}
                    className="flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-200 text-xs transition"
                    title="Xoá bảng tiến trình"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )
              )}
            </div>
          </div>

          <div className="flex-1 rounded-lg border border-slate-800 bg-slate-950 overflow-hidden flex flex-col min-h-0">
            {jobsList.length === 0 ? (
              <div className="flex-1 flex items-center justify-center text-xs text-slate-500 p-8 text-center">
                Chưa có công việc nào đang chạy. Nhập danh sách tài khoản và bấm "Bắt đầu Auto Login".
              </div>
            ) : (
              <div className="overflow-auto flex-1">
                <table className="w-full min-w-[680px] table-fixed text-left border-collapse text-xs">
                  <colgroup>
                    <col className="w-[28%]" />
                    <col className="w-[46%]" />
                    <col className="w-[110px]" />
                    <col className="w-[76px]" />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-slate-900 shadow-[0_1px_0_0_rgba(30,41,59,1)]">
                    <tr className="bg-slate-900 text-slate-400 font-medium whitespace-nowrap">
                      <th className="p-2.5">Email</th>
                      <th className="p-2.5">Bước hiện tại / Chi tiết</th>
                      <th className="p-2.5">Trạng thái</th>
                      <th className="p-2.5 text-right">Gói</th>
                    </tr>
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
                        <input
                          type="text"
                          value={colStep}
                          onChange={(e) => setColStep(e.target.value)}
                          placeholder="Lọc chi tiết / lỗi..."
                          className="w-full px-2 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                        />
                      </th>
                      <th className="p-1.5">
                        <select
                          value={colStatus}
                          onChange={(e) => setColStatus(e.target.value)}
                          className="w-full px-1.5 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="all">Tất cả</option>
                          <option value="ok">Thành công</option>
                          <option value="failed">Thất bại</option>
                          <option value="running">Đang chạy</option>
                          <option value="pending">Chờ</option>
                          <option value="cancelled">Đã huỷ</option>
                        </select>
                      </th>
                      <th className="p-1.5">
                        <select
                          value={colPlan}
                          onChange={(e) => setColPlan(e.target.value)}
                          className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="all">Tất cả</option>
                          {Array.from(
                            new Set(jobsList.map((j) => (j.result?.planType || '-').toLowerCase()))
                          )
                            .sort()
                            .map((p) => (
                              <option key={p} value={p}>
                                {p.toUpperCase()}
                              </option>
                            ))}
                        </select>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 text-slate-300">
                    {jobsList
                      .filter((job) => {
                        if (colEmail.trim() && !job.email.toLowerCase().includes(colEmail.trim().toLowerCase()))
                          return false
                        if (colStep.trim() && !(job.step || '').toLowerCase().includes(colStep.trim().toLowerCase()))
                          return false
                        if (colStatus !== 'all' && job.status !== colStatus) return false
                        if (colPlan !== 'all' && (job.result?.planType || '-').toLowerCase() !== colPlan)
                          return false
                        return true
                      })
                      .map((job) => (
                      <tr key={job.id} className="hover:bg-slate-900/40 transition">
                        <td className="p-2.5 font-medium text-slate-200 truncate" title={job.email}>
                          {job.email}
                        </td>
                        <td
                          className={`p-2.5 break-words ${
                            job.status === 'failed' ? 'text-rose-300/90' : 'text-slate-400'
                          }`}
                          title={job.step}
                        >
                          {job.step}
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          {job.status === 'ok' ? (
                            <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                              <span>Thành công</span>
                            </span>
                          ) : job.status === 'failed' ? (
                            <span className="inline-flex items-center gap-1 text-rose-400 font-medium">
                              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                              <span>Thất bại</span>
                            </span>
                          ) : job.status === 'running' ? (
                            <span className="inline-flex items-center gap-1 text-sky-400 font-medium">
                              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                              <span>Đang chạy</span>
                            </span>
                          ) : job.status === 'cancelled' ? (
                            <span className="text-amber-400 font-medium">Đã huỷ</span>
                          ) : (
                            <span className="text-slate-500">Chờ...</span>
                          )}
                        </td>
                        <td className="p-2.5 text-right uppercase text-[11px] font-semibold text-slate-400 whitespace-nowrap">
                          {job.result?.planType || '-'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
