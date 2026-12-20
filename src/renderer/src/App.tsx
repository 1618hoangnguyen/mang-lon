import React, { useState, useEffect } from 'react'
import {
  Users,
  LogIn,
  KeyRound,
  Mail,
  FileCode2,
  FileUp,
  FileDown,
  Settings as SettingsIcon,
  ScrollText,
  ShieldCheck,
  Building2,
  Activity,
  Menu
} from 'lucide-react'
import AccountsPage from './pages/Accounts'
import QuotaAutoHealPage from './pages/QuotaAutoHeal'
import AutoLoginPage from './pages/AutoLogin'
import TwoFactorPage from './pages/TwoFactor'
import EmailChangePage from './pages/EmailChange'
import WorkspacePage from './pages/Workspace'
import ConverterPage from './pages/Converter'
import ExportPage from './pages/Export'
import ImportPage from './pages/Import'
import SettingsPage from './pages/Settings'
import LogsPage from './pages/Logs'
import ToastContainer from './components/Toast'

export type TabType =
  | 'accounts'
  | 'quota'
  | 'autologin'
  | 'twofactor'
  | 'emailchange'
  | 'workspace'
  | 'converter'
  | 'export'
  | 'import'
  | 'settings'
  | 'logs'

export default function App(): JSX.Element {
  const [activeTab, setActiveTab] = useState<TabType>('accounts')
  const [accountCount, setAccountCount] = useState<number>(0)
  const [menuOpen, setMenuOpen] = useState<boolean>(false)
  const [twoFactorPreset, setTwoFactorPreset] = useState<{ text: string; ts: number } | null>(null)
  const [emailChangePreset, setEmailChangePreset] = useState<{ text: string; ts: number } | null>(
    null
  )

  const loadAccountsCount = async () => {
    try {
      if (window.api?.accounts) {
        const list = await window.api.accounts.list()
        setAccountCount(list.length)
      }
    } catch (err) {
      console.error('Failed to load accounts count:', err)
    }
  }

  useEffect(() => {
    loadAccountsCount()
  }, [activeTab])

  const handleSendToTwoFactor = (linesText: string) => {
    setTwoFactorPreset({ text: linesText, ts: Date.now() })
    setActiveTab('twofactor')
  }

  const handleSendToEmailChange = (linesText: string) => {
    setEmailChangePreset({ text: linesText, ts: Date.now() })
    setActiveTab('emailchange')
  }

  const navItems = [
    { id: 'accounts' as TabType, label: 'Tài khoản', icon: Users, badge: accountCount },
    { id: 'quota' as TabType, label: 'Quota & Auto-Heal', icon: Activity, highlight: true },
    { id: 'autologin' as TabType, label: 'Auto Login', icon: LogIn },
    { id: 'twofactor' as TabType, label: 'Đổi 2FA', icon: KeyRound, highlight: true },
    { id: 'emailchange' as TabType, label: 'Đổi Email', icon: Mail, highlight: true },
    { id: 'workspace' as TabType, label: 'Workspace', icon: Building2, highlight: true },
    { id: 'converter' as TabType, label: 'Converter', icon: FileCode2 },
    { id: 'export' as TabType, label: 'Export', icon: FileDown },
    { id: 'import' as TabType, label: 'Import', icon: FileUp },
    { id: 'logs' as TabType, label: 'Logs', icon: ScrollText },
    { id: 'settings' as TabType, label: 'Cài đặt', icon: SettingsIcon }
  ]

  return (
    <div className="flex flex-col md:flex-row h-dvh w-full overflow-hidden bg-slate-950 text-slate-100">
      <ToastContainer />
      {/* Thanh trên cùng cho màn hẹp */}
      <header className="md:hidden flex items-center gap-2 border-b border-slate-800 bg-slate-900 px-2 py-1.5">
        <button
          type="button"
          aria-label="Mở menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(true)}
          className="flex h-11 w-11 items-center justify-center rounded-lg text-slate-200 active:bg-slate-800"
        >
          <Menu className="h-5 w-5" />
        </button>
        <span className="text-sm font-semibold">{navItems.find((i) => i.id === activeTab)?.label}</span>
      </header>
      {menuOpen && (
        <div className="fixed inset-0 z-40 bg-black/60 md:hidden" onClick={() => setMenuOpen(false)} />
      )}
      {/* Sidebar */}
      <aside
        className={`${menuOpen ? 'flex' : 'hidden md:flex'} fixed inset-y-0 left-0 z-50 w-64 flex-col border-r border-slate-800 bg-slate-900 md:static md:bg-slate-900/70 md:backdrop-blur-md`}
      >
        <div className="flex items-center gap-3 px-6 py-5 border-b border-slate-800">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-sm font-semibold tracking-wide text-slate-100">Codex Manager</h1>
            <p className="text-xs text-slate-400">Auto Login & 2FA Tools</p>
          </div>
        </div>

        {/* Navigation */}
        <nav className="flex-1 space-y-1 px-3 py-4 overflow-y-auto">
          {navItems.map((item) => {
            const Icon = item.icon
            const active = activeTab === item.id
            return (
              <button
                key={item.id}
                onClick={() => {
                  setActiveTab(item.id)
                  setMenuOpen(false)
                }}
                className={`flex w-full items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 text-sm font-medium transition-all ${
                  active
                    ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 shadow-sm'
                    : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                }`}
              >
                <div className="flex items-center gap-3">
                  <Icon className={`h-4 w-4 ${active ? 'text-emerald-400' : 'text-slate-400'}`} />
                  <span>{item.label}</span>
                </div>
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-300 font-semibold border border-slate-700">
                    {item.badge}
                  </span>
                )}
                {item.highlight && !item.badge && (
                  <span className="flex h-2 w-2 rounded-full bg-emerald-400 ring-4 ring-emerald-500/20" />
                )}
              </button>
            )
          })}
        </nav>

        {/* Footer info */}
        <div className="border-t border-slate-800 p-4 text-xs text-slate-500 flex items-center justify-between">
          <div className="flex flex-col">
            <span className="font-medium text-slate-400">Codex Auto Login</span>
            <span className="text-[11px] text-slate-500">v1.0.0 • by 3H</span>
          </div>
          <span className="text-emerald-500 font-medium text-[11px] px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20">
            DPAPI Safe
          </span>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden bg-slate-950">
        <div className="flex-1 overflow-auto p-3 md:p-6">
          {activeTab === 'accounts' && (
            <AccountsPage
              onRefreshCount={loadAccountsCount}
              onSendToTwoFactor={handleSendToTwoFactor}
              onSendToEmailChange={handleSendToEmailChange}
            />
          )}
          <div className={activeTab === 'quota' ? 'md:h-full' : 'hidden'}>
            <QuotaAutoHealPage
              isActive={activeTab === 'quota'}
              onAccountsUpdated={loadAccountsCount}
            />
          </div>
          <div className={activeTab === 'autologin' ? 'md:h-full' : 'hidden'}>
            <AutoLoginPage
              isActive={activeTab === 'autologin'}
              onBatchFinished={loadAccountsCount}
            />
          </div>
          <div className={activeTab === 'twofactor' ? 'md:h-full' : 'hidden'}>
            <TwoFactorPage
              preset={twoFactorPreset}
              onBatchFinished={loadAccountsCount}
            />
          </div>
          <div className={activeTab === 'emailchange' ? 'md:h-full' : 'hidden'}>
            <EmailChangePage
              preset={emailChangePreset}
              onBatchFinished={loadAccountsCount}
            />
          </div>
          <div className={activeTab === 'workspace' ? 'md:h-full' : 'hidden'}>
            <WorkspacePage
              isActive={activeTab === 'workspace'}
              onAccountsUpdated={loadAccountsCount}
            />
          </div>
          {activeTab === 'converter' && <ConverterPage />}
          {activeTab === 'export' && <ExportPage />}
          {activeTab === 'import' && (
            <ImportPage
              onImported={() => {
                loadAccountsCount()
                setActiveTab('accounts')
              }}
            />
          )}
          {activeTab === 'settings' && (
            <SettingsPage onOpenQuotaAutoHeal={() => setActiveTab('quota')} />
          )}
          <div className={activeTab === 'logs' ? 'md:h-full' : 'hidden'}>
            <LogsPage isActive={activeTab === 'logs'} />
          </div>
        </div>
      </main>
    </div>
  )
}
