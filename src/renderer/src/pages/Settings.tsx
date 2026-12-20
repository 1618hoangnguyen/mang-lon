import React, { useState, useEffect } from 'react'
import {
  Save,
  FolderOpen,
  Shield,
  Globe,
  Clock,
  Cpu,
  Smartphone,
  Eye,
  EyeOff,
  PlugZap,
  Loader2,
  KeyRound,
  Bell,
  Mail
} from 'lucide-react'
import { showToast } from '../components/Toast'

interface SettingsPageProps {
  onOpenQuotaAutoHeal?: () => void
}

export default function SettingsPage({ onOpenQuotaAutoHeal }: SettingsPageProps): JSX.Element {
  const isWebMode = typeof window !== 'undefined' && !(window as any).__electronPreload
  const [browserChannel, setBrowserChannel] = useState<'chrome' | 'msedge'>('chrome')
  const [nineRouterPort, setNineRouterPort] = useState<number>(20128)
  const [cockpitPort, setCockpitPort] = useState<number>(8080)
  const [cliProxyAuthDir, setCliProxyAuthDir] = useState<string>('')
  const [defaultExportDir, setDefaultExportDir] = useState<string>('')
  const [saveCredentialsDefault, setSaveCredentialsDefault] = useState<boolean>(false)
  const [viotpApiKey, setViotpApiKey] = useState<string>('')
  const [showViotpKey, setShowViotpKey] = useState<boolean>(false)
  const [testingViotp, setTestingViotp] = useState<boolean>(false)
  const [telegramBotToken, setTelegramBotToken] = useState<string>('')
  const [telegramChatId, setTelegramChatId] = useState<string>('')
  const [showTelegramToken, setShowTelegramToken] = useState<boolean>(false)
  const [gmailImapEmail, setGmailImapEmail] = useState<string>('')
  const [gmailImapAppPassword, setGmailImapAppPassword] = useState<string>('')
  const [gmailImapHost, setGmailImapHost] = useState<string>('imap.gmail.com')
  const [showGmailPass, setShowGmailPass] = useState<boolean>(false)
  const [testingGmail, setTestingGmail] = useState<boolean>(false)
  const [userDataPath, setUserDataPath] = useState<string>('')

  // Đổi mật khẩu Web UI (chế độ Web/VPS)
  const [currentWebPassword, setCurrentWebPassword] = useState<string>('')
  const [newWebPassword, setNewWebPassword] = useState<string>('')
  const [confirmWebPassword, setConfirmWebPassword] = useState<string>('')
  const [showWebPasswords, setShowWebPasswords] = useState<boolean>(false)
  const [changingPassword, setChangingPassword] = useState<boolean>(false)

  const [saving, setSaving] = useState<boolean>(false)

  useEffect(() => {
    const loadSettings = async () => {
      try {
        if (window.api?.app?.getUserDataPath) {
          const uPath = await window.api.app.getUserDataPath()
          setUserDataPath(uPath)
        }
        if (window.api?.settings) {
          const s = await window.api.settings.get()
          if (s) {
            setBrowserChannel(s.browserChannel || 'chrome')
            setNineRouterPort(s.nineRouterPort || 20128)
            setCockpitPort(s.cockpitPort || 8080)
            setCliProxyAuthDir(s.cliProxyAuthDir || '')
            setDefaultExportDir(s.defaultExportDir || '')
            setSaveCredentialsDefault(Boolean(s.saveCredentialsDefault))
            setViotpApiKey(s.viotpApiKey || '')
            setTelegramBotToken(s.telegramBotToken || '')
            setTelegramChatId(s.telegramChatId || '')
            setGmailImapEmail(s.gmailImapEmail || '')
            setGmailImapAppPassword(s.gmailImapAppPassword || '')
            setGmailImapHost(s.gmailImapHost || 'imap.gmail.com')
          }
        }
      } catch (err) {
        console.error('Failed to load settings:', err)
      }
    }
    loadSettings()
  }, [])

  const notify = (type: 'success' | 'error', message: string) => {
    showToast(type, message, 4000)
  }

  const handleSelectDir = async () => {
    try {
      const selected = await window.api?.dialog.selectDirectory()
      if (selected) {
        setDefaultExportDir(selected)
      }
    } catch (err) {
      console.error('Failed to select dir:', err)
    }
  }

  const handleTestGmail = async () => {
    const cleanEmail = gmailImapEmail.trim()
    const cleanPass = gmailImapAppPassword.replace(/\s+/g, '').trim()
    const cleanHost = gmailImapHost.trim() || 'imap.gmail.com'
    if (!cleanEmail || !cleanPass) {
      notify('error', 'Vui lòng nhập Gmail và Mật khẩu ứng dụng (App Password 16 ký tự).')
      return
    }
    setTestingGmail(true)
    try {
      const res = await window.api?.gmail?.testImap({
        email: cleanEmail,
        appPassword: cleanPass,
        host: cleanHost
      })
      if (res?.success) {
        await window.api?.settings.save({
          gmailImapEmail: cleanEmail,
          gmailImapAppPassword: cleanPass,
          gmailImapHost: cleanHost
        })
        notify('success', `${res.message} • Đã tự động lưu`)
      } else {
        notify('error', res?.message || 'Kết nối Gmail IMAP thất bại.')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setTestingGmail(false)
    }
  }

  const handleTestViotp = async () => {
    const trimmed = viotpApiKey.trim()
    if (!trimmed) {
      notify('error', 'Vui lòng nhập ViOTP API Key trước khi kiểm tra.')
      return
    }
    setTestingViotp(true)
    try {
      const res = await window.api?.viotp.test(trimmed)
      if (res) {
        if (res.success) {
          await window.api?.settings.save({ viotpApiKey: trimmed })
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

  const handleChangeWebPassword = async () => {
    const cur = currentWebPassword.trim()
    const next = newWebPassword.trim()
    const confirm = confirmWebPassword.trim()

    if (next.length < 6) {
      notify('error', 'Mật khẩu mới phải có ít nhất 6 ký tự.')
      return
    }
    if (next !== confirm) {
      notify('error', 'Mật khẩu xác nhận không khớp.')
      return
    }

    setChangingPassword(true)
    try {
      const res = await window.api?.auth?.changePassword({
        currentPassword: cur,
        newPassword: next
      })
      if (res?.success) {
        setCurrentWebPassword('')
        setNewWebPassword('')
        setConfirmWebPassword('')
        notify('success', 'Đã đổi mật khẩu truy cập Web UI thành công! Phiên hiện tại đã tự cập nhật.')
      } else {
        notify('error', res?.error || 'Không thể đổi mật khẩu Web UI.')
      }
    } catch (err: any) {
      notify('error', err?.message || String(err))
    } finally {
      setChangingPassword(false)
    }
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    try {
      const res = await window.api?.settings.save({
        browserChannel,
        nineRouterPort: Number(nineRouterPort),
        cockpitPort: Number(cockpitPort),
        cliProxyAuthDir: cliProxyAuthDir.trim(),
        defaultExportDir,
        saveCredentialsDefault,
        viotpApiKey: viotpApiKey.trim(),
        telegramBotToken: telegramBotToken.trim(),
        telegramChatId: telegramChatId.trim(),
        gmailImapEmail: gmailImapEmail.trim(),
        gmailImapAppPassword: gmailImapAppPassword.replace(/\s+/g, '').trim(),
        gmailImapHost: gmailImapHost.trim() || 'imap.gmail.com'
      })
      if (res?.success) {
        notify('success', 'Đã lưu cấu hình cài đặt hệ thống thành công!')
      } else {
        notify('error', 'Không thể lưu cài đặt')
      }
    } catch (err: any) {
      notify('error', `Lỗi: ${err?.message || String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col md:h-full space-y-4 max-w-3xl md:overflow-y-auto pr-2">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-slate-100">Cài đặt hệ thống</h2>
        <p className="text-xs text-slate-400">
          Cấu hình môi trường trình duyệt tự động hoá, cổng API chuyển tiếp, và cơ chế bảo mật Vault
        </p>
      </div>

      <form onSubmit={handleSave} className="space-y-4">
        {/* Phần 1: Tự động hoá trình duyệt */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4 text-xs">
          <div className="flex items-center gap-2 text-slate-200 font-semibold border-b border-slate-800 pb-2">
            <Cpu className="h-4 w-4 text-emerald-400" />
            <span>Môi trường tự động hoá trình duyệt (Playwright Engine)</span>
          </div>

          <div>
            <label className="block font-medium text-slate-300 mb-1.5">
              Trình duyệt mặc định sử dụng
            </label>
            <select
              value={browserChannel}
              onChange={(e) => setBrowserChannel(e.target.value as 'chrome' | 'msedge')}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-emerald-500"
            >
              <option value="chrome">Google Chrome (Khuyến nghị, độ tương thích cao nhất)</option>
              <option value="msedge">Microsoft Edge (Có sẵn mặc định trên Windows)</option>
            </select>
            <p className="text-[11px] text-slate-500 mt-1">
              Ứng dụng dùng binary trình duyệt sẵn có của máy để vượt qua các lớp phát hiện bot của Cloudflare / Turnstile.
            </p>
          </div>
        </div>

        {/* Phần 1.5: Xác minh số điện thoại tự động (ViOTP API) */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4 text-xs">
          <div className="flex items-center justify-between border-b border-slate-800 pb-2">
            <div className="flex items-center gap-2 text-slate-200 font-semibold">
              <Smartphone className="h-4 w-4 text-emerald-400" />
              <span>Xác minh số điện thoại tự động (ViOTP API)</span>
            </div>
            <span className="text-[11px] px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 font-medium">
              Ưu tiên: VINAPHONE → VIETTEL
            </span>
          </div>

          <div>
            <label className="block font-medium text-slate-300 mb-1.5">
              ViOTP API Token (32 ký tự từ trang tài khoản viotp.net)
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <input
                  type={showViotpKey ? 'text' : 'password'}
                  value={viotpApiKey}
                  onChange={(e) => setViotpApiKey(e.target.value)}
                  placeholder="Nhập ViOTP API Key..."
                  className="w-full px-3 py-2 pr-9 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
                />
                <button
                  type="button"
                  onClick={() => setShowViotpKey((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                  title={showViotpKey ? 'Ẩn API Key' : 'Hiện API Key'}
                >
                  {showViotpKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              <button
                type="button"
                onClick={handleTestViotp}
                disabled={testingViotp}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 text-slate-200 font-medium transition whitespace-nowrap"
              >
                {testingViotp ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                ) : (
                  <PlugZap className="h-3.5 w-3.5 text-emerald-400" />
                )}
                <span>Kiểm tra & Số dư</span>
              </button>
            </div>
            <p className="text-[11px] text-slate-500 mt-1.5">
              ViOTP chỉ được dùng khi bạn tick ở trang Auto Login (ưu tiên VINAPHONE, hết số mới chuyển sang VIETTEL). Mọi trường hợp khác, gặp verify SĐT thì app chỉ lấy session web.
            </p>
          </div>
        </div>

        {/* Đọc OTP & Link mời qua Gmail IMAP (không cần mua domain / Cloudflare Worker) */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4 text-xs">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2">
            <div className="flex items-center gap-2 text-slate-200 font-semibold">
              <Mail className="h-4 w-4 text-emerald-400" />
              <span>Đọc OTP & Link mời Workspace qua Gmail (IMAP)</span>
            </div>
            <button
              type="button"
              onClick={handleTestGmail}
              disabled={testingGmail}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 text-slate-200 font-medium transition whitespace-nowrap"
            >
              {testingGmail ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
              ) : (
                <PlugZap className="h-3.5 w-3.5 text-emerald-400" />
              )}
              <span>Kiểm tra Gmail</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block font-medium text-slate-300 mb-1.5">
                Địa chỉ Gmail nhận thư
              </label>
              <input
                type="email"
                value={gmailImapEmail}
                onChange={(e) => setGmailImapEmail(e.target.value)}
                placeholder="VD: yourname@gmail.com"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-300 mb-1.5">
                Google App Password (16 ký tự)
              </label>
              <div className="relative">
                <input
                  type={showGmailPass ? 'text' : 'password'}
                  value={gmailImapAppPassword}
                  onChange={(e) => setGmailImapAppPassword(e.target.value)}
                  placeholder="xxxx xxxx xxxx xxxx"
                  autoComplete="off"
                  className="w-full px-3 py-2 pr-9 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
                />
                <button
                  type="button"
                  onClick={() => setShowGmailPass((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                  aria-label={showGmailPass ? 'Ẩn App Password' : 'Hiện App Password'}
                >
                  {showGmailPass ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            <div>
              <label className="block font-medium text-slate-300 mb-1.5">
                IMAP Host (mặc định Gmail)
              </label>
              <input
                type="text"
                value={gmailImapHost}
                onChange={(e) => setGmailImapHost(e.target.value)}
                placeholder="imap.gmail.com"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          <p className="text-[11px] text-slate-500 leading-relaxed">
            Dùng khi không có domain / Cloudflare Email Worker: bật Xác minh 2 bước Google → tạo{' '}
            <strong className="text-slate-300">Mật khẩu ứng dụng (App Password)</strong> rồi điền vào đây. Hỗ trợ cả{' '}
            <code className="text-slate-300">ten+seat1@gmail.com</code> (Gmail alias) hoặc nhiều Gmail phụ bật chuyển tiếp tự động (Forward) về 1 Gmail trung tâm.
          </p>
        </div>

        {/* Cảnh báo Telegram */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4 text-xs">
          <div className="flex items-center gap-2 text-slate-200 font-semibold border-b border-slate-800 pb-2">
            <Bell className="h-4 w-4 text-emerald-400" />
            <span>Cảnh báo qua Telegram</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="md:col-span-2">
              <label htmlFor="telegram-bot-token" className="block font-medium text-slate-300 mb-1.5">
                Bot API Token (lấy từ @BotFather)
              </label>
              <div className="relative">
                <input
                  id="telegram-bot-token"
                  type={showTelegramToken ? 'text' : 'password'}
                  value={telegramBotToken}
                  onChange={(e) => setTelegramBotToken(e.target.value)}
                  placeholder="123456789:AA..."
                  autoComplete="off"
                  className="w-full px-3 py-2 pr-9 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
                />
                <button
                  type="button"
                  onClick={() => setShowTelegramToken((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                  aria-label={showTelegramToken ? 'Ẩn token' : 'Hiện token'}
                >
                  {showTelegramToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="telegram-chat-id" className="block font-medium text-slate-300 mb-1.5">
                Chat ID nhận cảnh báo
              </label>
              <input
                id="telegram-chat-id"
                type="text"
                value={telegramChatId}
                onChange={(e) => setTelegramChatId(e.target.value)}
                placeholder="VD: 123456789"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>
          <p className="text-[11px] text-slate-500">
            Báo khi đổi seat thành công, check quota lỗi, đổi seat lỗi, hết acc dự phòng, và khi Auto-Heal chữa được hoặc không chữa được một account. Để trống thì không gửi. Nhớ nhắn cho bot một tin trước để bot được phép gửi lại.
          </p>
        </div>

        {/* Phần 2: Tích hợp Proxy / OAuth Callback */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4 text-xs">
          <div className="flex items-center gap-2 text-slate-200 font-semibold border-b border-slate-800 pb-2">
            <Globe className="h-4 w-4 text-emerald-400" />
            <span>
              {isWebMode
                ? 'Cổng kết nối tích hợp (Integrations & Callbacks)'
                : 'Cổng OAuth Callback'}
            </span>
          </div>

          <div className={`grid grid-cols-1 ${isWebMode ? 'md:grid-cols-3' : 'md:grid-cols-1'} gap-4`}>
            {isWebMode && (
              <>
                <div>
                  <label className="block font-medium text-slate-300 mb-1.5">
                    Cổng 9router Proxy
                  </label>
                  <input
                    type="number"
                    value={nineRouterPort}
                    onChange={(e) => setNineRouterPort(Number(e.target.value))}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-emerald-500"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Endpoint API của server 9router (mặc định: 20128; tự động dò 20128 / 9876).
                  </p>
                </div>

                <div>
                  <label className="block font-medium text-slate-300 mb-1.5">
                    Cổng Cockpit Tools API
                  </label>
                  <input
                    type="number"
                    value={cockpitPort}
                    onChange={(e) => setCockpitPort(Number(e.target.value))}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-emerald-500"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Cổng HTTP fallback của Cockpit Tools (mặc định: 8080).
                  </p>
                </div>
              </>
            )}

            <div>
              <label className="block font-medium text-slate-300 mb-1.5">
                Cổng OAuth Callback
              </label>
              <input
                type="number"
                disabled
                defaultValue={1455}
                className="w-full px-3 py-2 rounded-lg bg-slate-950/60 border border-slate-800 text-slate-500 cursor-not-allowed"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Cố định cổng 1455 theo giao thức OAuth PKCE chuẩn của Codex CLI.
              </p>
            </div>
          </div>

          {isWebMode && (
            <div className="pt-2 border-t border-slate-800">
              <label className="block font-medium text-slate-300 mb-1.5">
                Thư mục Auth của CLIProxyAPI (CPA auth-dir)
              </label>
              <input
                type="text"
                value={cliProxyAuthDir}
                onChange={(e) => setCliProxyAuthDir(e.target.value)}
                placeholder="VD: /root/.cli-proxy-api hoặc C:\Users\...\cli-proxy-api\auths"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Dùng cho nút "Đẩy CLIProxyAPI" — tự động ghi các file <code className="text-slate-300">codex-*.json</code> vào đúng thư mục auth-dir trên VPS/máy cục bộ.
              </p>
            </div>
          )}
        </div>

        {/* Phần 3: Lối tắt sang trang Quota & Auto-Heal riêng */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 flex items-center justify-between gap-3 text-xs">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-slate-200 font-semibold">
              <Clock className="h-4 w-4 text-emerald-400 shrink-0" />
              <span>Quản lý Quota & Auto-Heal 401</span>
            </div>
            <p className="text-[11px] text-slate-400">
              Cấu hình tự động làm mới token ngầm, phát hiện 401 trên 9router/CLIProxyAPI, Auto Re-Login và giám sát Quota đã được tách sang trang riêng.
            </p>
          </div>
          {onOpenQuotaAutoHeal && (
            <button
              type="button"
              onClick={onOpenQuotaAutoHeal}
              className="px-3.5 py-2 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-300 font-semibold transition whitespace-nowrap shrink-0"
            >
              Mở Quota & Auto-Heal →
            </button>
          )}
        </div>

        {/* Phần 4: Thư mục xuất file & Bảo mật Vault */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4 text-xs">
          <div className="flex items-center gap-2 text-slate-200 font-semibold border-b border-slate-800 pb-2">
            <Shield className="h-4 w-4 text-emerald-400" />
            <span>Thư mục lưu trữ & Bảo mật Vault</span>
          </div>

          <div>
            <label className="block font-medium text-slate-300 mb-1.5">
              Thư mục xuất file mặc định (Default Export Directory)
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={defaultExportDir}
                onChange={(e) => setDefaultExportDir(e.target.value)}
                placeholder="Ví dụ: C:\Users\user\Documents\CodexExports"
                className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono focus:outline-none focus:border-emerald-500"
              />
              <button
                type="button"
                onClick={handleSelectDir}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-medium transition"
              >
                <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
                <span>Chọn</span>
              </button>
            </div>
          </div>

          <div className="pt-1">
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={saveCredentialsDefault}
                onChange={(e) => setSaveCredentialsDefault(e.target.checked)}
                className="mt-0.5 rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900"
              />
              <div>
                <span className="text-slate-200 font-medium">
                  Mặc định lưu mật khẩu và TOTP Secret vào Vault khi chạy Auto-Login
                </span>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Nếu bật, thông tin đăng nhập sẽ được mã hoá phần cứng bằng Windows DPAPI (CryptProtectData).
                </p>
              </div>
            </label>
          </div>

          {userDataPath && (
            <div className="pt-2 border-t border-slate-800 space-y-1.5">
              <label className="block font-medium text-slate-300">
                Vị trí tệp lưu trữ Vault (Windows DPAPI)
              </label>
              <div className="flex items-center gap-2">
                <div className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-400 font-mono text-[11px] truncate">
                  {userDataPath}\vault.enc
                </div>
                <button
                  type="button"
                  onClick={() => window.api?.app.openPath(userDataPath)}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-medium transition"
                  title="Mở thư mục trong Windows Explorer"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
                  <span>Mở Explorer</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Nút lưu */}
        <div className="pt-2 flex items-center justify-end gap-3">
          <button
            type="submit"
            disabled={saving}
            className="flex items-center gap-1.5 px-6 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold transition shadow-sm shrink-0"
          >
            <Save className="h-4 w-4" />
            <span>{saving ? 'Đang lưu...' : 'Lưu cấu hình'}</span>
          </button>
        </div>
      </form>

      {/* Phần 5: Đổi mật khẩu truy cập Web UI (chỉ hiện ở bản Web/VPS) */}
      {isWebMode && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4 text-xs">
          <div className="flex items-center justify-between border-b border-slate-800 pb-2">
            <div className="flex items-center gap-2 text-slate-200 font-semibold">
              <KeyRound className="h-4 w-4 text-emerald-400" />
              <span>Đổi mật khẩu truy cập Web UI (VPS)</span>
            </div>
            <button
              type="button"
              onClick={() => setShowWebPasswords((v) => !v)}
              className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200"
            >
              {showWebPasswords ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              <span>{showWebPasswords ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block font-medium text-slate-300 mb-1.5">
                Mật khẩu hiện tại
              </label>
              <input
                type={showWebPasswords ? 'text' : 'password'}
                value={currentWebPassword}
                onChange={(e) => setCurrentWebPassword(e.target.value)}
                placeholder="Nhập mật khẩu đang dùng..."
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-300 mb-1.5">
                Mật khẩu mới (tối thiểu 6 ký tự)
              </label>
              <input
                type={showWebPasswords ? 'text' : 'password'}
                value={newWebPassword}
                onChange={(e) => setNewWebPassword(e.target.value)}
                placeholder="Nhập mật khẩu mới..."
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-300 mb-1.5">
                Xác nhận mật khẩu mới
              </label>
              <input
                type={showWebPasswords ? 'text' : 'password'}
                value={confirmWebPassword}
                onChange={(e) => setConfirmWebPassword(e.target.value)}
                placeholder="Nhập lại mật khẩu mới..."
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-3">
            <p className="text-[11px] text-slate-500">
              Mật khẩu mới được băm bằng <code className="text-slate-300">scrypt</code>, lưu tại thư mục dữ liệu và có hiệu lực ngay lập tức mà không cần khởi động lại VPS.
            </p>
            <button
              type="button"
              onClick={handleChangeWebPassword}
              disabled={changingPassword}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white font-semibold transition shrink-0"
            >
              {changingPassword ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <KeyRound className="h-3.5 w-3.5" />
              )}
              <span>{changingPassword ? 'Đang cập nhật...' : 'Đổi mật khẩu'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
