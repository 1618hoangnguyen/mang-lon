import fs from 'fs'
import os from 'os'
import path from 'path'
import { AppSettings } from './models'

function getElectronApp(): any | null {
  try {
    if (process.versions?.electron) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return require('electron')?.app || null
    }
  } catch {}
  return null
}

export function getAppDataDir(): string {
  if (process.env.CODEX_DATA_DIR?.trim()) {
    return path.resolve(process.env.CODEX_DATA_DIR.trim())
  }
  const electronApp = getElectronApp()
  if (electronApp?.getPath) {
    return electronApp.getPath('userData')
  }
  return path.join(os.homedir(), '.codex-auto-login')
}

export const DEFAULT_SETTINGS: AppSettings = {
  browserChannel: 'chrome',
  enableAutoRefresh: false,
  autoRefreshHours: 120,
  autoRefreshIntervalMinutes: 1,
  autoRefreshProxySyncTarget: 'none',
  autoRefreshAutoRelogin: true,
  autoRefreshCheckNineRouter401: true,
  autoSwitchCodexEnabled: false,
  autoSwitchCodexIntervalMinutes: 5,
  autoSwitchCodexThresholdPercent: 95,
  autoSwitchCodexOnlyTeam: true,
  autoSwitchCodexRestartOnSwitch: true,
  autoSwitchCodexResumePaseo: true,
  theme: 'dark',
  language: 'vi',
  nineRouterPort: Number(process.env.NINE_ROUTER_PORT || 20128),
  cockpitPort: 8080,
  cliProxyAuthDir: process.env.CLIPROXY_AUTH_DIR || path.join(os.homedir(), '.cli-proxy-api'),
  saveCredentialsDefault: false,
  defaultExportDir: '',
  emailDomains: [],
  emailWorkerUrl: '',
  emailWorkerApiKey: '',
  gmailImapEmail: '',
  gmailImapAppPassword: '',
  gmailImapHost: 'imap.gmail.com',
  emailPrefixMode: 'random',
  emailReloginAfterChange: true,
  viotpApiKey: '',
  telegramBotToken: '',
  telegramChatId: ''
}

export class SettingsManager {
  private filePath: string
  private settings: AppSettings = { ...DEFAULT_SETTINGS }
  private initialized = false

  constructor() {
    const userData = getAppDataDir()
    this.filePath = path.join(userData, 'settings.json')
    if (!this.settings.defaultExportDir) {
      const electronApp = getElectronApp()
      const baseDir = electronApp?.getPath ? electronApp.getPath('downloads') : userData
      this.settings.defaultExportDir = path.join(baseDir, 'codex-exports')
    }
  }

  public async init(): Promise<void> {
    if (this.initialized) return

    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8')
        const parsed = JSON.parse(raw)
        this.settings = { ...DEFAULT_SETTINGS, ...parsed }
      }
    } catch (err) {
      console.error('[Settings] Failed to load settings:', err)
    }

    this.initialized = true
  }

  public async get(): Promise<AppSettings> {
    await this.init()
    return { ...this.settings }
  }

  public async save(newSettings: Partial<AppSettings>): Promise<AppSettings> {
    await this.init()
    this.settings = { ...this.settings, ...newSettings }

    try {
      const dir = path.dirname(this.filePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      fs.writeFileSync(this.filePath, JSON.stringify(this.settings, null, 2), 'utf-8')
    } catch (err) {
      console.error('[Settings] Failed to save settings:', err)
    }

    return { ...this.settings }
  }
}

export const settingsManager = new SettingsManager()
