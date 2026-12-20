import React, { useState, useEffect, useMemo } from 'react'
import { Account } from '../../../main/store/models'
import { showToast } from '../components/Toast'
import {
  Search,
  Plus,
  Trash2,
  RefreshCw,
  LogIn,
  RotateCw,
  KeyRound,
  Shield,
  ShieldAlert,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  Terminal,
  ExternalLink,
  Check,
  Sparkles,
  Eye,
  EyeOff,
  Copy,
  Save,
  Clock,
  Mail,
  Activity,
  Zap,
  Square,
  ArrowUpDown,
  X
} from 'lucide-react'

interface AccountsProps {
  onRefreshCount?: () => void
  onSendToTwoFactor?: (linesText: string) => void
  onSendToEmailChange?: (linesText: string) => void
}

export default function AccountsPage({
  onRefreshCount,
  onSendToTwoFactor,
  onSendToEmailChange
}: AccountsProps): JSX.Element {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [search, setSearch] = useState<string>('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'ok' | 'expired' | '2fa'>('all')
  // Bộ lọc & sắp xếp theo từng cột
  const [colEmail, setColEmail] = useState<string>('')
  const [colPlan, setColPlan] = useState<string>('all')
  const [colQuota, setColQuota] = useState<string>('all')
  const [col2fa, setCol2fa] = useState<string>('all')
  const [colToken, setColToken] = useState<string>('all')
  const [colStatus, setColStatus] = useState<string>('all')
  const [sortBy, setSortBy] = useState<'default' | 'email' | 'plan' | 'quota' | 'status'>('default')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false)
  const [currentCodexEmail, setCurrentCodexEmail] = useState<string | null>(null)
  const [isRefreshingBatch, setIsRefreshingBatch] = useState<boolean>(false)
  const [isCheckingQuota, setIsCheckingQuota] = useState<boolean>(false)
  const [isCheckingOffer, setIsCheckingOffer] = useState<boolean>(false)
  const [isAutoSwitching, setIsAutoSwitching] = useState<boolean>(false)
  const [reloggingInIds, setReloggingInIds] = useState<Set<string>>(new Set())
  const [isReloggingBatch, setIsReloggingBatch] = useState<boolean>(false)
  const [reloginSteps, setReloginSteps] = useState<Record<string, string>>({})
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false)

  // Modal thêm tài khoản (hỗ trợ thêm lẻ hoặc nhập hàng loạt email|pass|totp)
  const [showAddModal, setShowAddModal] = useState<boolean>(false)
  const [addMode, setAddMode] = useState<'single' | 'bulk'>('single')
  const [newEmail, setNewEmail] = useState<string>('')
  const [newPassword, setNewPassword] = useState<string>('')
  const [newTotp, setNewTotp] = useState<string>('')
  const [newPlan, setNewPlan] = useState<string>('free')
  const [bulkAddText, setBulkAddText] = useState<string>('')
  const [isAddingBulk, setIsAddingBulk] = useState<boolean>(false)

  // Modal Chi tiết & Sửa credentials
  const [selectedAccDetails, setSelectedAccDetails] = useState<Account | null>(null)
  const [showPassword, setShowPassword] = useState<boolean>(false)
  const [showSecret, setShowSecret] = useState<boolean>(false)
  const [liveOtp, setLiveOtp] = useState<string>('')
  const [otpTimeLeft, setOtpTimeLeft] = useState<number>(30)
  const [editPassword, setEditPassword] = useState<string>('')
  const [editTotp, setEditTotp] = useState<string>('')
  const [isEditingCreds, setIsEditingCreds] = useState<boolean>(false)
  const [copiedField, setCopiedField] = useState<string | null>(null)

  const isWebMode = typeof window !== 'undefined' && !(window as any).__electronPreload
  const notify = (type: 'success' | 'error', message: string) => {
    showToast(type, message, 4000)
  }

  useEffect(() => {
    if (!selectedAccDetails?.credential?.totpSecret) {
      setLiveOtp('')
      return
    }

    const secret = selectedAccDetails.credential.totpSecret

    const updateOtp = async () => {
      try {
        const res = await window.api?.totp.generate(secret)
        if (res?.success && res.code) {
          setLiveOtp(res.code)
          setOtpTimeLeft(res.timeRemaining ?? 30)
        }
      } catch (err) {
        console.error('Failed to generate live OTP:', err)
      }
    }

    updateOtp()
    const interval = setInterval(updateOtp, 1000)
    return () => clearInterval(interval)
  }, [selectedAccDetails])

  const fetchAccounts = async () => {
    setLoading(true)
    try {
      if (window.api?.accounts) {
        const list = await window.api.accounts.list()
        setAccounts(list)
        onRefreshCount?.()
      }
      if (window.api?.codex) {
        const email = await window.api.codex.getCurrentEmail()
        setCurrentCodexEmail(email)
      }
    } catch (err) {
      console.error('Failed to fetch accounts:', err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchAccounts()

    window.api?.jobs?.status?.().then((st) => {
      if (st?.activeTask === 'relogin') setIsReloggingBatch(true)
    }).catch(() => {})

    const onSwitched = (_event: any, data: any) => {
      if (data?.email) setCurrentCodexEmail(data.email)
    }
    const onReloginProgress = (_event: any, data: { id?: string; email?: string; step?: string }) => {
      if (data?.email && data?.step) {
        setReloginSteps((prev) => ({ ...prev, [data.email!.toLowerCase()]: data.step! }))
      }
    }
    const onBatchProgress = (_event: any, data: { email?: string; step?: string }) => {
      if (data?.email && data?.step) {
        setReloginSteps((prev) => ({ ...prev, [data.email!.toLowerCase()]: data.step! }))
      }
    }
    const onReloginBatchDone = (
      _event: any,
      info?: { success?: boolean; successCount?: number; failCount?: number; error?: string }
    ) => {
      setIsReloggingBatch(false)
      if (info?.success) {
        notify(
          (info.failCount || 0) === 0 ? 'success' : 'error',
          `Đã chạy xong: ${info.successCount || 0} thành công, ${info.failCount || 0} thất bại.`
        )
      } else if (info?.error) {
        notify('error', `Đăng nhập lại kết thúc có lỗi: ${info.error}`)
      }
      fetchAccounts()
    }

    const u1 = window.api?.on('codex:switched', onSwitched)
    const u2 = window.api?.on('accounts:reloginProgress', onReloginProgress)
    const u3 = window.api?.on('autologin:progress', onBatchProgress)
    const u4 = window.api?.on('accounts:reloginBatchDone', onReloginBatchDone)
    return () => {
      if (typeof u1 === 'function') u1()
      if (typeof u2 === 'function') u2()
      if (typeof u3 === 'function') u3()
      if (typeof u4 === 'function') u4()
    }
  }, [])

  const handleCheckQuota = async (ids?: string[]) => {
    setIsCheckingQuota(true)
    try {
      const res = await window.api?.quota.checkBatch(ids)
      if (res?.success) {
        setAccounts(res.accounts)
        notify(
          'success',
          `Đã check quota: ${res.checked} thành công${res.failed > 0 ? `, ${res.failed} lỗi/hết hạn` : ''}.`
        )
      } else {
        notify('error', res?.error || 'Không thể kiểm tra quota')
      }
    } catch (err: any) {
      notify('error', `Lỗi check quota: ${err?.message || String(err)}`)
    } finally {
      setIsCheckingQuota(false)
    }
  }

  const handleAutoSwitchCodex = async () => {
    setIsAutoSwitching(true)
    try {
      const res = await window.api?.quota.autoSwitchCodex(95)
      if (res?.success) {
        if (res.toEmail) setCurrentCodexEmail(res.toEmail)
        await fetchAccounts()
        notify('success', res.message)
      } else {
        notify('error', res?.message || 'Không thể tự động chuyển nick Codex')
      }
    } catch (err: any) {
      notify('error', `Lỗi Auto-Switch: ${err?.message || String(err)}`)
    } finally {
      setIsAutoSwitching(false)
    }
  }

  const handleCheckOffer = async (ids?: string[]) => {
    setIsCheckingOffer(true)
    try {
      const res = await window.api?.offer?.checkBatch(ids)
      if (res?.success) {
        setAccounts(res.accounts)
        notify(
          'success',
          `Đã kiểm tra offer: ${res.checked} thành công${res.failed > 0 ? `, ${res.failed} lỗi` : ''}.`
        )
      } else {
        notify('error', res?.error || 'Không thể kiểm tra offer')
      }
    } catch (err: any) {
      notify('error', `Lỗi kiểm tra offer: ${err?.message || String(err)}`)
    } finally {
      setIsCheckingOffer(false)
    }
  }

  const handleManualOAuthLogin = async () => {
    setIsLoggingIn(true)
    notify('success', 'Đang mở trình duyệt hệ thống để đăng nhập ChatGPT...')
    try {
      const res = await window.api?.oauth.startManualLogin()
      if (res?.success && res.account) {
        notify('success', `Đăng nhập thành công tài khoản: ${res.account.email}!`)
        await fetchAccounts()
      } else {
        notify('error', `Đăng nhập thất bại: ${res?.error || 'Lỗi không xác định'}`)
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    } finally {
      setIsLoggingIn(false)
    }
  }

  const handleUseForCodex = async (account: Account) => {
    try {
      const res = await window.api?.accounts.useForCodex(account.id)
      if (res?.success) {
        setCurrentCodexEmail(account.email)
        notify(
          'success',
          `Đã chuyển tài khoản ${account.email} vào ~/.codex/auth.json! ${
            res.backupPath ? '(Đã sao lưu file cũ)' : ''
          }`
        )
      } else {
        notify('error', `Không thể cập nhật Codex: ${res?.error}`)
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    }
  }

  const handleRefreshToken = async (account: Account) => {
    try {
      notify('success', `Đang làm mới token cho ${account.email}...`)
      const res = await window.api?.accounts.refreshToken(account.id)
      if (res?.success) {
        notify('success', `Làm mới token thành công cho ${account.email}!`)
        await fetchAccounts()
      } else {
        notify('error', `Làm mới token thất bại: ${res?.error}`)
        await fetchAccounts()
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    }
  }

  const handleRefreshSelected = async () => {
    if (selectedIds.size === 0 || isRefreshingBatch) return
    setIsRefreshingBatch(true)
    notify('success', `Đang làm mới token cho ${selectedIds.size} tài khoản đã chọn...`)
    let successCount = 0
    let failCount = 0

    try {
      for (const id of Array.from(selectedIds)) {
        const acc = accounts.find((a) => a.id === id)
        if (!acc?.tokens?.refreshToken) continue
        const res = await window.api?.accounts.refreshToken(id)
        if (res?.success) successCount++
        else failCount++
      }
      notify(
        failCount === 0 ? 'success' : 'error',
        `Đã làm mới xong: ${successCount} thành công, ${failCount} thất bại.`
      )
      await fetchAccounts()
    } catch (err: any) {
      notify('error', `Lỗi khi làm mới: ${err?.message || String(err)}`)
    } finally {
      setIsRefreshingBatch(false)
    }
  }

  const handleRelogin = async (account: Account) => {
    if (!account.credential?.password) {
      notify('error', `Tài khoản ${account.email} chưa lưu mật khẩu trong Vault. Vui lòng bấm "Pass/2FA" để nhập mật khẩu trước.`)
      return
    }

    setReloggingInIds((prev) => new Set(prev).add(account.id))
    notify('success', `Đang tự động đăng nhập lại ${account.email} bằng mật khẩu & 2FA đã lưu...`)
    try {
      const res = await window.api?.accounts.relogin(account.id)
      if (res?.success) {
        notify('success', `Đăng nhập lại thành công cho ${account.email}! Đã cập nhật token mới.`)
        await fetchAccounts()
      } else {
        notify('error', `Đăng nhập lại thất bại cho ${account.email}: ${res?.error || 'Lỗi không xác định'}`)
        await fetchAccounts()
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    } finally {
      setReloggingInIds((prev) => {
        const next = new Set(prev)
        next.delete(account.id)
        return next
      })
    }
  }

  const handleCancelReloginBatch = async () => {
    await window.api?.autologin.cancel()
    notify('success', 'Đã gửi lệnh dừng đăng nhập hàng loạt, đang kết thúc phiên hiện tại...')
  }

  const handleReloginSelected = async () => {
    if (selectedIds.size === 0 || isReloggingBatch) return
    const selectedAccountsWithCreds = accounts.filter(
      (a) => selectedIds.has(a.id) && Boolean(a.credential?.password)
    )
    if (selectedAccountsWithCreds.length === 0) {
      notify('error', 'Không có tài khoản nào được chọn có lưu mật khẩu trong Vault.')
      return
    }

    setIsReloggingBatch(true)
    notify('success', `Bắt đầu tự động đăng nhập lại cho ${selectedAccountsWithCreds.length} tài khoản...`)
    let isAsync = false
    try {
      const res = await window.api?.accounts.reloginBatch({
        accountIds: selectedAccountsWithCreds.map((a) => a.id)
      })
      if (res?.success && res.async) {
        isAsync = true
      } else if (res?.success) {
        notify(
          res.failCount === 0 ? 'success' : 'error',
          `Đã chạy xong: ${res.successCount} thành công, ${res.failCount} thất bại.`
        )
        await fetchAccounts()
      } else {
        notify('error', `Lỗi: ${res?.error}`)
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    } finally {
      if (!isAsync) {
        setIsReloggingBatch(false)
      }
    }
  }

  const handleReloginAllExpired = async () => {
    const expiredWithCreds = accounts.filter(
      (a) => (a.status === 'expired' || !a.tokens?.accessToken) && Boolean(a.credential?.password)
    )
    if (expiredWithCreds.length === 0) return

    setIsReloggingBatch(true)
    notify('success', `Đang tự động đăng nhập lại ${expiredWithCreds.length} tài khoản hết hạn...`)
    let isAsync = false
    try {
      const res = await window.api?.accounts.reloginBatch({
        accountIds: expiredWithCreds.map((a) => a.id)
      })
      if (res?.success && res.async) {
        isAsync = true
      } else if (res?.success) {
        notify(
          res.failCount === 0 ? 'success' : 'error',
          `Đã khôi phục xong: ${res.successCount} thành công, ${res.failCount} thất bại.`
        )
        await fetchAccounts()
      } else {
        notify('error', `Lỗi: ${res?.error}`)
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    } finally {
      if (!isAsync) {
        setIsReloggingBatch(false)
      }
    }
  }

  const handleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.checked) {
      setSelectedIds(new Set(filteredAccounts.map((a) => a.id)))
    } else {
      setSelectedIds(new Set())
    }
  }

  const handleSelectOne = (id: string) => {
    const updated = new Set(selectedIds)
    if (updated.has(id)) {
      updated.delete(id)
    } else {
      updated.add(id)
    }
    setSelectedIds(updated)
  }

  const handleDeleteSelected = async () => {
    if (selectedIds.size === 0) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      setTimeout(() => setConfirmDelete(false), 3500)
      return
    }
    setConfirmDelete(false)
    const count = selectedIds.size
    for (const id of Array.from(selectedIds)) {
      await window.api?.accounts.delete(id)
    }
    setSelectedIds(new Set())
    notify('success', `Đã xoá ${count} tài khoản khỏi Vault.`)
    await fetchAccounts()
  }

  const handleSendSelectedToTwoFactor = () => {
    const selectedWithCreds = accounts.filter(
      (a) => selectedIds.has(a.id) && Boolean(a.credential?.password)
    )
    if (selectedWithCreds.length === 0) {
      notify('error', 'Các tài khoản đã chọn chưa có mật khẩu trong Vault để đổi 2FA.')
      return
    }
    const lines = selectedWithCreds.map((a) => {
      const base = `${a.email}|${a.credential?.password || ''}`
      return a.credential?.totpSecret ? `${base}|${a.credential.totpSecret}` : base
    })
    onSendToTwoFactor?.(lines.join('\n'))
  }

  const handleSendSelectedToEmailChange = () => {
    const selectedWithCreds = accounts.filter(
      (a) => selectedIds.has(a.id) && Boolean(a.credential?.password)
    )
    if (selectedWithCreds.length === 0) {
      notify('error', 'Các tài khoản đã chọn chưa có mật khẩu trong Vault để đổi Email.')
      return
    }
    const lines = selectedWithCreds.map((a) => {
      const base = `${a.email}|${a.credential?.password || ''}`
      return a.credential?.totpSecret ? `${base}|${a.credential.totpSecret}` : base
    })
    onSendToEmailChange?.(lines.join('\n'))
  }

  const handlePushNineRouter = async () => {
    if (selectedIds.size === 0) return
    notify('success', `Đang đẩy ${selectedIds.size} tài khoản sang 9router...`)
    try {
      const res = await window.api?.integrations.pushNineRouter(Array.from(selectedIds))
      if (res?.success) {
        notify('success', `Đã đẩy thành công ${res.count} tài khoản vào 9router!`)
      } else {
        notify('error', `Đẩy 9router thất bại: ${res?.error}`)
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    }
  }

  const handlePushCockpit = async () => {
    if (selectedIds.size === 0) return
    notify('success', `Đang đẩy ${selectedIds.size} tài khoản sang Cockpit Tools...`)
    try {
      const res = await window.api?.integrations.pushCockpit(Array.from(selectedIds))
      if (res?.success) {
        notify(
          'success',
          `Đã kích hoạt đẩy ${res.count} tài khoản sang Cockpit Tools (${
            res.method === 'deeplink' ? 'qua Deep-link' : 'qua HTTP'
          })!`
        )
      } else {
        notify('error', `Đẩy Cockpit thất bại: ${res?.error}`)
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    }
  }

  const handleOpenDetails = (acc: Account) => {
    setSelectedAccDetails(acc)
    setEditPassword(acc.credential?.password || '')
    setEditTotp(acc.credential?.totpSecret || '')
    setShowPassword(false)
    setShowSecret(false)
    setIsEditingCreds(false)
    setCopiedField(null)
  }

  const handleSaveCredentials = async () => {
    if (!selectedAccDetails) return
    const updatedAcc: Account = {
      ...selectedAccDetails,
      credential: {
        ...selectedAccDetails.credential,
        password: editPassword || undefined,
        totpSecret: editTotp ? editTotp.trim() : undefined
      },
      twoFactorStatus: editTotp ? 'enabled' : selectedAccDetails.twoFactorStatus,
      updatedAt: new Date().toISOString()
    }

    await window.api?.accounts.upsert(updatedAcc)
    setSelectedAccDetails(updatedAcc)
    setIsEditingCreds(false)
    notify('success', `Đã cập nhật thông tin đăng nhập cho ${updatedAcc.email}`)
    await fetchAccounts()
  }

  const handleCopyText = (text: string, fieldKey: string) => {
    navigator.clipboard.writeText(text)
    setCopiedField(fieldKey)
    setTimeout(() => {
      setCopiedField((prev) => (prev === fieldKey ? null : prev))
    }, 2000)
  }

  const parsedBulkAccounts = useMemo(() => {
    const lines = bulkAddText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
    const valid: Array<{ email: string; password?: string; totpSecret?: string }> = []
    const seen = new Set<string>()
    let duplicates = 0
    let invalid = 0

    for (const line of lines) {
      const parts = line.split(/[|:\t;]/).map((p) => p.trim())
      const email = (parts[0] || '').toLowerCase()
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        invalid++
        continue
      }
      if (seen.has(email)) {
        duplicates++
        continue
      }
      seen.add(email)
      const password = parts[1] || undefined
      const totpSecret = parts[2] ? parts[2].replace(/\s+/g, '') : undefined
      valid.push({ email, password, totpSecret })
    }
    return { valid, duplicates, invalid }
  }, [bulkAddText])

  const handleAddAccount = async (e: React.FormEvent) => {
    e.preventDefault()

    if (addMode === 'bulk') {
      if (parsedBulkAccounts.valid.length === 0) {
        notify('error', 'Không có dòng tài khoản hợp lệ nào (định dạng: email|pass|totp)')
        return
      }
      setIsAddingBulk(true)
      try {
        const records = parsedBulkAccounts.valid.map((item) => ({
          email: item.email,
          password: item.password,
          totpSecret: item.totpSecret,
          planType: newPlan
        }))
        const res = await window.api?.import.commit(records)
        if (res?.success) {
          notify('success', `Đã thêm/cập nhật ${res.imported} tài khoản vào Vault!`)
          setShowAddModal(false)
          setBulkAddText('')
          await fetchAccounts()
        } else {
          notify('error', res?.error || 'Không thể nhập danh sách tài khoản')
        }
      } catch (err: any) {
        notify('error', `Lỗi nhập hàng loạt: ${err?.message || String(err)}`)
      } finally {
        setIsAddingBulk(false)
      }
      return
    }

    if (!newEmail) return

    const now = new Date().toISOString()
    const newAcc: Account = {
      id: crypto.randomUUID(),
      email: newEmail.trim().toLowerCase(),
      credential: {
        password: newPassword || undefined,
        totpSecret: newTotp ? newTotp.trim().replace(/\s+/g, '') : undefined
      },
      planType: newPlan,
      status: 'ok',
      twoFactorStatus: newTotp ? 'enabled' : 'disabled',
      tags: ['manual'],
      createdAt: now,
      updatedAt: now
    }

    await window.api?.accounts.upsert(newAcc)
    notify('success', `Đã lưu tài khoản ${newAcc.email} vào Vault!`)
    setShowAddModal(false)
    setNewEmail('')
    setNewPassword('')
    setNewTotp('')
    await fetchAccounts()
  }

  const planOptions = useMemo(() => {
    const set = new Set<string>()
    for (const a of accounts) set.add((a.planType || 'free').toLowerCase())
    return Array.from(set).sort()
  }, [accounts])

  const hasColumnFilters =
    colEmail.trim() !== '' ||
    colPlan !== 'all' ||
    colQuota !== 'all' ||
    col2fa !== 'all' ||
    colToken !== 'all' ||
    colStatus !== 'all'

  const clearColumnFilters = () => {
    setColEmail('')
    setColPlan('all')
    setColQuota('all')
    setCol2fa('all')
    setColToken('all')
    setColStatus('all')
  }

  const toggleSort = (col: 'email' | 'plan' | 'quota' | 'status') => {
    if (sortBy === col) {
      if (sortDir === 'asc') setSortDir('desc')
      else {
        setSortBy('default')
        setSortDir('asc')
      }
    } else {
      setSortBy(col)
      setSortDir(col === 'quota' ? 'desc' : 'asc')
    }
  }

  const filteredAccounts = useMemo(() => {
    const q = search.trim().toLowerCase()
    const qColEmail = colEmail.trim().toLowerCase()

    const list = accounts.filter((a) => {
      if (q && !(a.email.toLowerCase().includes(q) || a.planType?.toLowerCase().includes(q))) {
        return false
      }
      if (statusFilter === 'ok' && !(a.status === 'ok' && Boolean(a.tokens?.accessToken))) return false
      if (statusFilter === 'expired' && !(a.status === 'expired' || !a.tokens?.accessToken)) return false
      if (statusFilter === '2fa' && a.twoFactorStatus !== 'enabled') return false

      // Lọc theo từng cột
      if (qColEmail && !a.email.toLowerCase().includes(qColEmail)) return false
      if (colPlan !== 'all' && (a.planType || 'free').toLowerCase() !== colPlan) return false
      if (col2fa !== 'all' && a.twoFactorStatus !== col2fa) return false
      if (colStatus !== 'all' && a.status !== colStatus) return false

      if (colToken !== 'all') {
        const hasAccess = Boolean(a.tokens?.accessToken)
        const hasRefresh = Boolean(a.tokens?.refreshToken)
        if (colToken === 'refresh' && !(hasAccess && hasRefresh)) return false
        if (colToken === 'access_only' && !(hasAccess && !hasRefresh)) return false
        if (colToken === 'none' && hasAccess) return false
      }

      if (colQuota !== 'all') {
        const maxPct =
          a.quota?.primary || a.quota?.secondary
            ? Math.max(a.quota?.primary?.usedPercent ?? 0, a.quota?.secondary?.usedPercent ?? 0)
            : null
        if (colQuota === 'error' && !a.quota?.error) return false
        if (colQuota === 'unchecked' && (a.quota?.error || maxPct !== null)) return false
        if (colQuota === 'healthy' && (a.quota?.error || maxPct === null || maxPct >= 70)) return false
        if (colQuota === 'high' && (a.quota?.error || maxPct === null || maxPct < 70 || maxPct >= 95))
          return false
        if (colQuota === 'exhausted' && (a.quota?.error || maxPct === null || maxPct < 95)) return false
      }

      return true
    })

    if (sortBy === 'default') return list
    const dir = sortDir === 'asc' ? 1 : -1
    return [...list].sort((a, b) => {
      if (sortBy === 'email') return a.email.localeCompare(b.email) * dir
      if (sortBy === 'plan') return (a.planType || 'free').localeCompare(b.planType || 'free') * dir
      if (sortBy === 'status') return a.status.localeCompare(b.status) * dir
      const qa =
        a.quota?.primary || a.quota?.secondary
          ? Math.max(a.quota?.primary?.usedPercent ?? 0, a.quota?.secondary?.usedPercent ?? 0)
          : -1
      const qb =
        b.quota?.primary || b.quota?.secondary
          ? Math.max(b.quota?.primary?.usedPercent ?? 0, b.quota?.secondary?.usedPercent ?? 0)
          : -1
      return (qa - qb) * dir
    })
  }, [
    accounts,
    search,
    statusFilter,
    colEmail,
    colPlan,
    colQuota,
    col2fa,
    colToken,
    colStatus,
    sortBy,
    sortDir
  ])

  const expiredWithCredsCount = accounts.filter(
    (a) => (a.status === 'expired' || !a.tokens?.accessToken) && Boolean(a.credential?.password)
  ).length

  const selectedWithCredsCount = accounts.filter(
    (a) => selectedIds.has(a.id) && Boolean(a.credential?.password)
  ).length

  return (
    <div className="flex flex-col md:h-full min-h-0 md:overflow-hidden space-y-4">
      {/* Top action bar (Cố định, không biến dạng khi chọn dòng) */}
      <div className="flex items-center justify-between gap-3 flex-wrap md:flex-nowrap shrink-0">
        <div className="min-w-0">
          <h2 className="text-lg font-bold tracking-tight text-slate-100 md:truncate">
            Kho tài khoản Codex
          </h2>
          <p className="text-xs text-slate-400 md:truncate">
            Quản lý tài khoản và session đã lưu an toàn trong Vault mã hoá DPAPI
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap md:flex-nowrap md:shrink-0">
          {isReloggingBatch && (
            <button
              onClick={handleCancelReloginBatch}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white border border-rose-500 text-xs font-semibold transition shadow-sm whitespace-nowrap shrink-0"
              title="Dừng tiến trình đăng nhập lại hàng loạt đang chạy"
            >
              <Square className="h-3.5 w-3.5 fill-current shrink-0" />
              <span>Dừng đăng nhập lại</span>
            </button>
          )}

          {expiredWithCredsCount > 0 && !isReloggingBatch && (
            <button
              onClick={handleReloginAllExpired}
              disabled={isReloggingBatch}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/40 text-xs font-semibold transition shadow-sm disabled:opacity-50 whitespace-nowrap shrink-0"
              title="Tự động mở trình duyệt đăng nhập lại tất cả tài khoản hết hạn có lưu mật khẩu & 2FA"
            >
              <RotateCw className={`h-3.5 w-3.5 shrink-0 ${isReloggingBatch ? 'animate-spin' : ''}`} />
              <span>Đăng nhập lại hết hạn ({expiredWithCredsCount})</span>
            </button>
          )}

          <button
            onClick={() => handleCheckQuota()}
            disabled={isCheckingQuota}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/30 text-xs font-semibold transition disabled:opacity-50 whitespace-nowrap shrink-0"
            title="Kiểm tra % quota 5h và 7 ngày cho tất cả tài khoản có token"
          >
            <Activity className={`h-3.5 w-3.5 shrink-0 ${isCheckingQuota ? 'animate-spin' : ''}`} />
            <span>{isCheckingQuota ? 'Đang check...' : 'Check Quota'}</span>
          </button>

          <button
            onClick={() => handleCheckOffer()}
            disabled={isCheckingOffer}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 text-violet-300 border border-violet-500/30 text-xs font-semibold transition disabled:opacity-50 whitespace-nowrap shrink-0"
            title="Kiểm tra trực tiếp offer Plus 1 tháng miễn phí bằng token đã lưu trong Vault"
          >
            <Sparkles className={`h-3.5 w-3.5 shrink-0 ${isCheckingOffer ? 'animate-pulse' : ''}`} />
            <span>{isCheckingOffer ? 'Đang check offer...' : 'Check Offer'}</span>
          </button>

          <button
            onClick={handleAutoSwitchCodex}
            disabled={isAutoSwitching || isCheckingQuota}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 text-xs font-semibold transition disabled:opacity-50 whitespace-nowrap shrink-0"
            title="Tự động chuyển Codex CLI sang tài khoản còn nhiều quota nhất nếu nick hiện tại >= 95%"
          >
            <Zap className={`h-3.5 w-3.5 shrink-0 ${isAutoSwitching ? 'animate-pulse' : ''}`} />
            <span>{isAutoSwitching ? 'Đang chuyển...' : 'Auto-Switch'}</span>
          </button>

          <button
            onClick={fetchAccounts}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-xs font-medium transition whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${loading ? 'animate-spin' : ''}`} />
            <span>Làm mới</span>
          </button>

          <button
            onClick={handleManualOAuthLogin}
            disabled={isLoggingIn}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white shadow-sm text-xs font-semibold transition whitespace-nowrap shrink-0"
          >
            <ExternalLink className={`h-3.5 w-3.5 shrink-0 ${isLoggingIn ? 'animate-spin' : ''}`} />
            <span>{isLoggingIn ? 'Đang chờ OAuth...' : 'Đăng nhập OAuth'}</span>
          </button>

          <button
            onClick={() => setShowAddModal(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white shadow-sm text-xs font-semibold transition whitespace-nowrap shrink-0"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span>Thêm tài khoản</span>
          </button>
        </div>
      </div>

      {/* Thanh công cụ tầng 2: Chuyển mượt giữa [Tìm kiếm & Bộ lọc] và [Thao tác hàng loạt] mà không làm nhảy bảng */}
      <div className="min-h-[38px] flex items-center shrink-0">
        {selectedIds.size > 0 ? (
          <div className="w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-slate-900/95 border border-emerald-500/30 shadow-sm overflow-x-auto">
            <div className="flex items-center gap-2 shrink-0">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-xs font-semibold whitespace-nowrap">
                Đã chọn {selectedIds.size}
              </span>
              <button
                onClick={() => {
                  setSelectedIds(new Set())
                  setConfirmDelete(false)
                }}
                className="px-2 py-1 rounded-md text-xs text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition whitespace-nowrap"
              >
                Bỏ chọn
              </button>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {selectedWithCredsCount > 0 && (
                <>
                  {isReloggingBatch ? (
                    <button
                      onClick={handleCancelReloginBatch}
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white border border-rose-500 text-xs font-semibold transition whitespace-nowrap shrink-0"
                      title="Dừng tiến trình đăng nhập lại đang chạy"
                    >
                      <Square className="h-3.5 w-3.5 fill-current shrink-0" />
                      <span>Dừng Auto Login</span>
                    </button>
                  ) : (
                    <button
                      onClick={handleReloginSelected}
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 text-xs font-semibold transition whitespace-nowrap shrink-0"
                      title="Tự động đăng nhập lại bằng mật khẩu & 2FA đã lưu cho các tài khoản đã chọn"
                    >
                      <LogIn className="h-3.5 w-3.5 shrink-0" />
                      <span>Auto Login ({selectedWithCredsCount})</span>
                    </button>
                  )}

                  {onSendToTwoFactor && (
                    <button
                      onClick={handleSendSelectedToTwoFactor}
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-purple-500/15 hover:bg-purple-500/25 text-purple-300 border border-purple-500/40 text-xs font-semibold transition whitespace-nowrap shrink-0"
                      title="Gửi các tài khoản đã chọn sang tab Đổi / Reset 2FA"
                    >
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                      <span>Đổi 2FA ({selectedWithCredsCount})</span>
                    </button>
                  )}

                  {onSendToEmailChange && (
                    <button
                      onClick={handleSendSelectedToEmailChange}
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/40 text-xs font-semibold transition whitespace-nowrap shrink-0"
                      title="Gửi các tài khoản đã chọn sang tab Đổi Email (Vault Mail Domain)"
                    >
                      <Mail className="h-3.5 w-3.5 shrink-0" />
                      <span>Đổi Email ({selectedWithCredsCount})</span>
                    </button>
                  )}
                </>
              )}

              {isWebMode && (
                <>
                  <button
                    onClick={handlePushNineRouter}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-xs font-medium transition whitespace-nowrap shrink-0"
                    title="Đẩy các tài khoản đã chọn vào 9router"
                  >
                    <span>Đẩy 9router ({selectedIds.size})</span>
                  </button>

                  <button
                    onClick={async () => {
                      try {
                        const res = await window.api?.integrations.pushCliProxyApi(
                          Array.from(selectedIds)
                        )
                        if (res?.success) {
                          notify(
                            'success',
                            `Đã xuất ${res.count} file CPA vào thư mục CLIProxyAPI (${res.targetDir})!`
                          )
                        } else {
                          notify('error', res?.error || 'Không thể đẩy vào CLIProxyAPI')
                        }
                      } catch (err: any) {
                        notify('error', err?.message || String(err))
                      }
                    }}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-violet-500/10 hover:bg-violet-500/20 text-violet-300 border border-violet-500/30 text-xs font-medium transition whitespace-nowrap shrink-0"
                    title="Ghi trực tiếp file codex-*.json vào thư mục auth-dir của CLIProxyAPI"
                  >
                    <span>Đẩy CLIProxyAPI ({selectedIds.size})</span>
                  </button>

                  <button
                    onClick={handlePushCockpit}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-400 border border-cyan-500/30 text-xs font-medium transition whitespace-nowrap shrink-0"
                    title="Đẩy các tài khoản đã chọn vào Cockpit Tools"
                  >
                    <span>Đẩy Cockpit ({selectedIds.size})</span>
                  </button>
                </>
              )}

              <button
                onClick={handleRefreshSelected}
                disabled={isRefreshingBatch || isReloggingBatch}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 border border-blue-500/30 text-xs font-medium transition disabled:opacity-50 whitespace-nowrap shrink-0"
                title="Làm mới OAuth token cho các tài khoản đã chọn"
              >
                <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${isRefreshingBatch ? 'animate-spin' : ''}`} />
                <span>Refresh ({selectedIds.size})</span>
              </button>

              <button
                onClick={handleDeleteSelected}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition border whitespace-nowrap shrink-0 ${
                  confirmDelete
                    ? 'bg-rose-600 text-white border-rose-500 shadow-sm'
                    : 'bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border-rose-500/30'
                }`}
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {confirmDelete ? `Xác nhận xoá (${selectedIds.size})?` : `Xoá (${selectedIds.size})`}
                </span>
              </button>
            </div>
          </div>
        ) : (
          <div className="w-full flex items-center gap-3 flex-wrap md:flex-nowrap">
            <div className="relative basis-full md:basis-0 flex-1 md:max-w-xs">
              <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Tìm theo email, gói..."
                className="w-full pl-9 pr-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="flex items-center gap-1 bg-slate-900/80 border border-slate-800 rounded-lg p-1 text-xs max-w-full overflow-x-auto md:shrink-0">
              {(
                [
                  { id: 'all', label: `Tất cả (${accounts.length})` },
                  {
                    id: 'ok',
                    label: `OK (${accounts.filter((a) => a.status === 'ok' && Boolean(a.tokens?.accessToken)).length})`
                  },
                  {
                    id: 'expired',
                    label: `Hết hạn (${accounts.filter((a) => a.status === 'expired' || !a.tokens?.accessToken).length})`
                  },
                  {
                    id: '2fa',
                    label: `Có 2FA (${accounts.filter((a) => a.twoFactorStatus === 'enabled').length})`
                  }
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  onClick={() => setStatusFilter(f.id)}
                  className={`px-2.5 py-1 rounded-md font-medium transition whitespace-nowrap shrink-0 ${
                    statusFilter === f.id
                      ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="text-xs text-slate-400 ml-auto whitespace-nowrap shrink-0">
              Hiển thị: <span className="font-semibold text-emerald-400">{filteredAccounts.length}</span> /{' '}
              {accounts.length} tài khoản
            </div>
          </div>
        )}
      </div>

      {/* Table */}
      <div className="flex-1 min-h-0 rounded-xl border border-slate-800 bg-slate-900/60 overflow-hidden flex flex-col">
        <div className="overflow-auto flex-1">
          <table className="w-full min-w-[960px] table-fixed text-left border-collapse text-xs">
            <colgroup>
              <col className="w-10" />
              <col className="w-[26%]" />
              <col className="w-[76px]" />
              <col className="w-[132px]" />
              <col className="w-[90px]" />
              <col className="w-[104px]" />
              <col className="w-[84px]" />
              <col className="w-[290px]" />
            </colgroup>
            <thead className="sticky top-0 z-10 bg-slate-900 shadow-[0_1px_0_0_rgba(30,41,59,1)]">
              <tr className="bg-slate-900 text-slate-400 font-medium whitespace-nowrap">
                <th className="p-2.5 text-center">
                  <input
                    type="checkbox"
                    checked={filteredAccounts.length > 0 && selectedIds.size === filteredAccounts.length}
                    onChange={handleSelectAll}
                    className="rounded border-slate-700 bg-slate-800 text-emerald-500 focus:ring-0"
                  />
                </th>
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
                    onClick={() => toggleSort('quota')}
                    className="inline-flex items-center gap-1 hover:text-slate-200"
                  >
                    <span>Quota (5h / 7d)</span>
                    <ArrowUpDown className="h-3 w-3 opacity-60" />
                  </button>
                </th>
                <th className="p-2.5">2FA</th>
                <th className="p-2.5">OAuth Token</th>
                <th className="p-2.5">
                  <button
                    type="button"
                    onClick={() => toggleSort('status')}
                    className="inline-flex items-center gap-1 hover:text-slate-200"
                  >
                    <span>Trạng thái</span>
                    <ArrowUpDown className="h-3 w-3 opacity-60" />
                  </button>
                </th>
                <th className="p-2.5 text-right">Thao tác</th>
              </tr>
              <tr className="bg-slate-950/95 border-t border-slate-800/80">
                <th className="p-1.5" />
                <th className="p-1.5">
                  <input
                    type="text"
                    value={colEmail}
                    onChange={(e) => setColEmail(e.target.value)}
                    placeholder="Lọc email / domain..."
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
                    {planOptions.map((p) => (
                      <option key={p} value={p}>
                        {p.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </th>
                <th className="p-1.5">
                  <select
                    value={colQuota}
                    onChange={(e) => setColQuota(e.target.value)}
                    className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="all">Tất cả</option>
                    <option value="healthy">Khoẻ (&lt;70%)</option>
                    <option value="high">Cao (70-94%)</option>
                    <option value="exhausted">Cạn (≥95%)</option>
                    <option value="error">Lỗi check</option>
                    <option value="unchecked">Chưa check</option>
                  </select>
                </th>
                <th className="p-1.5">
                  <select
                    value={col2fa}
                    onChange={(e) => setCol2fa(e.target.value)}
                    className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="all">Tất cả</option>
                    <option value="enabled">Đã bật</option>
                    <option value="disabled">Chưa bật</option>
                    <option value="unknown">Chưa rõ</option>
                  </select>
                </th>
                <th className="p-1.5">
                  <select
                    value={colToken}
                    onChange={(e) => setColToken(e.target.value)}
                    className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="all">Tất cả</option>
                    <option value="refresh">Có Refresh</option>
                    <option value="access_only">Chỉ Access</option>
                    <option value="none">Chưa có</option>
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
                      <span>Xoá lọc cột</span>
                    </button>
                  )}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-slate-300">
              {filteredAccounts.length === 0 ? (
                <tr>
                  <td colSpan={8} className="text-center py-12 text-slate-500">
                    Chưa có tài khoản nào phù hợp bộ lọc. Bấm "Đăng nhập OAuth" để đăng nhập tài khoản thật.
                  </td>
                </tr>
              ) : (
                filteredAccounts.map((acc) => {
                  const isSelected = selectedIds.has(acc.id)
                  const hasTokens = Boolean(acc.tokens?.accessToken)
                  const liveStep = reloginSteps[acc.email.toLowerCase()]
                  return (
                    <tr
                      key={acc.id}
                      className={`hover:bg-slate-800/40 transition ${
                        isSelected ? 'bg-emerald-500/5' : ''
                      }`}
                    >
                      <td className="p-2.5 text-center whitespace-nowrap">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => handleSelectOne(acc.id)}
                          className="rounded border-slate-700 bg-slate-800 text-emerald-500 focus:ring-0"
                        />
                      </td>
                      <td className="p-2.5 font-medium text-slate-200 overflow-hidden">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="truncate" title={acc.email}>
                            {acc.email}
                          </span>
                          {currentCodexEmail &&
                            acc.email.toLowerCase() === currentCodexEmail.toLowerCase() && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 whitespace-nowrap shrink-0">
                                <Sparkles className="h-3 w-3 shrink-0" />
                                <span>Codex Active</span>
                              </span>
                            )}
                          {acc.tokens?.webOnly && (
                            <span
                              className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border whitespace-nowrap shrink-0 bg-violet-500/15 text-violet-300 border-violet-500/30"
                              title="Dính phone verify: chỉ có session web, không dùng được cho Codex/proxy"
                            >
                              Chỉ session web
                            </span>
                          )}
                          {acc.offers?.plus && (
                            <span
                              className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border whitespace-nowrap shrink-0 ${
                                acc.offers.plus.status === 'eligible'
                                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                  : acc.offers.plus.status === 'redeemed'
                                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                  : acc.offers.plus.status === 'error'
                                  ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                  : 'bg-slate-800 text-slate-400 border-slate-700'
                              }`}
                              title={
                                acc.offers.plus.error ||
                                `Offer kiểm tra lúc ${new Date(acc.offers.plus.checkedAt).toLocaleString()}`
                              }
                            >
                              {acc.offers.plus.status === 'eligible'
                                ? 'Plus free 1M'
                                : acc.offers.plus.status === 'redeemed'
                                ? 'Offer đã dùng'
                                : acc.offers.plus.status === 'unavailable'
                                ? 'Plus chưa xác minh'
                                : acc.offers.plus.status === 'error'
                                ? 'Offer lỗi'
                                : 'Không có offer'}
                            </span>
                          )}
                          {acc.offers?.business && (
                            <span
                              className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border whitespace-nowrap shrink-0 ${
                                acc.offers.business.status === 'eligible'
                                  ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                                  : acc.offers.business.status === 'redeemed'
                                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                  : acc.offers.business.status === 'error'
                                  ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                  : 'bg-slate-800 text-slate-400 border-slate-700'
                              }`}
                              title={
                                acc.offers.business.error ||
                                `Business offer kiểm tra lúc ${new Date(acc.offers.business.checkedAt).toLocaleString()}`
                              }
                            >
                              {acc.offers.business.status === 'eligible'
                                ? 'Business free 1M'
                                : acc.offers.business.status === 'redeemed'
                                ? 'Business đã dùng'
                                : acc.offers.business.status === 'unavailable'
                                ? 'Business chưa xác minh'
                                : acc.offers.business.status === 'error'
                                ? 'Business lỗi'
                                : 'Business không có'}
                            </span>
                          )}
                        </div>
                        {(reloggingInIds.has(acc.id) || isReloggingBatch) && liveStep && (
                          <div
                            className="text-[11px] text-amber-400/90 mt-0.5 font-normal truncate"
                            title={liveStep}
                          >
                            {liveStep}
                          </div>
                        )}
                      </td>
                      <td className="p-2.5 whitespace-nowrap">
                        <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-slate-800 text-slate-300 border border-slate-700 uppercase whitespace-nowrap">
                          {acc.planType || 'free'}
                        </span>
                      </td>
                      <td className="p-2.5 whitespace-nowrap">
                        {acc.quota?.error ? (
                          <span
                            className="text-[11px] text-rose-400"
                            title={acc.quota.error}
                          >
                            Lỗi check
                          </span>
                        ) : acc.quota?.primary || acc.quota?.secondary ? (
                          <div
                            className="space-y-1 min-w-[104px]"
                            title={`Kiểm tra lúc: ${new Date(acc.quota.checkedAt).toLocaleString()}${
                              acc.quota.primary?.resetAt
                                ? ` | Reset 5h: ${new Date(acc.quota.primary.resetAt * 1000).toLocaleTimeString()}`
                                : ''
                            }`}
                          >
                            {acc.quota.primary && (
                              <div className="flex items-center gap-1.5 text-[10px]">
                                <span className="text-slate-500 w-5">5h</span>
                                <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                                  <div
                                    className={`h-full rounded-full ${
                                      acc.quota.primary.usedPercent >= 95
                                        ? 'bg-rose-500'
                                        : acc.quota.primary.usedPercent >= 70
                                        ? 'bg-amber-400'
                                        : 'bg-emerald-400'
                                    }`}
                                    style={{ width: `${Math.min(100, acc.quota.primary.usedPercent)}%` }}
                                  />
                                </div>
                                <span
                                  className={`w-8 text-right font-mono ${
                                    acc.quota.primary.usedPercent >= 95
                                      ? 'text-rose-400 font-semibold'
                                      : 'text-slate-300'
                                  }`}
                                >
                                  {Math.round(acc.quota.primary.usedPercent)}%
                                </span>
                              </div>
                            )}
                            {acc.quota.secondary && (
                              <div className="flex items-center gap-1.5 text-[10px]">
                                <span className="text-slate-500 w-5">7d</span>
                                <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                                  <div
                                    className={`h-full rounded-full ${
                                      acc.quota.secondary.usedPercent >= 95
                                        ? 'bg-rose-500'
                                        : acc.quota.secondary.usedPercent >= 70
                                        ? 'bg-amber-400'
                                        : 'bg-sky-400'
                                    }`}
                                    style={{ width: `${Math.min(100, acc.quota.secondary.usedPercent)}%` }}
                                  />
                                </div>
                                <span
                                  className={`w-8 text-right font-mono ${
                                    acc.quota.secondary.usedPercent >= 95
                                      ? 'text-rose-400 font-semibold'
                                      : 'text-slate-300'
                                  }`}
                                >
                                  {Math.round(acc.quota.secondary.usedPercent)}%
                                </span>
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-600 text-[11px]">—</span>
                        )}
                      </td>
                      <td className="p-2.5 whitespace-nowrap">
                        {acc.twoFactorStatus === 'enabled' ? (
                          <span className="inline-flex items-center gap-1 text-emerald-400 whitespace-nowrap">
                            <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                            <span>Đã bật</span>
                          </span>
                        ) : acc.twoFactorStatus === 'disabled' ? (
                          <span className="inline-flex items-center gap-1 text-slate-400 whitespace-nowrap">
                            <Shield className="h-3.5 w-3.5 shrink-0" />
                            <span>Chưa bật</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-amber-400 whitespace-nowrap">
                            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                            <span>Chưa rõ</span>
                          </span>
                        )}
                      </td>
                      <td className="p-2.5 whitespace-nowrap">
                        {hasTokens ? (
                          <span className="inline-flex items-center gap-1 text-emerald-400 whitespace-nowrap">
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                            <span>{acc.tokens?.refreshToken ? 'Có Refresh' : 'Có Token'}</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-slate-500 whitespace-nowrap">
                            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                            <span>Chưa có</span>
                          </span>
                        )}
                      </td>
                      <td className="p-2.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap ${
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
                        <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
                          {/* Nút Auto Login bằng mật khẩu & 2FA đã lưu */}
                          {acc.credential?.password ? (
                            <button
                              onClick={() => handleRelogin(acc)}
                              disabled={reloggingInIds.has(acc.id) || isReloggingBatch}
                              title={
                                acc.status === 'expired' || !hasTokens
                                  ? 'Token hết hạn. Bấm để tự động mở trình duyệt đăng nhập lại bằng Email|Pass|2FA đã lưu'
                                  : 'Tự động mở trình duyệt đăng nhập lại tài khoản này bằng Email|Pass|2FA đã lưu'
                              }
                              className={`flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-medium transition disabled:opacity-50 whitespace-nowrap shrink-0 ${
                                acc.status === 'expired' || !hasTokens
                                  ? 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 shadow-sm'
                                  : 'bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/20'
                              }`}
                            >
                              <LogIn className={`h-3 w-3 shrink-0 ${reloggingInIds.has(acc.id) ? 'animate-spin' : ''}`} />
                              <span>{reloggingInIds.has(acc.id) ? 'Đang login...' : 'Auto Login'}</span>
                            </button>
                          ) : (
                            acc.status === 'expired' && (
                              <button
                                onClick={() => handleOpenDetails(acc)}
                                title="Chưa lưu mật khẩu trong Vault. Bấm để nhập mật khẩu rồi Auto Login"
                                className="flex items-center gap-1 px-2 py-1 rounded bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-dashed border-amber-500/30 text-[11px] transition whitespace-nowrap shrink-0"
                              >
                                <KeyRound className="h-3 w-3 shrink-0" />
                                <span>Nhập Pass</span>
                              </button>
                            )
                          )}

                          <button
                            onClick={() => handleOpenDetails(acc)}
                            title="Xem / Sao chép mật khẩu & mã OTP 2FA"
                            className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-[11px] font-medium transition whitespace-nowrap shrink-0"
                          >
                            <KeyRound className="h-3 w-3 text-emerald-400 shrink-0" />
                            <span>Pass/2FA</span>
                          </button>

                          {hasTokens && (
                            <>
                              <button
                                onClick={() => handleUseForCodex(acc)}
                                title="Ghi ~/.codex/auth.json để dùng ngay cho Codex CLI"
                                className="flex items-center gap-1 px-2.5 py-1 rounded bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-400 border border-indigo-500/30 text-[11px] font-medium transition whitespace-nowrap shrink-0"
                              >
                                <Terminal className="h-3 w-3 shrink-0" />
                                <span>Dùng Codex</span>
                              </button>

                              {acc.tokens?.refreshToken && (
                                <button
                                  onClick={() => handleRefreshToken(acc)}
                                  title="Làm mới Access Token ngay bây giờ"
                                  className="flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-[11px] font-medium transition whitespace-nowrap shrink-0"
                                >
                                  <RefreshCw className="h-3 w-3 shrink-0" />
                                  <span>Refresh</span>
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

      {/* Modal Add Account */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl">
            <div className="flex items-center justify-between gap-2 mb-4">
              <h3 className="text-base font-semibold text-slate-100">Thêm tài khoản vào Vault</h3>
              <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-950 border border-slate-800 text-[11px] font-medium">
                <button
                  type="button"
                  onClick={() => setAddMode('single')}
                  className={`px-2.5 py-1 rounded-md transition whitespace-nowrap ${
                    addMode === 'single'
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Thêm lẻ
                </button>
                <button
                  type="button"
                  onClick={() => setAddMode('bulk')}
                  className={`px-2.5 py-1 rounded-md transition whitespace-nowrap ${
                    addMode === 'bulk'
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Hàng loạt (email|pass|totp)
                </button>
              </div>
            </div>

            <form onSubmit={handleAddAccount} className="space-y-3.5">
              {addMode === 'single' ? (
                <>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Email *</label>
                    <input
                      type="email"
                      required
                      value={newEmail}
                      onChange={(e) => setNewEmail(e.target.value)}
                      placeholder="user@example.com"
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Mật khẩu</label>
                    <input
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Password"
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      2FA Secret (Base32)
                    </label>
                    <input
                      type="text"
                      value={newTotp}
                      onChange={(e) => setNewTotp(e.target.value)}
                      placeholder="JBSWY3DPEHPK3PXP"
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500 font-mono"
                    />
                  </div>
                </>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-xs font-medium text-slate-300">
                      Danh sách tài khoản (mỗi dòng: <code className="text-emerald-400">email|pass|totp</code>)
                    </label>
                    <div className="flex items-center gap-2 text-[11px] whitespace-nowrap">
                      <span className="text-emerald-400 font-semibold">
                        {parsedBulkAccounts.valid.length} hợp lệ
                      </span>
                      {parsedBulkAccounts.duplicates > 0 && (
                        <span className="text-amber-400">
                          {parsedBulkAccounts.duplicates} trùng
                        </span>
                      )}
                      {parsedBulkAccounts.invalid > 0 && (
                        <span className="text-rose-400">
                          {parsedBulkAccounts.invalid} lỗi
                        </span>
                      )}
                    </div>
                  </div>
                  <textarea
                    rows={7}
                    value={bulkAddText}
                    onChange={(e) => setBulkAddText(e.target.value)}
                    placeholder={
                      'user1@example.com|Pass123|JBSWY3DPEHPK3PXP\nuser2@example.com|Pass456|KRSXG5CTMVRXEZLU\nuser3@example.com|Pass789'
                    }
                    className="w-full p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-600 font-mono resize-y focus:outline-none focus:border-emerald-500 leading-relaxed"
                  />
                  <p className="text-[11px] text-slate-500">
                    Hỗ trợ dấu phân cách <code className="text-slate-400">|</code>, <code className="text-slate-400">:</code>, <code className="text-slate-400">;</code> hoặc Tab. Tài khoản đã có trong Vault sẽ được cập nhật mật khẩu/2FA và giữ nguyên OAuth Token.
                  </p>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Gói (Plan Type)</label>
                <select
                  value={newPlan}
                  onChange={(e) => setNewPlan(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                >
                  <option value="plus">ChatGPT Plus</option>
                  <option value="pro">ChatGPT Pro</option>
                  <option value="team">ChatGPT Team</option>
                  <option value="free">Free</option>
                </select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition"
                >
                  Huỷ
                </button>
                <button
                  type="submit"
                  disabled={
                    isAddingBulk ||
                    (addMode === 'bulk' ? parsedBulkAccounts.valid.length === 0 : !newEmail.trim())
                  }
                  className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold shadow-sm transition"
                >
                  {addMode === 'bulk'
                    ? isAddingBulk
                      ? 'Đang nhập...'
                      : `Lưu ${parsedBulkAccounts.valid.length} tài khoản vào Vault`
                    : 'Lưu vào Vault'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Chi tiết Credentials / TOTP */}
      {selectedAccDetails && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <KeyRound className="h-5 w-5 text-emerald-400" />
                <h3 className="text-base font-semibold text-slate-100">Thông tin đăng nhập & 2FA</h3>
              </div>
              <button
                onClick={() => setSelectedAccDetails(null)}
                className="text-slate-400 hover:text-slate-200 text-sm"
              >
                ✕
              </button>
            </div>

            {/* Email */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-slate-400">Email</label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={selectedAccDetails.email}
                  className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono"
                />
                <button
                  type="button"
                  onClick={() => handleCopyText(selectedAccDetails.email, 'email')}
                  className={`p-1.5 rounded-lg border transition ${
                    copiedField === 'email'
                      ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                      : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                  }`}
                  title={copiedField === 'email' ? 'Đã sao chép' : 'Sao chép Email'}
                >
                  {copiedField === 'email' ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Password */}
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-slate-400">Mật khẩu</label>
                {selectedAccDetails.credential?.password && !isEditingCreds && (
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1"
                  >
                    {showPassword ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    <span>{showPassword ? 'Ẩn' : 'Hiện'}</span>
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                {isEditingCreds ? (
                  <input
                    type="text"
                    value={editPassword}
                    onChange={(e) => setEditPassword(e.target.value)}
                    placeholder="Nhập mật khẩu mới..."
                    className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono focus:border-emerald-500"
                  />
                ) : (
                  <input
                    type={showPassword ? 'text' : 'password'}
                    readOnly
                    value={selectedAccDetails.credential?.password || ''}
                    placeholder="(Chưa lưu mật khẩu trong Vault)"
                    className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono"
                  />
                )}
                {selectedAccDetails.credential?.password && !isEditingCreds && (
                  <button
                    type="button"
                    onClick={() =>
                      handleCopyText(selectedAccDetails.credential?.password || '', 'password')
                    }
                    className={`p-1.5 rounded-lg border transition ${
                      copiedField === 'password'
                        ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                        : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                    }`}
                    title={copiedField === 'password' ? 'Đã sao chép' : 'Sao chép Mật khẩu'}
                  >
                    {copiedField === 'password' ? (
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
            </div>

            {/* 2FA Secret */}
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-slate-400">2FA Secret (Base32)</label>
                {selectedAccDetails.credential?.totpSecret && !isEditingCreds && (
                  <button
                    type="button"
                    onClick={() => setShowSecret(!showSecret)}
                    className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1"
                  >
                    {showSecret ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    <span>{showSecret ? 'Ẩn' : 'Hiện'}</span>
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                {isEditingCreds ? (
                  <input
                    type="text"
                    value={editTotp}
                    onChange={(e) => setEditTotp(e.target.value)}
                    placeholder="JBSWY3DPEHPK3PXP..."
                    className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono focus:border-emerald-500"
                  />
                ) : (
                  <input
                    type={showSecret ? 'text' : 'password'}
                    readOnly
                    value={selectedAccDetails.credential?.totpSecret || ''}
                    placeholder="(Chưa lưu 2FA secret trong Vault)"
                    className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono"
                  />
                )}
                {selectedAccDetails.credential?.totpSecret && !isEditingCreds && (
                  <button
                    type="button"
                    onClick={() =>
                      handleCopyText(selectedAccDetails.credential?.totpSecret || '', 'totpSecret')
                    }
                    className={`p-1.5 rounded-lg border transition ${
                      copiedField === 'totpSecret'
                        ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                        : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                    }`}
                    title={copiedField === 'totpSecret' ? 'Đã sao chép' : 'Sao chép 2FA Secret'}
                  >
                    {copiedField === 'totpSecret' ? (
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
            </div>

            {/* Live OTP */}
            {liveOtp && !isEditingCreds && (
              <div className="p-3.5 rounded-xl bg-emerald-950/30 border border-emerald-800/60 flex items-center justify-between">
                <div>
                  <div className="text-[11px] text-emerald-400 flex items-center gap-1">
                    <Clock className="h-3 w-3" />
                    <span>Mã OTP 6 số hiện tại (Đổi sau {otpTimeLeft}s)</span>
                  </div>
                  <div className="text-2xl font-bold font-mono text-emerald-300 tracking-widest mt-0.5">
                    {liveOtp.slice(0, 3)} {liveOtp.slice(3)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopyText(liveOtp, 'liveOtp')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold shadow-sm transition ${
                    copiedField === 'liveOtp'
                      ? 'bg-emerald-500 text-white'
                      : 'bg-emerald-600 hover:bg-emerald-500 text-white'
                  }`}
                >
                  {copiedField === 'liveOtp' ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      <span>Đã sao chép</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Sao chép OTP</span>
                    </>
                  )}
                </button>
              </div>
            )}

            {/* Auto Login, Đổi 2FA & Đổi Email Buttons trong Modal */}
            {selectedAccDetails.credential?.password && !isEditingCreds && (
              <div className="pt-2 flex gap-2">
                <button
                  type="button"
                  disabled={reloggingInIds.has(selectedAccDetails.id) || isReloggingBatch}
                  onClick={async () => {
                    const acc = selectedAccDetails
                    setSelectedAccDetails(null)
                    await handleRelogin(acc)
                  }}
                  className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-xs font-semibold text-amber-300 transition shadow-sm disabled:opacity-50 whitespace-nowrap"
                >
                  <LogIn className="h-3.5 w-3.5 shrink-0" />
                  <span>Auto Login</span>
                </button>
                {onSendToTwoFactor && (
                  <button
                    type="button"
                    onClick={() => {
                      const base = `${selectedAccDetails.email}|${selectedAccDetails.credential?.password || ''}`
                      const line = selectedAccDetails.credential?.totpSecret
                        ? `${base}|${selectedAccDetails.credential.totpSecret}`
                        : base
                      setSelectedAccDetails(null)
                      onSendToTwoFactor(line)
                    }}
                    className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg bg-purple-500/15 hover:bg-purple-500/25 border border-purple-500/40 text-xs font-semibold text-purple-300 transition shadow-sm whitespace-nowrap"
                  >
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                    <span>Đổi 2FA</span>
                  </button>
                )}
                {onSendToEmailChange && (
                  <button
                    type="button"
                    onClick={() => {
                      const base = `${selectedAccDetails.email}|${selectedAccDetails.credential?.password || ''}`
                      const line = selectedAccDetails.credential?.totpSecret
                        ? `${base}|${selectedAccDetails.credential.totpSecret}`
                        : base
                      setSelectedAccDetails(null)
                      onSendToEmailChange(line)
                    }}
                    className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/40 text-xs font-semibold text-indigo-300 transition shadow-sm whitespace-nowrap"
                  >
                    <Mail className="h-3.5 w-3.5 shrink-0" />
                    <span>Đổi Email</span>
                  </button>
                )}
              </div>
            )}

            {/* Format Line Copy */}
            {!isEditingCreds && (
              <div className="pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    const line = `${selectedAccDetails.email}|${selectedAccDetails.credential?.password || ''}|${selectedAccDetails.credential?.totpSecret || ''}`
                    handleCopyText(line, 'formatLine')
                  }}
                  className={`w-full flex items-center justify-center gap-2 py-2 rounded-lg border text-xs font-medium transition ${
                    copiedField === 'formatLine'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
                  }`}
                >
                  {copiedField === 'formatLine' ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Đã sao chép định dạng: email|pass|totp</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Sao chép định dạng: email|pass|totp</span>
                    </>
                  )}
                </button>
              </div>
            )}

            {/* Action buttons */}
            <div className="flex items-center justify-between pt-2 border-t border-slate-800">
              {isEditingCreds ? (
                <>
                  <button
                    type="button"
                    onClick={() => setIsEditingCreds(false)}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium"
                  >
                    Huỷ sửa
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveCredentials}
                    className="flex items-center gap-1 px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-sm"
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>Lưu thay đổi</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setIsEditingCreds(true)}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium"
                  >
                    Sửa mật khẩu / 2FA
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedAccDetails(null)}
                    className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium"
                  >
                    Đóng
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
