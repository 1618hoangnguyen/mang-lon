import React, { useState } from 'react'
import { showToast } from '../components/Toast'
import {
  FileUp,
  Upload,
  CheckCircle2,
  AlertCircle,
  Sparkles,
  Layers,
  Database,
  Check,
  X,
  FileCode,
  FileSpreadsheet
} from 'lucide-react'

interface ImportProps {
  onImported?: () => void
}

interface DiscoveredItem {
  email: string
  accountId?: string
  planType?: string
  hasAccessToken: boolean
  hasRefreshToken: boolean
  hasPassword: boolean
  hasTotp: boolean
  rawRecord?: any
  password?: string
  totpSecret?: string
}

export default function ImportPage({ onImported }: ImportProps): JSX.Element {
  const [inputText, setInputText] = useState<string>('')
  const [mode, setMode] = useState<'json' | 'text'>('json')
  const [analyzing, setAnalyzing] = useState<boolean>(false)
  const [importing, setImporting] = useState<boolean>(false)
  const [discovered, setDiscovered] = useState<DiscoveredItem[]>([])
  const [colEmail, setColEmail] = useState<string>('')
  const [colPlan, setColPlan] = useState<string>('all')
  const [colAccess, setColAccess] = useState<string>('all')
  const [colRefresh, setColRefresh] = useState<string>('all')
  const [colCred, setColCred] = useState<string>('all')

  const notify = (type: 'success' | 'error', message: string) => {
    showToast(type, message, 4200)
  }

  const handleAnalyze = async () => {
    const text = inputText.trim()
    if (!text) return

    setAnalyzing(true)
    setDiscovered([])

    try {
      if (mode === 'json' || text.startsWith('{') || text.startsWith('[')) {
        // Parse JSON via formatConverter
        const res = await window.api?.import.parseJson(text)
        if (res?.success && res.records.length > 0) {
          const items: DiscoveredItem[] = res.records.map((r: any) => ({
            email: r.email,
            accountId: r.accountId,
            planType: r.planType || 'free',
            hasAccessToken: Boolean(r.accessToken),
            hasRefreshToken: Boolean(r.refreshToken),
            hasPassword: false,
            hasTotp: false,
            rawRecord: r
          }))
          setDiscovered(items)
          notify('success', `Đã tìm thấy ${items.length} tài khoản/session hợp lệ trong JSON!`)
        } else {
          notify('error', res?.error || 'Không tìm thấy session hoặc token nào trong JSON')
        }
      } else {
        // Parse Text / CSV
        const res = await window.api?.autologin.parse(text)
        if (res && res.valid.length > 0) {
          const items: DiscoveredItem[] = res.valid.map((v) => ({
            email: v.email,
            accountId: undefined,
            planType: 'unknown',
            hasAccessToken: false,
            hasRefreshToken: false,
            hasPassword: Boolean(v.password),
            hasTotp: Boolean(v.totpSecret),
            password: v.password,
            totpSecret: v.totpSecret
          }))
          setDiscovered(items)
          notify('success', `Đã phân tích thành công ${items.length} tài khoản từ danh sách!`)
        } else {
          notify('error', 'Không tìm thấy dòng tài khoản hợp lệ nào (định dạng email|password|totp)')
        }
      }
    } catch (err: any) {
      notify('error', `Lỗi phân tích: ${err?.message || String(err)}`)
    } finally {
      setAnalyzing(false)
    }
  }

  const handleCommit = async () => {
    if (discovered.length === 0) return

    setImporting(true)
    try {
      const recordsToCommit = discovered.map((d) => ({
        email: d.email,
        accessToken: d.rawRecord?.accessToken,
        refreshToken: d.rawRecord?.refreshToken,
        idToken: d.rawRecord?.idToken,
        accountId: d.accountId || d.rawRecord?.accountId,
        planType: d.planType || d.rawRecord?.planType,
        webOnly: d.rawRecord?.webOnly,
        password: d.password,
        totpSecret: d.totpSecret
      }))

      const res = await window.api?.import.commit(recordsToCommit)
      if (res?.success) {
        notify('success', `Đã nạp thành công ${res.imported} tài khoản vào Vault an toàn!`)
        setDiscovered([])
        setInputText('')
        onImported?.()
      } else {
        notify('error', `Nạp thất bại: ${res?.error}`)
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="flex flex-col lg:h-full space-y-4">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-slate-100">Nhập tài khoản (Import)</h2>
        <p className="text-xs text-slate-400">
          Nhập tài khoản từ file JSON của 9router, Cockpit, CPA, session ChatGPT hoặc danh sách văn bản CSV
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 flex-1 lg:overflow-hidden">
        {/* Khung dán dữ liệu */}
        <div className="flex flex-col rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3 lg:overflow-hidden">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 bg-slate-950 p-1 rounded-lg border border-slate-800">
              <button
                onClick={() => setMode('json')}
                className={`flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium transition ${
                  mode === 'json'
                    ? 'bg-emerald-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileCode className="h-3.5 w-3.5" />
                <span>JSON (9router/Cockpit/CPA/Session)</span>
              </button>
              <button
                onClick={() => setMode('text')}
                className={`flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium transition ${
                  mode === 'text'
                    ? 'bg-emerald-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileSpreadsheet className="h-3.5 w-3.5" />
                <span>Text / CSV (email|pass|totp)</span>
              </button>
            </div>

            <button
              onClick={() => setInputText('')}
              className="text-[11px] text-slate-500 hover:text-slate-400"
            >
              Xoá nội dung
            </button>
          </div>

          <textarea
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            placeholder={
              mode === 'json'
                ? 'Dán JSON xuất từ 9router (connections.json), Cockpit tools (tokens), hoặc session ChatGPT...'
                : 'Dán danh sách tài khoản theo định dạng:\nuser1@example.com|Password123|JBSWY3DPEHPK3PXP\nuser2@example.com|Password456'
            }
            className="flex-1 w-full p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-600 font-mono resize-none focus:outline-none focus:border-emerald-500 leading-relaxed"
          />

          <div className="flex justify-between items-center pt-1">
            <span className="text-[11px] text-slate-500">
              {inputText.length > 0 ? `${inputText.length} ký tự` : 'Chưa có nội dung'}
            </span>

            <button
              disabled={analyzing || !inputText.trim()}
              onClick={handleAnalyze}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 text-white text-xs font-semibold transition shadow-sm"
            >
              <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
              <span>{analyzing ? 'Đang phân tích...' : 'Phân tích nội dung'}</span>
            </button>
          </div>
        </div>

        {/* Khung kết quả phân tích & commit vào Vault */}
        <div className="flex flex-col rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3 lg:overflow-hidden">
          <div className="flex items-center justify-between">
            <div className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
              <Database className="h-3.5 w-3.5 text-emerald-400" />
              <span>Kết quả phát hiện ({discovered.length} tài khoản)</span>
            </div>

            {discovered.length > 0 && (
              <button
                disabled={importing}
                onClick={handleCommit}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold transition shadow-sm"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>{importing ? 'Đang nạp...' : `Nạp ${discovered.length} vào Vault`}</span>
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto border border-slate-800/80 rounded-lg bg-slate-950/40">
            {discovered.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-6 text-center space-y-2 text-slate-500">
                <FileUp className="h-8 w-8 text-slate-600" />
                <p className="text-xs">
                  Dán nội dung JSON hoặc Text ở khung bên trái và bấm <strong>"Phân tích nội dung"</strong> để xem trước
                  các tài khoản được phát hiện trước khi nạp vào Vault.
                </p>
              </div>
            ) : (
              <table className="w-full min-w-[540px] table-fixed text-left text-xs border-collapse">
                <colgroup>
                  <col className="w-[40%]" />
                  <col className="w-[72px]" />
                  <col className="w-[96px]" />
                  <col className="w-[96px]" />
                  <col className="w-[96px]" />
                </colgroup>
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/95 text-slate-400 font-medium sticky top-0 z-10 whitespace-nowrap">
                    <th className="py-2 px-3">Email</th>
                    <th className="py-2 px-3">Gói</th>
                    <th className="py-2 px-3">Access Token</th>
                    <th className="py-2 px-3">Refresh Token</th>
                    <th className="py-2 px-3">Credentials</th>
                  </tr>
                  <tr className="bg-slate-950/95 border-b border-slate-800/80 sticky top-[33px] z-10">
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
                        {Array.from(new Set(discovered.map((d) => (d.planType || 'free').toLowerCase())))
                          .sort()
                          .map((p) => (
                            <option key={p} value={p}>
                              {p}
                            </option>
                          ))}
                      </select>
                    </th>
                    <th className="p-1.5">
                      <select
                        value={colAccess}
                        onChange={(e) => setColAccess(e.target.value)}
                        className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả</option>
                        <option value="yes">Có</option>
                        <option value="no">Không</option>
                      </select>
                    </th>
                    <th className="p-1.5">
                      <select
                        value={colRefresh}
                        onChange={(e) => setColRefresh(e.target.value)}
                        className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả</option>
                        <option value="yes">Có</option>
                        <option value="no">Không</option>
                      </select>
                    </th>
                    <th className="p-1.5">
                      <select
                        value={colCred}
                        onChange={(e) => setColCred(e.target.value)}
                        className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả</option>
                        <option value="pass_2fa">Pass+2FA</option>
                        <option value="pass">Có Pass</option>
                        <option value="none">None</option>
                      </select>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {discovered
                    .filter((d) => {
                      if (colEmail.trim() && !d.email.toLowerCase().includes(colEmail.trim().toLowerCase()))
                        return false
                      if (colPlan !== 'all' && (d.planType || 'free').toLowerCase() !== colPlan) return false
                      if (colAccess === 'yes' && !d.hasAccessToken) return false
                      if (colAccess === 'no' && d.hasAccessToken) return false
                      if (colRefresh === 'yes' && !d.hasRefreshToken) return false
                      if (colRefresh === 'no' && d.hasRefreshToken) return false
                      if (colCred === 'pass_2fa' && !(d.hasPassword && d.hasTotp)) return false
                      if (colCred === 'pass' && !d.hasPassword) return false
                      if (colCred === 'none' && d.hasPassword) return false
                      return true
                    })
                    .map((d, idx) => (
                    <tr key={idx} className="hover:bg-slate-800/20">
                      <td className="py-2 px-3 font-mono text-slate-200 truncate" title={d.email}>
                        {d.email}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span className="capitalize px-1.5 py-0.5 rounded text-[10px] bg-slate-800 text-slate-300 border border-slate-700/60">
                          {d.planType || 'free'}
                        </span>
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        {d.hasAccessToken ? (
                          <span className="text-[10px] text-emerald-400 flex items-center gap-1 font-mono">
                            <Check className="h-3 w-3 shrink-0" />
                            <span>Có</span>
                          </span>
                        ) : (
                          <span className="text-[10px] text-slate-500 flex items-center gap-1 font-mono">
                            <X className="h-3 w-3 shrink-0" />
                            <span>Không</span>
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        {d.hasRefreshToken ? (
                          <span className="text-[10px] text-emerald-400 flex items-center gap-1 font-mono">
                            <Check className="h-3 w-3 shrink-0" />
                            <span>Có</span>
                          </span>
                        ) : (
                          <span className="text-[10px] text-slate-500 flex items-center gap-1 font-mono">
                            <X className="h-3 w-3 shrink-0" />
                            <span>Không</span>
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        {d.hasPassword ? (
                          <span className="text-[10px] text-emerald-400 font-mono">
                            Pass {d.hasTotp ? '+ 2FA' : ''}
                          </span>
                        ) : (
                          <span className="text-[10px] text-slate-500">None</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
