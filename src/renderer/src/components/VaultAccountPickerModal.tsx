import React, { useState, useEffect, useMemo } from 'react'
import { Account } from '../../../main/store/models'
import {
  Search,
  Database,
  ShieldCheck,
  Shield,
  ShieldAlert,
  CheckCircle2,
  AlertCircle
} from 'lucide-react'

interface VaultAccountPickerModalProps {
  open: boolean
  title?: string
  onClose: () => void
  onSelectLines: (linesText: string, count: number) => void
}

export default function VaultAccountPickerModal({
  open,
  title = 'Chọn tài khoản nạp từ Vault',
  onClose,
  onSelectLines
}: VaultAccountPickerModalProps): JSX.Element | null {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loading, setLoading] = useState<boolean>(false)
  const [search, setSearch] = useState<string>('')
  const [filterMode, setFilterMode] = useState<'all' | '2fa' | 'no_2fa'>('all')
  const [colEmail, setColEmail] = useState<string>('')
  const [colPlan, setColPlan] = useState<string>('all')
  const [colStatus, setColStatus] = useState<string>('all')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!open) return
    setLoading(true)
    setSelectedIds(new Set())
    setSearch('')
    setFilterMode('all')
    setColEmail('')
    setColPlan('all')
    setColStatus('all')

    window.api?.accounts
      .list()
      .then((list) => {
        const eligible = (list || []).filter((a) => Boolean(a.credential?.password))
        setAccounts(eligible)
      })
      .catch(() => {
        setAccounts([])
      })
      .finally(() => {
        setLoading(false)
      })
  }, [open])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const qe = colEmail.trim().toLowerCase()
    return accounts.filter((a) => {
      const matchQuery =
        !q ||
        a.email.toLowerCase().includes(q) ||
        (a.planType || '').toLowerCase().includes(q)
      if (!matchQuery) return false
      if (qe && !a.email.toLowerCase().includes(qe)) return false
      if (colPlan !== 'all' && (a.planType || 'free').toLowerCase() !== colPlan) return false
      if (colStatus !== 'all' && a.status !== colStatus) return false
      if (filterMode === '2fa') return a.twoFactorStatus === 'enabled' || Boolean(a.credential?.totpSecret)
      if (filterMode === 'no_2fa') return a.twoFactorStatus !== 'enabled' && !a.credential?.totpSecret
      return true
    })
  }, [accounts, search, filterMode, colEmail, colPlan, colStatus])

  if (!open) return null

  const formatAccountsToLines = (list: Account[]): string => {
    return list
      .map((a) => {
        const base = `${a.email}|${a.credential?.password || ''}`
        return a.credential?.totpSecret ? `${base}|${a.credential.totpSecret}` : base
      })
      .join('\n')
  }

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllFiltered = () => {
    const allFilteredSelected =
      filtered.length > 0 && filtered.every((a) => selectedIds.has(a.id))
    const next = new Set(selectedIds)
    if (allFilteredSelected) {
      for (const a of filtered) next.delete(a.id)
    } else {
      for (const a of filtered) next.add(a.id)
    }
    setSelectedIds(next)
  }

  const handleLoadSelected = () => {
    const chosen = accounts.filter((a) => selectedIds.has(a.id))
    if (chosen.length === 0) return
    onSelectLines(formatAccountsToLines(chosen), chosen.length)
    onClose()
  }

  const handleLoadAll = () => {
    if (filtered.length === 0) return
    onSelectLines(formatAccountsToLines(filtered), filtered.length)
    onClose()
  }

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((a) => selectedIds.has(a.id))

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-2xl flex flex-col max-h-[85vh] space-y-3.5">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 pb-3 shrink-0">
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-emerald-400 shrink-0" />
            <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
            <span className="text-xs text-slate-400">
              ({accounts.length} tài khoản có lưu mật khẩu)
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 text-sm px-1"
          >
            ✕
          </button>
        </div>

        {/* Search & Filter Bar */}
        <div className="flex items-center gap-2.5 flex-wrap shrink-0">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm theo email, tên miền (@domain), gói..."
              className="w-full pl-9 pr-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 rounded-lg p-1 text-xs shrink-0">
            {(
              [
                { id: 'all', label: `Tất cả (${accounts.length})` },
                {
                  id: '2fa',
                  label: `Có 2FA (${
                    accounts.filter(
                      (a) => a.twoFactorStatus === 'enabled' || Boolean(a.credential?.totpSecret)
                    ).length
                  })`
                },
                {
                  id: 'no_2fa',
                  label: `Chưa 2FA (${
                    accounts.filter(
                      (a) => a.twoFactorStatus !== 'enabled' && !a.credential?.totpSecret
                    ).length
                  })`
                }
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilterMode(f.id)}
                className={`px-2.5 py-1 rounded-md font-medium transition whitespace-nowrap ${
                  filterMode === f.id
                    ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {/* Table */}
        <div className="flex-1 min-h-0 rounded-xl border border-slate-800 bg-slate-950 overflow-hidden flex flex-col">
          {loading ? (
            <div className="flex-1 flex items-center justify-center py-12 text-xs text-slate-400">
              Đang tải danh sách tài khoản từ Vault...
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-12 text-xs text-slate-500 text-center px-4">
              Không tìm thấy tài khoản nào có lưu mật khẩu phù hợp bộ lọc.
            </div>
          ) : (
            <div className="overflow-auto flex-1">
              <table className="w-full min-w-[520px] table-fixed text-left border-collapse text-xs">
                <colgroup>
                  <col className="w-10" />
                  <col className="w-[46%]" />
                  <col className="w-[76px]" />
                  <col className="w-[104px]" />
                  <col className="w-[88px]" />
                </colgroup>
                <thead className="sticky top-0 z-10 bg-slate-900 shadow-[0_1px_0_0_rgba(30,41,59,1)]">
                  <tr className="bg-slate-900 text-slate-400 font-medium whitespace-nowrap">
                    <th className="p-2.5 text-center">
                      <input
                        type="checkbox"
                        checked={allFilteredSelected}
                        onChange={toggleAllFiltered}
                        className="rounded border-slate-700 bg-slate-800 text-emerald-500 focus:ring-0"
                      />
                    </th>
                    <th className="p-2.5">Email</th>
                    <th className="p-2.5">Gói</th>
                    <th className="p-2.5">2FA</th>
                    <th className="p-2.5 text-right">Trạng thái</th>
                  </tr>
                  <tr className="bg-slate-950/95 border-t border-slate-800/80">
                    <th className="p-1.5" />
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
                        value={filterMode}
                        onChange={(e) => setFilterMode(e.target.value as 'all' | '2fa' | 'no_2fa')}
                        className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả</option>
                        <option value="2fa">Có 2FA</option>
                        <option value="no_2fa">Chưa 2FA</option>
                      </select>
                    </th>
                    <th className="p-1.5">
                      <select
                        value={colStatus}
                        onChange={(e) => setColStatus(e.target.value)}
                        className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                      >
                        <option value="all">Tất cả</option>
                        <option value="ok">ok</option>
                        <option value="expired">expired</option>
                        <option value="failed">failed</option>
                      </select>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 text-slate-300">
                  {filtered.map((acc) => {
                    const checked = selectedIds.has(acc.id)
                    const has2fa =
                      acc.twoFactorStatus === 'enabled' || Boolean(acc.credential?.totpSecret)
                    return (
                      <tr
                        key={acc.id}
                        onClick={() => toggleOne(acc.id)}
                        className={`cursor-pointer transition ${
                          checked ? 'bg-emerald-500/10' : 'hover:bg-slate-900/60'
                        }`}
                      >
                        <td
                          className="p-2.5 text-center whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleOne(acc.id)}
                            className="rounded border-slate-700 bg-slate-800 text-emerald-500 focus:ring-0"
                          />
                        </td>
                        <td className="p-2.5 font-mono text-slate-200 truncate" title={acc.email}>
                          {acc.email}
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-slate-800 text-slate-300 border border-slate-700 uppercase">
                            {acc.planType || 'free'}
                          </span>
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          {has2fa ? (
                            <span className="inline-flex items-center gap-1 text-emerald-400">
                              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                              <span>Đã có 2FA</span>
                            </span>
                          ) : acc.twoFactorStatus === 'disabled' ? (
                            <span className="inline-flex items-center gap-1 text-slate-400">
                              <Shield className="h-3.5 w-3.5 shrink-0" />
                              <span>Chưa bật</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-400">
                              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                              <span>Chưa rõ</span>
                            </span>
                          )}
                        </td>
                        <td className="p-2.5 text-right whitespace-nowrap">
                          {acc.status === 'ok' ? (
                            <span className="inline-flex items-center gap-1 text-emerald-400 text-[11px]">
                              <CheckCircle2 className="h-3 w-3 shrink-0" />
                              <span>OK</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-400 text-[11px]">
                              <AlertCircle className="h-3 w-3 shrink-0" />
                              <span>{acc.status}</span>
                            </span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Footer Buttons */}
        <div className="flex items-center justify-between flex-wrap gap-2 pt-2 border-t border-slate-800 shrink-0">
          <div className="text-xs text-slate-400">
            Đã chọn:{' '}
            <span className="font-semibold text-emerald-400">{selectedIds.size}</span> /{' '}
            {filtered.length} tài khoản hiển thị
          </div>

          <div className="flex items-center flex-wrap justify-end gap-2 ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition whitespace-nowrap"
            >
              Đóng
            </button>

            <button
              type="button"
              onClick={handleLoadAll}
              disabled={filtered.length === 0}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-emerald-300 border border-emerald-500/30 text-xs font-semibold transition whitespace-nowrap"
            >
              Nạp tất cả ({filtered.length})
            </button>

            <button
              type="button"
              onClick={handleLoadSelected}
              disabled={selectedIds.size === 0}
              className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold shadow-sm transition whitespace-nowrap"
            >
              Nạp đã chọn ({selectedIds.size})
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
