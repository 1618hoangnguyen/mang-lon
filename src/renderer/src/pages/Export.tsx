import React, { useState, useEffect } from 'react'
import { Account } from '../../../main/store/models'
import { TargetFormat } from '../../../main/converter/formatConverter'
import { showToast } from '../components/Toast'
import {
  FileDown,
  FolderOpen,
  CheckCircle2,
  AlertCircle,
  Layers,
  Sparkles,
  ExternalLink,
  ShieldCheck,
  Check
} from 'lucide-react'

interface FormatOption {
  id: TargetFormat | 'csv' | 'twoFactor'
  title: string
  desc: string
  filePattern: string
  tag: string
}

const FORMAT_OPTIONS: FormatOption[] = [
  {
    id: 'nineRouter',
    title: '9router',
    desc: 'Export mảng connections cho 9router proxy load-balancer',
    filePattern: 'nineRouter_export_*.json',
    tag: 'Load Balancer'
  },
  {
    id: 'cockpit',
    title: 'Cockpit Tools',
    desc: 'Export định dạng mảng tài khoản kèm plan_type cho Cockpit',
    filePattern: 'cockpit_export_*.json',
    tag: 'Web GUI'
  },
  {
    id: 'cpa',
    title: 'CLIProxyAPI (CPA)',
    desc: 'Tách mỗi tài khoản thành 1 file codex-<email>.json độc lập',
    filePattern: 'codex-*.json',
    tag: 'Proxy API'
  },
  {
    id: 'codexAuthJson',
    title: 'Codex CLI (~/.codex/auth.json)',
    desc: 'Cấu trúc token chuẩn của CLI chính thức từ OpenAI',
    filePattern: 'codexAuthJson_export_*.json',
    tag: 'Official CLI'
  },
  {
    id: 'axonHub',
    title: 'AxonHub',
    desc: 'Export định dạng token kịch bản của AxonHub AI Router',
    filePattern: 'axonHub_export_*.json',
    tag: 'Router'
  },
  {
    id: 'codexManager',
    title: 'Codex Manager',
    desc: 'Export file định dạng quản lý tài khoản Codex Manager',
    filePattern: 'codexManager_export_*.json',
    tag: 'Manager'
  },
  {
    id: 'sub2apiAccount',
    title: 'Sub2API',
    desc: 'Export credentials mảng hỗ trợ Sub2API Gateway',
    filePattern: 'sub2apiAccount_export_*.json',
    tag: 'Gateway'
  },
  {
    id: 'twoFactor',
    title: 'Danh sách 2FA & Credentials',
    desc: 'Export dạng email|password|totpSecret|recoveryCodes tiện lưu trữ',
    filePattern: '2fa_credentials_*.txt',
    tag: 'Security'
  },
  {
    id: 'csv',
    title: 'CSV Tổng hợp',
    desc: 'Bảng dữ liệu Excel/CSV: email, gói, trạng thái token, ngày tạo',
    filePattern: 'accounts_export_*.csv',
    tag: 'Spreadsheet'
  }
]

