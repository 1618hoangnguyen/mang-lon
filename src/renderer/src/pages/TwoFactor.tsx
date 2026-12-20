import React, { useState, useEffect } from 'react'
import {
  Play,
  XCircle,
  Copy,
  Download,
  Check,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Database,
  Trash2
} from 'lucide-react'
import { ParseResult } from '../../../main/parsers/inputParser'
import { JobProgress } from '../../../main/queue/jobQueue'
import VaultAccountPickerModal from '../components/VaultAccountPickerModal'
import { showToast } from '../components/Toast'

interface TwoFactorProps {
  preset?: { text: string; ts: number } | null
  onBatchFinished?: () => void
}

export default function TwoFactorPage({ preset, onBatchFinished }: TwoFactorProps): JSX.Element {
  const [inputText, setInputText] = useState<string>('')
  const [parseResult, setParseResult] = useState<ParseResult | null>(null)
  const [actionMode, setActionMode] = useState<'rotate' | 'enable' | 'disable'>('rotate')
  const [headed, setHeaded] = useState<boolean>(true)
  const [concurrency, setConcurrency] = useState<number>(1)
  const [saveVault, setSaveVault] = useState<boolean>(true)

  const [isRunning, setIsRunning] = useState<boolean>(false)
  const [jobs, setJobs] = useState<Map<string, JobProgress>>(new Map())
  const [copied, setCopied] = useState<boolean>(false)
  const [copiedRowId, setCopiedRowId] = useState<string | null>(null)
  const [showVaultPicker, setShowVaultPicker] = useState<boolean>(false)
  const [colEmail, setColEmail] = useState<string>('')
  const [colStep, setColStep] = useState<string>('')
  const [colStatus, setColStatus] = useState<string>('all')
  const [colSecret, setColSecret] = useState<string>('all')

  const notify = (type: 'success' | 'error', message: string) => {
    showToast(type, message, 4000)
  }

  useEffect(() => {
    if (preset?.text) {
      setInputText(preset.text)
      notify('success', 'Đã nạp danh sách tài khoản được chọn từ Kho tài khoản!')
    }
  }, [preset])

  // Tự động phân tích khi thay đổi input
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

  // Lắng nghe sự kiện tiến độ đổi 2FA + đồng bộ trạng thái chạy ngầm trên VPS Web
  useEffect(() => {
    window.api?.jobs?.status?.().then((st) => {
      if (st?.activeTask === 'twofactor') setIsRunning(true)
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
        notify('error', `Batch Đổi 2FA kết thúc có lỗi: ${info.error}`)
      }
      onBatchFinished?.()
    }

    const unsub = window.api?.on('twofactor:progress', handleProgress)
    const unsubDone = window.api?.on('twofactor:done', handleDone)
    return () => {
      if (typeof unsub === 'function') unsub()
      else window.api?.off('twofactor:progress', handleProgress)
      if (typeof unsubDone === 'function') unsubDone()
      else window.api?.off('twofactor:done', handleDone)
    }
  }, [])

  const handleLoadFromVault = () => {
    setShowVaultPicker(true)
  }

  const handleStart = async () => {
    if (!parseResult || parseResult.valid.length === 0) {
      notify('error', 'Vui lòng nhập ít nhất một dòng tài khoản hợp lệ!')
      return
    }

    setIsRunning(true)
    setJobs(new Map())

    let isAsync = false
    try {
      const res: any = await window.api?.twofactor.start({
        rawText: inputText,
        action: actionMode,
        concurrency,
        headed,
        saveVault
      })
      if (res?.success === false) {
        notify('error', res.error || 'Không thể khởi chạy Đổi 2FA')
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
    await window.api?.twofactor.cancel()
    notify('success', 'Đã gửi lệnh dừng Đổi 2FA, đang kết thúc phiên trình duyệt hiện tại...')
  }

  const jobsList = Array.from(jobs.values())
  const successfulJobs = jobsList.filter((j) => j.status === 'ok')
  const failedJobsCount = jobsList.filter((j) => j.status === 'failed').length
  const missingOldTotpCount =
    parseResult?.valid.filter((v) => !v.totpSecret).length || 0

  const handleCopyNewList = () => {
    if (successfulJobs.length === 0) return
    const lines = successfulJobs.map((j) => {
      const original = parseResult?.valid.find(
        (v) => v.email.toLowerCase() === j.email.toLowerCase()
      )
      const pwd = original?.password || ''
      const secret = j.result?.newTotpSecret || ''
      return actionMode === 'disable' || !secret
        ? `${j.email}|${pwd}`
        : `${j.email}|${pwd}|${secret}`
    })

    navigator.clipboard.writeText(lines.join('\n'))
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleCopySecret = (jobId: string, secret: string) => {
    navigator.clipboard.writeText(secret)
    setCopiedRowId(jobId)
    setTimeout(() => setCopiedRowId(null), 1500)
  }

  const handleDownloadTxt = () => {
    if (successfulJobs.length === 0) return
    const lines = successfulJobs.map((j) => {
      const original = parseResult?.valid.find(
        (v) => v.email.toLowerCase() === j.email.toLowerCase()
      )
      const pwd = original?.password || ''
      const secret = j.result?.newTotpSecret || ''
      const recovery = (j.result?.recoveryCodes || []).join(',')
      const base =
        actionMode === 'disable' || !secret
          ? `${j.email}|${pwd}`
          : `${j.email}|${pwd}|${secret}`
      return `${base}${recovery ? `|${recovery}` : ''}`
    })

    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `2fa_${actionMode}_${Date.now()}.txt`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="flex flex-col lg:h-full space-y-4">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-slate-100">
          Đổi / Quản lý 2FA (TOTP) hàng loạt
        </h2>
        <p className="text-xs text-slate-400">
          Tự động xoay vòng secret 2FA mới, bật 2FA cho tài khoản mới hoặc tắt xác thực 2 bước trên giao diện ChatGPT mới
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 flex-1 min-h-0">
        {/* Left config column */}
        <div className="lg:col-span-1 rounded-xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-3">
          {/* Action mode selector */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-300">Chế độ thao tác (Action Mode)</label>
            <div className="grid grid-cols-3 gap-1.5 p-1 rounded-lg bg-slate-950 border border-slate-800 text-[11px] font-medium text-center">
              <button
                type="button"
                onClick={() => setActionMode('rotate')}
                disabled={isRunning}
                className={`py-1.5 rounded-md transition ${
                  actionMode === 'rotate'
                    ? 'bg-emerald-600 text-white font-semibold shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Đổi 2FA mới
              </button>
              <button
                type="button"
                onClick={() => setActionMode('enable')}
                disabled={isRunning}
                className={`py-1.5 rounded-md transition ${
                  actionMode === 'enable'
                    ? 'bg-emerald-600 text-white font-semibold shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Bật 2FA
              </button>
              <button
                type="button"
                onClick={() => setActionMode('disable')}
                disabled={isRunning}
                className={`py-1.5 rounded-md transition ${
                  actionMode === 'disable'
                    ? 'bg-emerald-600 text-white font-semibold shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Tắt 2FA
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-semibold text-slate-300">
              Danh sách (email|pass{actionMode === 'enable' ? '' : '|old_2fa'})
            </label>
            <div className="flex items-center gap-2">
              {parseResult && (
                <span className="text-[11px] text-emerald-400 font-medium">
                  {parseResult.valid.length} hợp lệ
                </span>
              )}
              <button
                type="button"
                onClick={handleLoadFromVault}
                disabled={isRunning}
                title="Nạp tất cả tài khoản có lưu mật khẩu trong Vault"
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-[11px] font-medium transition disabled:opacity-50"
              >
                <Database className="h-3 w-3 text-emerald-400" />
                <span>Nạp từ Vault</span>
              </button>
            </div>
          </div>

          <textarea
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            disabled={isRunning}
            placeholder="user@example.com|password|old_2fa_secret&#10;user2@example.com|password|old_2fa_secret"
            className="flex-1 w-full p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-600 font-mono resize-none focus:outline-none focus:border-emerald-500 disabled:opacity-50"
          />

          {/* Validation summary badge */}
          {parseResult &&
            (parseResult.invalid.length > 0 ||
              parseResult.duplicates.length > 0 ||
              (actionMode !== 'enable' && missingOldTotpCount > 0)) && (
              <div className="p-2 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-400 space-y-0.5">
                {parseResult.invalid.length > 0 && (
                  <div className="text-rose-400">
                    ⚠️ {parseResult.invalid.length} dòng lỗi định dạng
                  </div>
                )}
                {parseResult.duplicates.length > 0 && (
                  <div className="text-amber-400">
                    ⚠️ {parseResult.duplicates.length} email bị trùng lặp
                  </div>
                )}
                {actionMode !== 'enable' && missingOldTotpCount > 0 && (
                  <div className="text-amber-400">
                    ℹ️ {missingOldTotpCount} tài khoản không kèm mã 2FA cũ (chỉ đăng nhập được nếu chưa bật 2FA)
                  </div>
                )}
              </div>
            )}

          <div className="space-y-2 pt-2 border-t border-slate-800 text-xs text-slate-300">
            <label className="flex items-center justify-between cursor-pointer">
              <span>Mở trình duyệt (Headed)</span>
              <input
                type="checkbox"
                checked={headed}
                onChange={(e) => setHeaded(e.target.checked)}
                disabled={isRunning}
                className="rounded border-slate-700 bg-slate-800 text-emerald-500"
              />
            </label>
            <label className="flex items-center justify-between cursor-pointer">
              <span>Tự động cập nhật 2FA vào Vault</span>
              <input
                type="checkbox"
                checked={saveVault}
                onChange={(e) => setSaveVault(e.target.checked)}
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
          </div>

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
              <span>
                Thực hiện {actionMode === 'rotate' ? 'đổi' : actionMode === 'enable' ? 'bật' : 'tắt'}{' '}
                2FA ({parseResult?.valid.length || 0})
              </span>
            </button>
          )}
        </div>

        {/* Right progress & export column */}
        <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-3 min-h-0">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-3">
              <h3 className="text-xs font-semibold text-slate-300">Bảng kết quả 2FA</h3>
              {jobsList.length > 0 && (
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-emerald-400 font-semibold">
                    Thành công: {successfulJobs.length}
                  </span>
                  {failedJobsCount > 0 && (
                    <>
                      <span className="text-slate-600">|</span>
                      <span className="text-rose-400 font-semibold">
                        Thất bại: {failedJobsCount}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2">
              {jobsList.length > 0 && !isRunning && (
                <button
                  onClick={() => setJobs(new Map())}
                  className="flex items-center gap-1 px-2 py-1 rounded bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-slate-200 text-xs transition"
                  title="Xoá bảng kết quả"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                onClick={handleCopyNewList}
                disabled={successfulJobs.length === 0}
                className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 text-xs transition"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>
                  {copied
                    ? 'Đã copy'
                    : actionMode === 'disable'
                    ? 'Copy email|pass'
                    : 'Copy email|pass|2fa mới'}
                </span>
              </button>
              <button
                onClick={handleDownloadTxt}
                disabled={successfulJobs.length === 0}
                className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 text-xs transition"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Tải TXT</span>
              </button>
            </div>
          </div>

          <div className="flex-1 rounded-lg border border-slate-800 bg-slate-950 overflow-hidden flex flex-col min-h-0">
            {jobsList.length === 0 ? (
              <div className="flex-1 flex items-center justify-center text-xs text-slate-500 p-8 text-center">
                Chưa có tác vụ đổi 2FA nào. Nhập tài khoản (hoặc bấm "Nạp từ Vault") và nhấn "Thực hiện đổi 2FA".
              </div>
            ) : (
              <div className="overflow-auto flex-1">
                <table className="w-full min-w-[780px] table-fixed text-left border-collapse text-xs">
                  <colgroup>
                    <col className="w-[24%]" />
                    <col className="w-[32%]" />
                    <col className="w-[104px]" />
                    <col className="w-[172px]" />
                    <col className="w-[96px]" />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-slate-900 shadow-[0_1px_0_0_rgba(30,41,59,1)]">
                    <tr className="bg-slate-900 text-slate-400 font-medium whitespace-nowrap">
                      <th className="p-2.5">Email</th>
                      <th className="p-2.5">Bước hiện tại / Chi tiết</th>
                      <th className="p-2.5">Trạng thái</th>
                      <th className="p-2.5">Secret Key mới</th>
                      <th className="p-2.5 text-right">Mã dự phòng</th>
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
                          <option value="ok">Hoàn tất</option>
                          <option value="failed">Thất bại</option>
                          <option value="running">Đang xử lý</option>
                          <option value="pending">Chờ</option>
                          <option value="cancelled">Đã huỷ</option>
                        </select>
                      </th>
                      <th className="p-1.5">
                        <select
                          value={colSecret}
                          onChange={(e) => setColSecret(e.target.value)}
                          className="w-full px-1.5 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="all">Tất cả</option>
                          <option value="has">Có secret mới</option>
                          <option value="none">Chưa có</option>
                        </select>
                      </th>
                      <th className="p-1.5" />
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
                        if (colSecret === 'has' && !job.result?.newTotpSecret) return false
                        if (colSecret === 'none' && job.result?.newTotpSecret) return false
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
                              <span>Hoàn tất</span>
                            </span>
                          ) : job.status === 'failed' ? (
                            <span className="inline-flex items-center gap-1 text-rose-400 font-medium">
                              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                              <span>Thất bại</span>
                            </span>
                          ) : job.status === 'running' ? (
                            <span className="inline-flex items-center gap-1 text-sky-400 font-medium">
                              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                              <span>Đang xử lý</span>
                            </span>
                          ) : job.status === 'cancelled' ? (
                            <span className="text-amber-400 font-medium">Đã huỷ</span>
                          ) : (
                            <span className="text-slate-500">Chờ...</span>
                          )}
                        </td>
                        <td className="p-2.5 font-mono text-[11px] text-emerald-400">
                          {job.result?.newTotpSecret ? (
                            <button
                              type="button"
                              onClick={() => handleCopySecret(job.id, job.result.newTotpSecret)}
                              title={`Bấm để sao chép: ${job.result.newTotpSecret}`}
                              className="inline-flex items-center gap-1.5 max-w-full px-2 py-0.5 rounded bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/20 text-emerald-300 transition"
                            >
                              <span className="truncate">{job.result.newTotpSecret}</span>
                              {copiedRowId === job.id ? (
                                <Check className="h-3 w-3 text-emerald-400 shrink-0" />
                              ) : (
                                <Copy className="h-3 w-3 opacity-70 shrink-0" />
                              )}
                            </button>
                          ) : actionMode === 'disable' && job.status === 'ok' ? (
                            <span className="text-slate-400 font-sans">Đã tắt</span>
                          ) : (
                            '-'
                          )}
                        </td>
                        <td className="p-2.5 text-right text-slate-400 text-[11px] whitespace-nowrap">
                          {job.result?.recoveryCodes?.length ? (
                            <button
                              type="button"
                              onClick={() =>
                                handleCopySecret(
                                  `${job.id}:recovery`,
                                  job.result.recoveryCodes.join('\n')
                                )
                              }
                              title={job.result.recoveryCodes.join(', ')}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 transition"
                            >
                              <span>{job.result.recoveryCodes.length} mã</span>
                              {copiedRowId === `${job.id}:recovery` ? (
                                <Check className="h-3 w-3 text-emerald-400" />
                              ) : (
                                <Copy className="h-3 w-3 opacity-70" />
                              )}
                            </button>
                          ) : (
                            '-'
                          )}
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

      <VaultAccountPickerModal
        open={showVaultPicker}
        title="Chọn tài khoản từ Vault để Đổi / Quản lý 2FA"
        onClose={() => setShowVaultPicker(false)}
        onSelectLines={(linesText, count) => {
          setInputText(linesText)
          notify('success', `Đã nạp ${count} tài khoản từ Vault!`)
        }}
      />
    </div>
  )
}