export default function ExportPage(): JSX.Element {
  const isWebMode = typeof window !== 'undefined' && !(window as any).__electronPreload
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [selectedFormat, setSelectedFormat] = useState<TargetFormat | 'csv' | 'twoFactor'>('nineRouter')
  const [exportMode, setExportMode] = useState<'all' | 'custom'>('all')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [targetDir, setTargetDir] = useState<string>('')
  const [search, setSearch] = useState<string>('')
  const [colEmail, setColEmail] = useState<string>('')
  const [colPlan, setColPlan] = useState<string>('all')
  const [colToken, setColToken] = useState<string>('all')
  const [col2fa, setCol2fa] = useState<string>('all')
  const [isExporting, setIsExporting] = useState<boolean>(false)
  const [result, setResult] = useState<{
    success: boolean
    filesCount?: number
    targetDir?: string
    downloaded?: boolean
    fileName?: string
    error?: string
  } | null>(null)

  useEffect(() => {
    const init = async () => {
      setLoading(true)
      try {
        if (window.api?.accounts) {
          const list = await window.api.accounts.list()
          setAccounts(list)
        }
        if (window.api?.settings) {
          const s = await window.api.settings.get()
          if (s?.defaultExportDir) {
            setTargetDir(s.defaultExportDir)
          }
        }
      } catch (err) {
        console.error('Failed to load export data:', err)
      } finally {
        setLoading(false)
      }
    }
    init()
  }, [])

  const handleSelectDir = async () => {
    try {
      const selected = await window.api?.dialog.selectDirectory()
      if (selected) {
        setTargetDir(selected)
      }
    } catch (err) {
      console.error('Failed to select dir:', err)
    }
  }

  const handleToggleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.checked) {
      setSelectedIds(new Set(accounts.map((a) => a.id)))
    } else {
      setSelectedIds(new Set())
    }
  }

  const handleToggleId = (id: string) => {
    const updated = new Set(selectedIds)
    if (updated.has(id)) {
      updated.delete(id)
    } else {
      updated.add(id)
    }
    setSelectedIds(updated)
  }

  const handleExport = async () => {
    setIsExporting(true)
    setResult(null)
    try {
      const accountIds = exportMode === 'custom' ? Array.from(selectedIds) : undefined
      const res = await window.api?.export.exportAccounts({
        format: selectedFormat,
        accountIds,
        targetDir: targetDir || undefined
      })
      const finalRes = res || { success: false, error: 'Không nhận được kết quả xuất' }
      setResult(finalRes)
      if (finalRes.success) {
        showToast(
          'success',
          finalRes.downloaded
            ? `Đã tải về ${finalRes.fileName || 'file xuất'}${
                finalRes.filesCount && finalRes.filesCount > 1
                  ? ` (gồm ${finalRes.filesCount} file)`
                  : ''
              }`
            : `Đã xuất thành công ${finalRes.filesCount} file vào ${finalRes.targetDir}`,
          5000
        )
      } else {
        showToast('error', `Lỗi xuất file: ${finalRes.error}`, 5000)
      }
    } catch (err: any) {
      const msg = err?.message || String(err)
      setResult({ success: false, error: msg })
      showToast('error', `Lỗi xuất file: ${msg}`, 5000)
    } finally {
      setIsExporting(false)
    }
  }

  const handleOpenFolder = () => {
    if (result?.targetDir) {
      window.api?.app.openPath(result.targetDir)
    }
  }

  const filteredAccounts = accounts.filter((a) => {
    const q = search.trim().toLowerCase()
    const qe = colEmail.trim().toLowerCase()
    if (q && !a.email.toLowerCase().includes(q)) return false
    if (qe && !a.email.toLowerCase().includes(qe)) return false
    if (colPlan !== 'all' && (a.planType || 'free').toLowerCase() !== colPlan) return false
    if (colToken === 'has' && !a.tokens?.accessToken) return false
    if (colToken === 'none' && a.tokens?.accessToken) return false
    if (col2fa !== 'all' && a.twoFactorStatus !== col2fa) return false
    return true
  })

  return (
    <div className="flex flex-col lg:h-full space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-bold tracking-tight text-slate-100">Xuất tài khoản (Export)</h2>
          <p className="text-xs text-slate-400">
            Chuyển đổi và xuất kho tài khoản sang 7 định dạng session, file CSV hoặc danh sách 2FA credentials
          </p>
        </div>
        {!isWebMode && result?.success && result.targetDir && (
          <button
            onClick={handleOpenFolder}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 text-xs font-medium transition shrink-0"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span>Mở thư mục vừa xuất</span>
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 flex-1 lg:overflow-hidden">
        {/* Cột 1: Chọn định dạng */}
        <div className="flex flex-col rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3 overflow-y-auto">
          <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-emerald-400" />
            <span>1. Chọn định dạng xuất file</span>
          </label>

          <div className="space-y-2">
            {FORMAT_OPTIONS.map((opt) => (
              <div
                key={opt.id}
                onClick={() => setSelectedFormat(opt.id)}
                className={`p-3 rounded-lg border text-xs cursor-pointer transition flex flex-col gap-1 ${
                  selectedFormat === opt.id
                    ? 'bg-emerald-500/10 border-emerald-500/50 text-slate-100 shadow-sm'
                    : 'bg-slate-950/40 border-slate-800/70 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-200">{opt.title}</span>
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-400 border border-slate-700/50">
                    {opt.tag}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">{opt.desc}</p>
                <span className="text-[10px] font-mono text-emerald-400/80 mt-0.5">{opt.filePattern}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Cột 2 & 3: Danh sách tài khoản & Cấu hình xuất */}
        <div className="lg:col-span-2 flex flex-col space-y-4 lg:overflow-hidden">
          {/* Tuỳ chọn thư mục & số lượng */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
            <div className="text-xs font-semibold text-slate-300">
              {isWebMode ? '2. Chọn phạm vi xuất (Tải trực tiếp về máy)' : '2. Cấu hình thư mục lưu file'}
            </div>

            {isWebMode ? (
              <p className="text-[11px] text-slate-400">
                File xuất sẽ được tải trực tiếp xuống trình duyệt trên máy của bạn (định dạng nhiều file như CLIProxyAPI sẽ tự động nén thành 1 file <span className="font-mono text-emerald-400/90">.zip</span>).
              </p>
            ) : (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={targetDir}
                  onChange={(e) => setTargetDir(e.target.value)}
                  placeholder="Thư mục xuất (mặc định: ./out)"
                  className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
                />
                <button
                  onClick={handleSelectDir}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 font-medium transition"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
                  <span>Chọn thư mục</span>
                </button>
              </div>
            )}

            <div className="flex items-center gap-4 pt-1 text-xs">
              <label className="flex items-center gap-1.5 cursor-pointer text-slate-300 font-medium">
                <input
                  type="radio"
                  name="exportMode"
                  checked={exportMode === 'all'}
                  onChange={() => setExportMode('all')}
                  className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900"
                />
                <span>Xuất toàn bộ kho ({accounts.length} tài khoản)</span>
              </label>

              <label className="flex items-center gap-1.5 cursor-pointer text-slate-300 font-medium">
                <input
                  type="radio"
                  name="exportMode"
                  checked={exportMode === 'custom'}
                  onChange={() => setExportMode('custom')}
                  className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900"
                />
                <span>Chọn tài khoản thủ công ({selectedIds.size} đã chọn)</span>
              </label>
            </div>
          </div>

          {/* Bảng chọn tài khoản nếu chọn custom */}
          <div className="flex-1 flex flex-col rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3 lg:overflow-hidden">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-slate-300">
                3. Danh sách tài khoản trong Vault ({accounts.length})
              </div>
              {exportMode === 'custom' && (
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Lọc email..."
                  className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500 w-44"
                />
              )}
            </div>

            <div className="flex-1 overflow-y-auto border border-slate-800/80 rounded-lg bg-slate-950/40">
              {accounts.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  Chưa có tài khoản nào trong Vault. Vui lòng thêm hoặc auto-login trước.
                </div>
              ) : (
                <table className="w-full min-w-[520px] table-fixed text-left text-xs border-collapse">
                  <colgroup>
                    {exportMode === 'custom' && <col className="w-10" />}
                    <col className="w-[48%]" />
                    <col className="w-[76px]" />
                    <col className="w-[126px]" />
                    <col className="w-[90px]" />
                  </colgroup>
                  <thead>
                    <tr className="border-b border-slate-800 bg-slate-900/95 text-slate-400 font-medium sticky top-0 z-10 whitespace-nowrap">
                      {exportMode === 'custom' && (
                        <th className="py-2 px-3 w-10 text-center">
                          <input
                            type="checkbox"
                            checked={selectedIds.size === filteredAccounts.length && filteredAccounts.length > 0}
                            onChange={handleToggleSelectAll}
                            className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900"
                          />
                        </th>
                      )}
                      <th className="py-2 px-3">Email</th>
                      <th className="py-2 px-3">Gói</th>
                      <th className="py-2 px-3">OAuth Token</th>
                      <th className="py-2 px-3">2FA</th>
                    </tr>
                    <tr className="bg-slate-950/95 border-b border-slate-800/80 sticky top-[33px] z-10">
                      {exportMode === 'custom' && <th className="p-1.5" />}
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
                          className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="all">Tất cả</option>
                          {Array.from(new Set(accounts.map((a) => (a.planType || 'free').toLowerCase())))
                            .sort()
                            .map((p) => (
                              <option key={p} value={p}>
                                {p.toUpperCase()}
                              </option>
                            ))}
                        </select>
                      </th>
                      <th className="p-1.5">
                        <select
                          value={colToken}
                          onChange={(e) => setColToken(e.target.value)}
                          className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="all">Tất cả</option>
                          <option value="has">Có Token</option>
                          <option value="none">Chưa có</option>
                        </select>
                      </th>
                      <th className="p-1.5">
                        <select
                          value={col2fa}
                          onChange={(e) => setCol2fa(e.target.value)}
                          className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="all">Tất cả</option>
                          <option value="enabled">enabled</option>
                          <option value="disabled">disabled</option>
                          <option value="unknown">unknown</option>
                        </select>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {filteredAccounts.map((acc) => (
                      <tr
                        key={acc.id}
                        onClick={() => exportMode === 'custom' && handleToggleId(acc.id)}
                        className={`hover:bg-slate-800/30 transition ${
                          exportMode === 'custom' ? 'cursor-pointer' : ''
                        } ${selectedIds.has(acc.id) && exportMode === 'custom' ? 'bg-emerald-500/5' : ''}`}
                      >
                        {exportMode === 'custom' && (
                          <td className="py-2 px-3 text-center" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={selectedIds.has(acc.id)}
                              onChange={() => handleToggleId(acc.id)}
                              className="rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900"
                            />
                          </td>
                        )}
                        <td className="py-2 px-3 font-mono text-slate-200 truncate" title={acc.email}>
                          {acc.email}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span className="capitalize px-1.5 py-0.5 rounded text-[10px] bg-slate-800 text-slate-300 border border-slate-700/60">
                            {acc.planType || 'free'}
                          </span>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          {acc.tokens?.accessToken ? (
                            <span className="text-[10px] text-emerald-400 flex items-center gap-1 font-mono">
                              <Check className="h-3 w-3 shrink-0" />
                              <span>Có Access Token</span>
                            </span>
                          ) : (
                            <span className="text-[10px] text-slate-500">Chưa có token</span>
                          )}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${
                              acc.twoFactorStatus === 'enabled'
                                ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                                : 'bg-slate-800/60 text-slate-400'
                            }`}
                          >
                            {acc.twoFactorStatus}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            {/* Nút hành động Xuất */}
            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-slate-400">
                {exportMode === 'all'
                  ? `Sẽ xuất tất cả ${accounts.length} tài khoản.`
                  : `Đã chọn ${selectedIds.size}/${accounts.length} tài khoản để xuất.`}
              </span>

              <button
                disabled={isExporting || (exportMode === 'custom' && selectedIds.size === 0) || accounts.length === 0}
                onClick={handleExport}
                className="flex items-center gap-1.5 px-5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold transition shadow-sm"
              >
                <FileDown className="h-4 w-4" />
                <span>
                  {isExporting
                    ? isWebMode
                      ? 'Đang tạo file tải về...'
                      : 'Đang xuất dữ liệu...'
                    : isWebMode
                    ? 'Tải file về máy'
                    : 'Tiến hành xuất file'}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
